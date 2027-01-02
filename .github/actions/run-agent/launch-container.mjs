// Runs the agent container and turns its output into a sanitized artifact.
//
// Usage: launch-container.mjs <docker run options...> <image>
//        launch-container.mjs --cleanup
//
// Everything unredacted stays in a mode-0700 directory that is never an upload
// path. Only after the container is confirmed gone is a fresh directory
// populated with redacted copies and announced through the `logs-ready` output,
// which gates the upload. A launcher that is killed therefore publishes nothing.
//
// The container's own exit status always wins; a sanitization failure turns an
// otherwise successful run into a failure. Messages never include file names or
// content, either of which could hold a secret.

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync, chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync,
  writeFileSync,
} from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import {
  FRAMEWORK_SECRET_NAMES, RedactionError, SECRET_NAMES_MANIFEST, StreamRedactor, collectSecrets, compilePatterns,
  copyTranscripts, describeError, redactFile, secretForms,
} from "../../../docker/scripts/lib/secret-redaction.mjs";
import {
  OMITTED_NAMES_MANIFEST, PUBLIC_NAMES_MANIFEST, parseExtraEnv,
} from "../../../docker/scripts/lib/extra-env.mjs";

const PRIVATE_PREFIX = "run-agent-private-";
const CONTAINER_LOGS = "/home/agent/logs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const docker = (...args) => spawnSync("docker", args, { encoding: "utf8", timeout: 30_000 });

/** Mask each value on its own; masking a multi-value bundle would not work. */
function registerMasks(secrets) {
  for (const form of new Set(secrets.flatMap(([, value]) => secretForms(value, 1)))) {
    const escaped = form.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
    process.stdout.write(`::add-mask::${escaped}\n`);
  }
}

/** Remove the container and confirm it is gone, so nothing can still write. */
async function ensureContainerGone(name) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const listed = docker("ps", "-aq", "--filter", `name=^/?${name}$`);
    if (listed.status === 0 && listed.stdout.trim() === "") return true;
    docker("rm", "-f", name);
    await sleep(250);
  }
  return false;
}

/** Run the container, returning its exit status and whether capture succeeded. */
async function runContainer(name, args, env, capture, patterns) {
  // One shared pipe keeps stdout and stderr in order and stops a chunk of one
  // from splitting a secret in the other.
  const child = spawn("bash", ["-c", 'exec docker "$@" 2>&1', "docker", "run", "--rm", "--name", name, ...args], {
    env,
    stdio: ["ignore", "pipe", "inherit"],
  });

  let interrupted = false;
  const interrupt = () => {
    if (interrupted) return;
    interrupted = true;
    const stop = () => child.kill("SIGKILL");
    spawn("docker", ["rm", "-f", name], { stdio: "ignore" }).on("error", stop).on("close", stop);
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);

  const exited = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => resolve(code ?? 128 + constants.signals[signal]));
  });

  const live = new StreamRedactor(patterns);
  let captured = true;
  child.stdout.on("data", (chunk) => {
    try {
      if (captured) writeFileSync(capture, chunk);
    } catch {
      captured = false; // e.g. disk full: let the agent finish, publish no logs
    }
    process.stdout.write(live.push(chunk));
  });
  const status = await exited;
  process.stdout.write(live.end());
  return { status: interrupted && status === 0 ? 130 : status, captured };
}

function removePrivateDirectory(path) {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // Files created by a container with a different uid need root to remove.
    if (spawnSync("sudo", ["-n", "rm", "-rf", "--", path]).status !== 0) {
      console.log("::warning::run-agent: could not remove the private log directory");
    }
  }
}

/** Backstop for a launcher that was killed before it could clean up. */
async function cleanup(temp) {
  for (const entry of readdirSync(temp).filter((e) => e.startsWith(PRIVATE_PREFIX))) {
    const path = join(temp, entry);
    try {
      await ensureContainerGone(readFileSync(join(path, "container-name"), "utf8"));
    } catch {
      // No container was started.
    }
    removePrivateDirectory(path);
  }
}

/**
 * Turn the caller's bundles into name-only `-e` arguments and the environment
 * the Docker client reads the values from. Values come only from the bundles,
 * never from a runner variable of the same name, and neither raw bundle is
 * passed on.
 */
function extraEnvironment() {
  const { _EXTRA_ENV: publicBundle, _EXTRA_SECRET_ENV: secretBundle } = process.env;
  delete process.env._EXTRA_ENV;
  delete process.env._EXTRA_SECRET_ENV;
  const { values, publicNames, secretNames, omittedNames } = parseExtraEnv(publicBundle, secretBundle);
  const env = { ...process.env, ...values };
  const args = Object.keys(values).flatMap((name) => ["-e", name]);
  for (const [manifest, names] of [
    [SECRET_NAMES_MANIFEST, secretNames],
    [PUBLIC_NAMES_MANIFEST, publicNames],
    [OMITTED_NAMES_MANIFEST, omittedNames],
  ]) {
    if (!names.length) continue;
    env[manifest] = JSON.stringify(names);
    args.push("-e", manifest);
  }
  return { env, args, secretNames };
}

async function launch(temp, dockerArgs) {
  const extra = extraEnvironment();
  const delivered = FRAMEWORK_SECRET_NAMES.filter((name) =>
    dockerArgs.some((arg, i) => arg === name && dockerArgs[i - 1] === "-e"));
  const secrets = collectSecrets(extra.env, [...delivered, ...extra.secretNames]);
  registerMasks(secrets);
  const patterns = compilePatterns(secrets);

  const privateDir = mkdtempSync(join(temp, PRIVATE_PREFIX));
  let artifactDir;
  let status = 1;
  let ready = false;
  try {
    const mount = join(privateDir, "logs");
    const capturePath = join(privateDir, "docker-output.log");
    const name = `run-agent-${randomUUID()}`;
    mkdirSync(mount);
    chmodSync(mount, 0o777); // the container's uid may differ from the runner's
    writeFileSync(join(privateDir, "container-name"), name);

    const args = ["-v", `${mount}:${CONTAINER_LOGS}`, ...extra.args];
    // Opened before anything is spawned, so a failure here starts no container.
    const capture = openSync(capturePath, "wx", 0o600);
    let run;
    let gone = false;
    try {
      run = await runContainer(name, [...args, ...dockerArgs], extra.env, capture, patterns);
      status = run.status;
    } finally {
      // Also on failure: the container holds credentials and must not outlive us.
      gone = await ensureContainerGone(name);
      closeSync(capture);
    }

    if (!run.captured) throw new RedactionError("could not capture container output");
    if (!gone) throw new RedactionError("could not confirm that the container stopped");
    artifactDir = mkdtempSync(join(temp, "agent-logs-"));
    redactFile(capturePath, join(artifactDir, "container.log"), patterns);
    copyTranscripts(join(mount, "session"), join(artifactDir, "session"), patterns);
    ready = true;
  } catch (error) {
    console.log(`::error::run-agent: no logs will be uploaded: ${describeError(error)}`);
    if (artifactDir) rmSync(artifactDir, { recursive: true, force: true });
  } finally {
    removePrivateDirectory(privateDir);
  }

  const outputs = [`container-exit-code=${status}`, `logs-ready=${ready}`];
  if (ready) outputs.push(`logs-dir=${artifactDir}`);
  appendFileSync(process.env.GITHUB_OUTPUT, `${outputs.join("\n")}\n`);
  return status || (ready ? 0 : 1);
}

const args = process.argv.slice(2);
process.stdout.on("error", () => {}); // a closed log pipe must not stop the run
try {
  const temp = process.env.RUNNER_TEMP;
  if (!temp) throw new RedactionError("RUNNER_TEMP is required");
  process.exitCode = args[0] === "--cleanup" ? await cleanup(temp) : await launch(temp, args);
} catch (error) {
  console.log(`::error::run-agent: ${describeError(error)}`);
  process.exitCode = 1;
}
