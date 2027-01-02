// Scans the history a `git push` is about to publish for tracked secrets.
// Driven by outgoing-secret-guard.sh; see that file for the overall contract.
//
//   active                       snapshot on stdin; prints true when it holds an
//                                injected (non-framework) secret
//   serve <dir> <repo> [<base>]  snapshot + NUL on stdin, held open for the
//                                session; answers hooks on <dir>/socket
//   check <dir>                  run by the pre-push hook: destination URL, then
//                                Git's ref update lines, on stdin
//
// The secrets and the verdict live in the `serve` process, which the model does
// not start or stop, so the hook needs neither in its (possibly filtered)
// environment. Every failure to scan counts as a block. Messages contain only
// variable names, object types and IDs, and fixed text.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { FRAMEWORK_SECRET_NAMES, RedactionError, StreamRedactor, describeError, readSnapshot } from "./secret-redaction.mjs";

const MAX_REPORTED = 20;
const NUL = Buffer.from([0]);
const UPDATE = /^.* ([0-9a-f]{40}|[0-9a-f]{64}) (\S+) ([0-9a-f]{40}|[0-9a-f]{64})$/;

/** Exit codes of `serve`. */
const EXIT_BLOCKED = 1;
const EXIT_SECRET_FOUND = 3;

/** Whether the snapshot holds a secret that the framework did not deliver itself. */
export function hasInjectedSecrets(snapshot) {
  return snapshot.some(([name]) => !FRAMEWORK_SECRET_NAMES.includes(name));
}

/** Finds secrets in a series of items using the shared matcher. */
export class SecretFinder {
  #names = new Set();
  #redactor;

  constructor(patterns) {
    this.#redactor = new StreamRedactor(patterns, (name) => {
      this.#names.add(name);
      return "";
    });
  }

  push(chunk) {
    this.#redactor.push(chunk);
  }

  /** End the current item and return the names found in it. */
  finishItem() {
    // No secret can contain NUL, so this settles any match still pending
    // without treating a partial secret at the end of the item as a match.
    this.#redactor.push(NUL);
    const names = [...this.#names];
    this.#names.clear();
    return names;
  }
}

/** Start git in the repository. stderr is dropped because it can quote content. */
function git(repo, args, input) {
  const child = spawn("git", ["-C", repo, ...args], {
    // A push sends the real objects, so never look at local substitutes.
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null" },
    stdio: [input ? "pipe" : "ignore", "pipe", "ignore"],
  });
  const done = new Promise((resolve, reject) => {
    child.on("error", () => reject(new RedactionError("git could not be started")));
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new RedactionError(`git ${args[0]} could not read the outgoing history`)));
  });
  done.catch(() => {}); // also awaited by the consumer
  if (input) {
    child.stdin.on("error", () => {}); // reported through the exit status
    input.pipe(child.stdin);
  }
  return { child, stdout: child.stdout, done };
}

async function gitText(repo, args) {
  const { stdout, done } = git(repo, args);
  const chunks = [];
  for await (const chunk of stdout) chunks.push(chunk);
  await done;
  return Buffer.concat(chunks).toString().trim();
}

/** Split `git cat-file --batch` output into objects. */
async function scanObjects(stream, finder, report) {
  let pending = Buffer.alloc(0);
  let object;
  let remaining = 0;
  for await (const chunk of stream) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length) {
      if (!object) {
        const end = pending.indexOf(0x0a);
        if (end < 0) break;
        const header = /^([0-9a-f]+) (blob|tree|commit|tag) (\d+)$/.exec(pending.subarray(0, end).toString());
        if (!header) throw new RedactionError("an outgoing object is missing or unreadable");
        object = `${header[2]} ${header[1]}`;
        remaining = Number(header[3]);
        pending = pending.subarray(end + 1);
      }
      const content = pending.subarray(0, remaining);
      finder.push(content);
      remaining -= content.length;
      pending = pending.subarray(content.length);
      // A newline follows the content.
      if (remaining > 0 || pending.length === 0) break;
      pending = pending.subarray(1);
      report(finder.finishItem(), object);
      object = undefined;
    }
  }
  if (object || pending.length) throw new RedactionError("an outgoing object is missing or unreadable");
}

/**
 * Scan everything one ref update would make reachable at its destination.
 * Returns findings such as "NPM_TOKEN in blob <id>"; throws if it cannot tell.
 */
async function scanUpdate({ tip, remoteRef, remoteTip }, context) {
  const { repo, patterns, base, destinationIsOrigin } = context;
  const findings = [];
  const report = (names, where) => names.forEach((name) => findings.push(`${name} in ${where}`));
  const finder = new SecretFinder(patterns);

  // For a ref that already exists its current tip is what the remote has. For a
  // new one it is the commit that was cloned, which only origin is known to have.
  let baseline = remoteTip;
  if (/^0+$/.test(remoteTip)) {
    if (!base || !destinationIsOrigin) throw new RedactionError("no known baseline for a new remote ref");
    baseline = base;
  }
  if (await gitText(repo, ["rev-parse", "--is-shallow-repository"]) !== "false") {
    throw new RedactionError("the repository history is incomplete");
  }
  const isCommit = (id) => gitText(repo, ["rev-parse", "--verify", "--quiet", `${id}^{commit}`]);
  await isCommit(baseline).catch(() => {
    throw new RedactionError("the remote baseline commit is not available locally");
  });
  await isCommit(tip).catch(() => {
    throw new RedactionError("the outgoing ref does not resolve to a commit");
  });

  finder.push(Buffer.from(remoteRef));
  report(finder.finishItem(), `the name of the ref for ${tip}`);

  const range = [tip, `^${baseline}`];
  const running = [];
  const start = (...args) => {
    running.push(git(repo, ...args));
    return running.at(-1);
  };
  try {
    // Every new commit, tag, tree and blob, in full and uninterpreted.
    const ids = start(["rev-list", "--objects", "--no-object-names", ...range]);
    const objects = start(["cat-file", "--batch"], ids.stdout);
    await scanObjects(objects.stdout, finder, report);

    // Trees hold one path component each, so a secret containing "/" shows up
    // only in full paths. Comparing merges with every parent misses none.
    const commits = start(["rev-list", ...range]);
    const paths = start(["diff-tree", "--stdin", "--root", "-r", "-m", "-z", "--name-only", "--no-commit-id",
      "--no-renames", "--no-ext-diff", "--ignore-submodules=none"], commits.stdout);
    for await (const chunk of paths.stdout) finder.push(chunk);
    report(finder.finishItem(), `a path name in the history of ${tip}`);

    await Promise.all(running.map(({ done }) => done));
  } finally {
    for (const { child } of running) child.kill();
  }
  return findings;
}

/** Scan the updates in a hook request: the destination URL, then Git's lines. */
export async function scanRequest(request, { origin, ...context }) {
  const [url, ...lines] = request.split("\n");
  const findings = new Set();
  for (const line of lines.filter(Boolean)) {
    const update = UPDATE.exec(line);
    if (!update) throw new RedactionError("unrecognized ref update");
    const [, tip, remoteRef, remoteTip] = update;
    if (/^0+$/.test(tip)) continue; // a deletion publishes nothing
    const destinationIsOrigin = url === origin;
    for (const finding of await scanUpdate({ tip, remoteRef, remoteTip }, { ...context, destinationIsOrigin })) {
      findings.add(finding);
    }
  }
  return [...findings];
}

async function serve(dir, repo, base) {
  const socket = join(dir, "socket");
  const findings = new Set();
  let blocked = false;
  let scanning = 0;

  async function answer(request, context) {
    if (blocked) return "an earlier push in this run was blocked";
    scanning++;
    try {
      const found = await scanRequest(request, context);
      if (!found.length) return "";
      blocked = true;
      found.forEach((f) => findings.add(f));
      const more = found.length > MAX_REPORTED ? [`and ${found.length - MAX_REPORTED} more`] : [];
      return `secret value found: ${[...found.slice(0, MAX_REPORTED), ...more].join("; ")}`;
    } catch (error) {
      blocked = true;
      return `outgoing history could not be scanned: ${describeError(error)}`;
    } finally {
      scanning--;
    }
  }

  // Not `for await`: that destroys the socket before the answer can be sent.
  const server = createServer({ allowHalfOpen: true }, (connection) => {
    const chunks = [];
    connection.on("error", () => {});
    connection.on("data", (chunk) => chunks.push(chunk));
    connection.on("end", async () => {
      const reason = await answer(Buffer.concat(chunks).toString(), await ready);
      if (reason) console.error(`ERROR: Outgoing secret guard blocked a push: ${reason}`);
      connection.end(reason || "ok");
    });
  });

  let ready;
  await readSnapshot((_, patterns) => {
    ready ??= (async () => {
      const origin = await gitText(repo, ["remote", "get-url", "--push", "origin"]);
      await new Promise((resolve, reject) => server.on("error", reject).listen(socket, resolve));
      process.stdout.write("ready\n");
      return { repo, base, patterns, origin };
    })();
    ready.catch((error) => {
      console.error(`ERROR: outgoing secret guard failed: ${describeError(error)}`);
      process.exit(EXIT_BLOCKED);
    });
  });
  await ready;

  // stdin closed: the guarded command has returned. `failed` is left by a hook
  // that got no verdict; a missing socket means later hooks could not get one.
  if (scanning || existsSync(join(dir, "failed")) || !existsSync(socket)) blocked = true;
  writeFileSync(join(dir, "findings"), [...findings].slice(0, MAX_REPORTED).map((f) => `${f}\n`).join(""));
  process.exit(findings.size ? EXIT_SECRET_FOUND : blocked ? EXIT_BLOCKED : 0);
}

async function check(dir) {
  const connection = createConnection(join(dir, "socket"));
  connection.end(readFileSync(0));
  const chunks = [];
  for await (const chunk of connection) chunks.push(chunk);
  const reason = Buffer.concat(chunks).toString();
  if (reason === "ok") return;
  console.error(`Push blocked by the outgoing secret guard: ${reason || "no verdict"}.`);
  process.exitCode = 1;
}

async function main([command, ...args]) {
  switch (command) {
    case "active":
      process.stdout.write(String(hasInjectedSecrets(JSON.parse(readFileSync(0, "utf8")))));
      return;
    case "serve":
      await serve(...args);
      return;
    case "check":
      await check(...args);
      return;
    default:
      throw new RedactionError("usage: outgoing-secret-guard.mjs active|serve|check");
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`ERROR: outgoing secret guard failed: ${describeError(error)}`);
    process.exit(EXIT_BLOCKED);
  });
}
