/**
 * Exercises the outgoing secret guard through the entrypoint's own action
 * functions, with real Git repositories, a bare remote and synthetic secrets.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const scripts = new URL("../../../docker/scripts", import.meta.url).pathname;
const entrypoint = readFileSync(join(scripts, "entrypoint.sh"), "utf8");
const SECRET = 'syn/thetic-"canary"-4821';
const ESCAPED = JSON.stringify(SECRET).slice(1, -1);
const FEATURE = "refs/heads/feature";

let root: string, remote: string, agent: string, writer: string, baseline: string;
let env: NodeJS.ProcessEnv;

function git(dir: string, ...args: string[]) {
  return execFileSync("git", ["-C", dir, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function commit(dir: string, name: string) {
  writeFileSync(join(dir, name), name);
  git(dir, "add", "-A");
  git(dir, "commit", "-m", name);
  return git(dir, "rev-parse", "HEAD");
}
const refs = () => git(remote, "for-each-ref", "--format=%(refname) %(objectname)");

interface Options { env?: NodeJS.ProcessEnv; guardedCommand?: string }

/** Run one action with the model replaced by a script; $SECRET is the value. */
function run(action: string, model: string, options: Options = {}) {
  const body = entrypoint.match(new RegExp(`^action_${action}\\(\\) \\{\\n[\\s\\S]*?^\\}`, "m"))?.[0] ?? "";
  const events = join(root, "events");
  writeFileSync(events, "");
  writeFileSync(join(root, "model.sh"), `set -euo pipefail\n${model}\n`);
  const result = spawnSync("bash", ["-euo", "pipefail", "-c", `
    for lib in secret-redaction pre-commit-checks branch-push model-push-guard outgoing-secret-guard reply-only-rereview; do
      source "$SCRIPTS_DIR/lib/$lib.sh"
    done
    secret_redaction_init
    log() { printf '%s\\n' "$*"; }
    setup_repo() { cd "$WORK_DIR"; }
    fix_checks_should_run() { return 0; }
    agent_escalated_issue() { return 1; }
    gh() {
      printf 'gh %s\\n' "$*" >> "$EVENTS"
      case "$*" in
        'issue view'*) echo '{"title":"t","body":"b","labels":[],"comments":[]}' ;;
        *'--json labels'*) echo '{"labels":[]}' ;;
        *'--json title,body,baseRefName'*) echo '{"title":"t","body":"","baseRefName":"main"}' ;;
        *'--json baseRefName'*) echo main ;;
        'pr list'*) [[ ! -e "$ROOT/session-over" ]] || echo https://example.invalid/pull/7 ;;
        'pr create'*) echo https://example.invalid/pull/7 ;;
        *sub_issues*) echo 1 ;;
        api*) echo '[]' ;;
      esac
    }
    # Like a CLI that filters its tools' environment: the hook gets no secret.
    run_agent() {
      env -u SYNTHETIC_TOKEN -u AGENT_SECRET_ENV_NAMES SECRET="$SYNTHETIC_TOKEN" bash "$ROOT/model.sh" || return
      touch "$ROOT/session-over"
    }
    request_rereview() { echo rereview >> "$EVENTS"; }
    inject_authored_by_marker() { echo marker >> "$EVENTS"; }
    check_pr_readiness_and_promote() { echo promote >> "$EVENTS"; }
    eval "$ACTION_BODY"
    ${options.guardedCommand ?? `action_${action}`}
  `], { cwd: agent, encoding: "utf8", env: {
    ...env, SCRIPTS_DIR: scripts, WORK_DIR: agent, ROOT: root, EVENTS: events, ACTION_BODY: body, WRITER: writer, BASELINE: baseline,
    AGENT_ACTION: action.replace("_", "-"), GITHUB_ISSUE_NUMBER: "123", GITHUB_RUN_ID: "1", GITHUB_REPO: "example/repo", GH_TOKEN: "test-token",
    ...(["implement", "design", "fix_deployment"].includes(action) ? {} : { GITHUB_PR_NUMBER: "9" }),
    CODE_REVIEWERS: "[]", PRE_COMMIT_CHECK_CMD: "false", PRE_COMMIT_SCRIPTS_DIR: ".",
    AGENT_SECRET_ENV_NAMES: '["SYNTHETIC_TOKEN"]', SYNTHETIC_TOKEN: SECRET, ...options.env,
  } });
  return { ...result, output: result.stdout + result.stderr, events: readFileSync(events, "utf8") };
}

function expectBlocked(result: ReturnType<typeof run>, before: string, reason: string | RegExp = /SYNTHETIC_TOKEN in \w+/) {
  expect(result.status, result.output).not.toBe(0);
  expect(result.output).toMatch(reason);
  expect(refs()).toBe(before);
  expect(result.events).not.toMatch(/^(marker|promote|rereview)$|^gh pr (ready|create)/m);
  for (const text of [result.output, result.events]) {
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(ESCAPED);
  }
  // Configuration is restored and nothing is left behind.
  expect(spawnSync("git", ["-C", agent, "config", "--local", "core.hooksPath"], { env }).status).toBe(1);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "outgoing guard "));
  [remote, agent, writer] = ["remote.git", "agent", "writer"].map((name) => join(root, name));
  // Inherit only PATH, so ambient CI or agent variables cannot change results.
  env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" };
  git(root, "init", "-b", "main", "--bare", remote);
  git(root, "clone", remote, agent);
  git(agent, "checkout", "-B", "main");
  commit(agent, "initial");
  git(agent, "push", "origin", "main");
  git(agent, "checkout", "-b", "feature");
  baseline = commit(agent, "baseline");
  git(agent, "push", "origin", "feature");
  git(root, "clone", "-b", "feature", remote, writer);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const leaks: Array<[string, string]> = [
  ["added and removed again in a later commit", 'echo "x $SECRET y" > leak; git add .; git commit -qm add; git rm -q leak; git commit -qm remove'],
  ["in a binary blob", 'printf "\\0\\377%s\\0\\1" "$SECRET" > leak; git add .; git commit -qm binary'],
  ["JSON-escaped", `printf '%s' '{"v":"${ESCAPED}"}' > leak; git add .; git commit -qm json`],
  ["in a path spanning directories", 'mkdir -p "$(dirname "$SECRET")"; echo x > "$SECRET"; git add .; git commit -qm path'],
  ["in a path a file was moved to and from", 'mkdir -p "$(dirname "$SECRET")"; git mv initial "$SECRET"; git commit -qm move; git mv "$SECRET" initial; git commit -qm back'],
  ["in a commit message", 'git commit -q --allow-empty -m "subject" -m "uses $SECRET"; git commit -q --allow-empty -m later'],
  ["on a merged side branch", 'git checkout -qb side; echo "$SECRET" > leak; git add .; git commit -qm side; git rm -q leak; git commit -qm clean; git checkout -q -; git commit -q --allow-empty -m own; git merge -q side -m merge'],
  ["in a path removed by a merge", 'git checkout -qb side; mkdir -p "$(dirname "$SECRET")"; echo x > "$SECRET"; git add .; git commit -qm side; git checkout -q -; git commit -q --allow-empty -m own; git merge -q --no-commit side; git rm -qf "$SECRET"; git commit -qm merge'],
];

describe("entrypoint-owned pushes", () => {
  describe.each(["fix_checks", "respond_review", "fix_deployment"])("%s", (action) => {
    it.each(leaks)("blocks a secret %s", (_, script) => {
      const before = refs();
      const result = run(action, script);
      expectBlocked(result, before);
      const target = action === "fix_deployment" ? "123" : "9";
      expect(result.events).toContain(`issues/${target}/labels -f labels[]=human-required`);
      expect(result.events).toMatch(/- SYNTHETIC_TOKEN in [a-z ]+ [0-9a-f]{40}/);
    });

    it("publishes clean commits, with the failing test backstop still fail-open", () => {
      const result = run(action, "mkdir -p .github; echo ok > .github/f; git add .; git commit -qm clean");
      expect(result.status, result.output).toBe(0);
      const ref = action === "fix_deployment" ? "refs/heads/agent/fix-deploy-issue-123" : FEATURE;
      expect(git(remote, "rev-parse", ref)).toBe(git(agent, "rev-parse", "HEAD"));
      expect(result.events).toContain("marker");
      expect(result.output).toMatch(/check/i);
      expect(result.events).not.toContain("human-required");
    });
  });

  it("blocks a history rewrite published with the pinned lease", () => {
    const before = refs();
    expectBlocked(run("respond_review", 'echo "$SECRET" > leak; git add .; git commit -q --amend -m rewritten'), before);
  });

  it("publishes a clean history rewrite", () => {
    const result = run("respond_review", "echo ok > f; git add .; git commit -q --amend -m rewritten");
    expect(result.status, result.output).toBe(0);
    expect(git(remote, "rev-parse", FEATURE)).toBe(git(agent, "rev-parse", "HEAD"));
  });

  describe("resolve_conflicts", () => {
    const advanceMain = (file: string) => {
      git(writer, "checkout", "main");
      writeFileSync(join(writer, file), "theirs\n");
      git(writer, "add", ".");
      git(writer, "commit", "-m", "main change");
      git(writer, "push", "origin", "main");
    };

    it("guards the clean merge path", () => {
      advanceMain("unrelated");
      // Not published yet, so the merge commit would carry it along.
      git(agent, "commit", "--allow-empty", "-m", `uses ${SECRET}`);
      const before = refs();
      const result = run("resolve_conflicts", "exit 9");
      expectBlocked(result, before);
      expect(result.events).toContain("labels[]=conflicts-escalated");
    });

    it("guards the resolved merge path", () => {
      advanceMain("baseline");
      const before = refs();
      const result = run("resolve_conflicts", 'echo "merged $SECRET" > baseline; git add baseline');
      expectBlocked(result, before);
      expect(result.events).toContain("labels[]=conflicts-escalated");
      expect(result.events).not.toContain("Conflict resolution summary");
    });

    it.each(["unrelated", "baseline"])("publishes a clean merge (main changed %s)", (file) => {
      advanceMain(file);
      const result = run("resolve_conflicts", "echo merged > baseline; git add baseline");
      expect(result.status, result.output).toBe(0);
      expect(git(remote, "rev-parse", FEATURE)).toBe(git(agent, "rev-parse", "HEAD"));
    });
  });
});

describe("model-owned pushes", () => {
  const push = 'git push origin "HEAD:refs/heads/topic"';

  describe.each(["implement", "design"])("%s", (action) => {
    it.each(leaks)("blocks a secret %s, even when the model ignores the failure", (_, script) => {
      const before = refs();
      const result = run(action, `${script}; ${push} || true`);
      expectBlocked(result, before);
      expect(result.events).toContain("issues/123/labels -f labels[]=human-required");
    });

    it("publishes clean commits and promotes", () => {
      const result = run(action, `echo ok > f; git add .; git commit -qm clean; ${push}`);
      expect(result.status, result.output).toBe(0);
      expect(git(remote, "rev-parse", "refs/heads/topic")).toBe(git(agent, "rev-parse", "HEAD"));
      expect(result.events).toContain("promote");
    });
  });

  it("checks updates to an existing branch", () => {
    const before = refs();
    expectBlocked(run("implement", 'echo "$SECRET" > leak; git add .; git commit -qm x; git push origin HEAD:feature || true'), before);
  });

  it("checks every ref in a push, including annotated tags", () => {
    const before = refs();
    expectBlocked(run("implement", 'git tag -a v1 -m "$SECRET"; git push origin HEAD:refs/heads/topic v1 || true'), before, /SYNTHETIC_TOKEN in tag/);
  });

  it("checks ref names without printing them", () => {
    const before = refs();
    const result = run("implement", 'git push origin "HEAD:refs/heads/plain-canary-77" >/dev/null 2>&1 || true', { env: { SYNTHETIC_TOKEN: "plain-canary-77" } });
    expectBlocked(result, before, /SYNTHETIC_TOKEN in the name of the ref/);
    expect(result.output).not.toContain("plain-canary-77");
  });

  it("refuses later pushes after a block, and still fails", () => {
    const before = refs();
    const result = run("implement", `git commit -q --allow-empty -m "$SECRET"; ${push} || true; git reset -q --hard HEAD~1; ${push} || true`);
    expectBlocked(result, before);
    expect(result.output).toContain("an earlier push in this run was blocked");
  });

  it("allows deleting a branch", () => {
    const result = run("implement", "git push origin :feature");
    expect(result.status, result.output).toBe(0);
    expect(refs()).not.toContain(FEATURE);
  });

  it("also guards pushes from the fix-deployment session", () => {
    const before = refs();
    expectBlocked(run("fix_deployment", `git commit -q --allow-empty -m "$SECRET"; ${push} || true`), before);
  });

  it("also guards pushes from the resolve-conflicts session", () => {
    git(writer, "checkout", "main");
    writeFileSync(join(writer, "baseline"), "theirs");
    git(writer, "add", ".");
    git(writer, "commit", "-m", "conflicting");
    git(writer, "push", "origin", "main");
    const before = refs();
    const result = run("resolve_conflicts", 'echo "$SECRET" > baseline; git add .; git commit -qm merged; git push origin HEAD:feature || true');
    expectBlocked(result, before);
  });

  it("runs an existing pre-push hook with the same input, and treats its rejection as retryable", () => {
    const hooks = join(agent, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "pre-push"), '#!/bin/bash\necho "args=$*" >> "$EVENTS"; cat >> "$EVENTS"\n[[ -e "$ROOT/allow" ]]\n');
    chmodSync(join(hooks, "pre-push"), 0o755);
    const result = run("implement", `if ${push}; then exit 5; fi; touch "$ROOT/allow"; ${push}`);
    expect(result.status, result.output).toBe(0);
    expect(result.events).toContain(`args=origin ${remote}`);
    expect(result.events).toContain(`refs/heads/topic ${"0".repeat(40)}`);
    expect(result.events.match(/args=/g)).toHaveLength(2);
    expect(refs()).toContain("refs/heads/topic");
  });

  it("does not run an existing hook when the scan blocks", () => {
    const hooks = join(agent, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "pre-push"), '#!/bin/bash\necho original-ran >> "$EVENTS"\n');
    chmodSync(join(hooks, "pre-push"), 0o755);
    const before = refs();
    const result = run("implement", `git commit -q --allow-empty -m "$SECRET"; ${push} || true`);
    expectBlocked(result, before);
    expect(result.events).not.toContain("original-ran");
  });

  it("propagates the model's own failure", () => {
    const before = refs();
    expectBlocked(run("implement", "exit 42"), before, /^(?![\s\S]*Outgoing secret guard)/);
  });
});

describe("failing closed", () => {
  const push = 'git push origin "HEAD:refs/heads/topic" || true';
  const object = '.git/objects/$(sed "s/^../&\\//" <<< "$id")';

  it.each([
    ["an unreadable blob", `echo data > f; git add .; git commit -qm x; id=$(git rev-parse HEAD:f); chmod u+w ${object}; echo junk > ${object}; ${push}`, "could not read|unreadable"],
    ["a missing blob", `echo data > f; git add .; git commit -qm x; echo more > f; git commit -qam y; id=$(git rev-parse HEAD~1:f); rm -f ${object}; ${push}`, "could not read|unreadable"],
    ["a remote tip that is not available locally", 'git -C "$WRITER" commit -q --allow-empty -m other; git -C "$WRITER" push -q origin feature; git push --force origin HEAD:feature || true', "baseline commit is not available"],
    ["a new ref at a destination other than origin", 'git init -q --bare "$ROOT/other.git"; git push "$ROOT/other.git" HEAD:refs/heads/topic || true', "no known baseline"],
    ["a truncated history", `git rev-parse HEAD > .git/shallow; ${push}`, "history is incomplete"],
    ["a ref that is not a commit", 'git push origin "$(git rev-parse HEAD:initial):refs/tags/blob" || true', "does not resolve to a commit"],
    ["a killed scanner", `pkill -f "outgoing-secret-guard.mjs serve .* $WORK_DIR"; ${push}`, "no verdict|guard failed"],
    ["a removed scanner socket", `rm "$(dirname "$(sed -n 's/^FAILED=//p' "$(git config core.hooksPath)/pre-push")")/socket"; ${push}`, "guard failed"],
    ["a replaced hooks path", "git config core.hooksPath .husky", "hook was replaced"],
  ])("blocks and fails on %s", (_, script, reason) => {
    const before = refs();
    const result = run("implement", script.replaceAll("$WORK_DIR", agent));
    expect(result.status, result.output).not.toBe(0);
    expect(result.output).toMatch(new RegExp(reason));
    expect(refs().replace(/.*refs\/heads\/feature.*/, "")).toBe(before.replace(/.*refs\/heads\/feature.*/, ""));
    expect(result.events).not.toMatch(/^(promote|marker)$/m);
  });

  it("does not use a local replacement object in place of the one being pushed", () => {
    const before = refs();
    expectBlocked(run("implement", `git commit -q --allow-empty -m "$SECRET"; bad=$(git rev-parse HEAD); git replace "$bad" "$(git commit-tree -p HEAD~1 -m clean HEAD^{tree})"; ${push}`), before);
  });

  it("needs a baseline for a new branch", () => {
    const before = refs();
    git(agent, "checkout", "-b", "other");
    expectBlocked(run("fix_checks", "git commit -q --allow-empty -m clean"), before, "no known baseline");
  });

  it("fails without a secret snapshot", () => {
    const before = refs();
    expectBlocked(run("implement", "", {
      guardedCommand: 'unset _SECRET_SNAPSHOT; git commit -q --allow-empty -m x; with_outgoing_secret_guard "$BASELINE" git push origin HEAD:topic',
    }), before, "Cannot determine whether injected secrets are present");
  });
});

describe("scope", () => {
  it("does nothing without injected secrets", () => {
    for (const overrides of [{ AGENT_SECRET_ENV_NAMES: "" }, { SYNTHETIC_TOKEN: "" }]) {
      const result = run("fix_checks", "[[ -z \"$(git config core.hooksPath)\" ]] || true; git commit -q --allow-empty -m 'syn/thetic'", { env: { GH_TOKEN: "syn/thetic", ...overrides } });
      expect(result.status, result.output).toBe(0);
      expect(git(remote, "rev-parse", FEATURE)).toBe(git(agent, "rev-parse", "HEAD"));
    }
  });

  it("ignores content the destination branch already has, and partial values", () => {
    git(agent, "commit", "--allow-empty", "-m", `already public ${SECRET}`);
    git(agent, "push", "origin", "feature");
    const result = run("fix_checks", 'printf "%s" "${SECRET%?}" > partial; git add .; git commit -qm clean');
    expect(result.status, result.output).toBe(0);
  });

  it("leaves no temporary directory behind", () => {
    const list = () => readdirSync("/tmp").filter((name) => /^(outgoing-secret|model-push)-guard\./.test(name) && existsSync(join("/tmp", name, "findings")));
    run("fix_checks", 'git commit -q --allow-empty -m "$SECRET"');
    expect(list()).toEqual([]);
  });

  it("wraps every push in the developer image", () => {
    for (const file of ["entrypoint.sh", ...readdirSync(join(scripts, "lib")).filter((f) => f.endsWith(".sh")).map((f) => `lib/${f}`)]) {
      const pushes = readFileSync(join(scripts, file), "utf8").split("\n")
        .filter((line) => !/^\s*#/.test(line) && /\bgit\s+(-\S+\s+\S+\s+)*push\s/.test(line) && !/^\s*'?echo /.test(line));
      for (const line of pushes) expect(line, file).toMatch(/with_outgoing_secret_guard "[^"]*" git push /);
      if (file === "entrypoint.sh") expect(pushes).toHaveLength(4);
      if (file === "lib/branch-push.sh") expect(pushes).toHaveLength(2);
    }
  });

  it.each(["implement", "design", "fix-deployment", "resolve-conflicts"])("wraps the %s model session", (prompt) => {
    expect(entrypoint).toMatch(new RegExp(`with_outgoing_secret_guard "[^"]*" run_agent "${prompt}\\.md"`));
  });
});
