import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Runs the real launcher against a fake `docker` that executes the real
 * entrypoint of either image (up to its model dispatch) with fake model CLIs.
 * The fakes write transcripts at the locations the pinned CLIs use.
 */

const repoRoot = new URL("../../../", import.meta.url);
const launcher = new URL(".github/actions/run-agent/launch-container.mjs", repoRoot).pathname;
const read = (path: string) => readFileSync(new URL(path, repoRoot), "utf8");

const SECRETS = {
  GH_TOKEN: "ghs_fixtureTOKEN/0123",
  ANTHROPIC_API_KEY: "sk-ant-fixture",
  OPENAI_API_KEY: "sk-openai-fixture",
  XAI_API_KEY: "xai-fixture-key",
  PACKAGE_TOKEN: 'pkg"quoted\\%value',
};

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Passes only `-e` variables through, maps the log mount, and reports 128+signal.
const FAKE_DOCKER = `#!/usr/bin/env node
const { spawnSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const state = process.env.FAKE_STATE;
const args = process.argv.slice(2);
fs.appendFileSync(state + "/docker-argv", args.join("\\n") + "\\n");
const pidFile = state + "/pid";
if (args[0] === "ps") {
  if (process.env.FAKE_STUCK) console.log("deadbeef");
  process.exit(0);
}
if (args[0] === "rm") {
  try { process.kill(-Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL"); } catch {}
  process.exit(0);
}
const env = { ...JSON.parse(process.env.FAKE_IMAGE_ENV || "{}"), PATH: process.env.PATH, HOME: state + "/home", FAKE_STATE: state, FAKE_MODE: process.env.FAKE_MODE };
for (let i = 1; i < args.length; i++) {
  if (args[i] === "-e") {
    const [name, ...value] = args[++i].split("=");
    env[name] = value.length ? value.join("=") : process.env[name];
  } else if (args[i] === "-v") {
    const [host, target] = args[++i].split(":");
    if (target === "/home/agent/logs") env.FAKE_LOGS = host;
  }
}
const child = spawn("bash", [state + "/entrypoint.sh"], { env, stdio: "inherit", detached: true });
fs.writeFileSync(pidFile, String(child.pid));
child.on("exit", (code, signal) => {
  if (process.env.FAKE_UNREADABLE) fs.writeFileSync(env.FAKE_LOGS + "/session/locked.json", "raw", { mode: 0 });
  process.exit(signal ? 137 : code);
});
`;

// Leaks every variable to stdout, stderr and the transcript, then acts per mode.
const FAKE_CLI = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const cli = path.basename(process.argv[1]);
const home = process.env.HOME;
const write = (file, text) => {
  fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
  fs.writeFileSync(path.join(home, file), text);
};
if (cli === "codex" && process.argv[2] === "login") {
  write(".codex/auth.json", fs.readFileSync(0, "utf8"));
  process.exit(0);
}
fs.writeFileSync(process.env.FAKE_STATE + "/model-env.json", JSON.stringify(process.env));
fs.writeFileSync(process.env.FAKE_STATE + "/model-input", process.argv.slice(2).join("\\n") + fs.readFileSync(0, "utf8"));
const names = ${JSON.stringify(Object.keys(SECRETS))}.filter((n) => process.env[n]);
const values = names.map((n) => process.env[n]);
const line = JSON.stringify({ output: values.join(" "), nested: JSON.stringify(values) }) + "\\n";
if (cli === "claude") {
  write(".claude/projects/-home-agent-work/abc.jsonl", line);
  write(".claude/settings.json", line);
} else if (cli === "codex") {
  write(".codex/sessions/2027/01/02/rollout-abc.jsonl", line);
} else {
  const dir = ".grok/sessions/%2Fhome%2Fagent%2Fwork/abc/";
  write(dir + "updates.jsonl", line);
  write(dir + "summary.json", line);
  write(dir + "system_prompt.txt", line);
  write(".grok/sessions/session_search.sqlite", line);
  write(".grok/logs/unified.jsonl", line);
  write(".grok/config.toml", line);
}
fs.writeSync(1, "stdout " + values.join(" ") + "\\n");
fs.writeSync(2, "stderr " + values.join(" ") + "\\n");
const mode = process.env.FAKE_MODE;
if (mode === "sigkill") process.kill(Number(fs.readFileSync(process.env.FAKE_STATE + "/pid", "utf8")), "SIGKILL");
if (mode === "fail") process.exit(42);
if (mode === "bad-session") fs.writeFileSync(process.env.FAKE_LOGS + "/session", "blocks the directory");
if (mode === "hang") setInterval(() => {}, 1000);
`;

type Image = "developer" | "reviewer";

/** The image's entrypoint, cut before its GitHub work, then invoking the model. */
function entrypointFixture(image: Image, state: string): string {
  const [path, end, invoke] =
    image === "developer"
      ? ["docker/scripts/entrypoint.sh", "# Actions\n# ---", 'run_agent implement.md "task"']
      : ["docker/reviewer/entrypoint.sh", "# File where the agent records", 'run_agent review.md "$FAKE_STATE/prompt"'];
  const source = read(path);
  const cut = source.indexOf(end);
  expect(cut).toBeGreaterThan(0);
  const root = new URL(image === "developer" ? "docker/scripts" : "docker/reviewer", repoRoot).pathname;
  return `${source.slice(0, cut)}\n${invoke}\n`
    .replaceAll("/home/agent/logs", "${FAKE_LOGS}")
    .replaceAll('SCRIPTS_DIR="/opt/agent"', `SCRIPTS_DIR="${root}"`)
    .replaceAll('WORK_DIR="/home/agent/work"', `WORK_DIR="${state}/work"`);
}

function setup(image: Image, model: string, key: string, mode: string, extraEnv: Record<string, string> = {}) {
  const state = mkdtempSync(join(tmpdir(), "run-agent-finalization-"));
  tempDirs.push(state);
  for (const dir of ["bin", "home", "work", "temp"]) mkdirSync(join(state, dir));
  writeFileSync(join(state, "bin", "docker"), FAKE_DOCKER, { mode: 0o755 });
  for (const cli of ["claude", "codex", "grok"]) writeFileSync(join(state, "bin", cli), FAKE_CLI, { mode: 0o755 });
  writeFileSync(join(state, "entrypoint.sh"), entrypointFixture(image, state));
  writeFileSync(join(state, "prompt"), "review this");
  writeFileSync(join(state, "output"), "");
  const args = [
    launcher, "-e", "GH_TOKEN", "-e", key, "-e", "GITHUB_REPO=acme/widgets",
    "-e", "GITHUB_PR_NUMBER=1", "-e", "AGENT_ACTION=implement", "-e", `AGENT_MODEL=${model}`, "image:tag",
  ];
  const env = {
    ...SECRETS,
    PACKAGE_TOKEN: "ambient-runner-value", // must never be used
    PATH: `${join(state, "bin")}:${process.env.PATH}`,
    RUNNER_TEMP: join(state, "temp"),
    GITHUB_OUTPUT: join(state, "output"),
    _EXTRA_SECRET_ENV: `PACKAGE_TOKEN=${SECRETS.PACKAGE_TOKEN}\n`,
    FAKE_STATE: state,
    FAKE_MODE: mode,
    ...extraEnv,
  };
  return { state, args, env };
}

function inspect(state: string) {
  const outputs = Object.fromEntries(
    readFileSync(join(state, "output"), "utf8").trim().split("\n").filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)),
  ) as Record<string, string>;
  const artifact: Record<string, string> = {};
  if (outputs["logs-dir"]) {
    const files = spawnSync("find", [".", "-type", "f"], { cwd: outputs["logs-dir"], encoding: "utf8" }).stdout;
    for (const f of files.trim().split("\n")) artifact[f.slice(2)] = readFileSync(join(outputs["logs-dir"], f), "utf8");
  }
  return { outputs, artifact, temp: readdirSync(join(state, "temp")) };
}

function run(...options: Parameters<typeof setup>) {
  const { state, args, env } = setup(...options);
  const result = spawnSync(process.execPath, args, { env, encoding: "utf8" });
  return { ...inspect(state), state, status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function expectClean(text: string) {
  for (const value of Object.values(SECRETS)) {
    expect(text).not.toContain(value);
    expect(text).not.toContain(JSON.stringify(value).slice(1, -1));
  }
}

const PROVIDERS = [
  ["sonnet", "ANTHROPIC_API_KEY", ["session/claude/-home-agent-work/abc.jsonl"]],
  ["gpt-6-astra", "OPENAI_API_KEY", ["session/codex/2027/01/02/rollout-abc.jsonl"]],
  ["grok-4.5", "XAI_API_KEY", [
    "session/grok/logs/unified.jsonl",
    "session/grok/sessions/%2Fhome%2Fagent%2Fwork/abc/summary.json",
    "session/grok/sessions/%2Fhome%2Fagent%2Fwork/abc/updates.jsonl",
  ]],
] as const;

for (const image of ["developer", "reviewer"] as const) {
  describe(`${image} image through the launcher`, () => {
    it.each(PROVIDERS)("%s: harvests exactly the redacted transcripts", (model, key, transcripts) => {
      const result = run(image, model, key, "ok");
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.outputs).toMatchObject({ "logs-ready": "true", "container-exit-code": "0" });
      expect(Object.keys(result.artifact).sort()).toEqual(["container.log", ...transcripts]);
      for (const [file, text] of Object.entries(result.artifact)) {
        expectClean(text);
        for (const name of ["GH_TOKEN", key, "PACKAGE_TOKEN"]) expect(text, file).toContain(`***REDACTED-${name}***`);
      }
      // Only the artifact directory survives; nothing private is left behind.
      expect(result.temp).toEqual([result.outputs["logs-dir"].split("/").at(-1)]);
    });

    it.each(PROVIDERS)("%s: delivers the bundles to the model by name", (model, key) => {
      const result = run(image, model, key, "ok", {
        _EXTRA_ENV: "PROJECT_MODE=a=b $(id) 'c' # d\r\nPROJECT_UNSET=\r\n",
        _EXTRA_SECRET_ENV: `PACKAGE_TOKEN=${SECRETS.PACKAGE_TOKEN}\nMISSING_TOKEN=\n`,
        PROJECT_UNSET: "ambient", MISSING_TOKEN: "ambient", PROJECT_AMBIENT: "ambient",
        FAKE_IMAGE_ENV: JSON.stringify({ PROJECT_UNSET: "image", MISSING_TOKEN: "image", PROJECT_IMAGE: "image" }),
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const env = JSON.parse(readFileSync(join(result.state, "model-env.json"), "utf8"));
      expect(env).toMatchObject({
        PROJECT_MODE: "a=b $(id) 'c' # d", PACKAGE_TOKEN: SECRETS.PACKAGE_TOKEN, PROJECT_IMAGE: "image",
      });
      for (const name of ["PROJECT_UNSET", "MISSING_TOKEN", "PROJECT_AMBIENT", "_EXTRA_ENV", "_EXTRA_SECRET_ENV", "_EXTRA_ENV_CONTEXT"]) {
        expect(env, name).not.toHaveProperty(name);
      }
      const input = readFileSync(join(result.state, "model-input"), "utf8");
      expect(input).toContain("- Secret: `PACKAGE_TOKEN`\n- Public: `PROJECT_MODE`\n");
      expect(input).not.toContain("MISSING_TOKEN");
      expectClean(input);
      const argv = readFileSync(join(result.state, "docker-argv"), "utf8");
      expect(argv).toContain("-e\nPROJECT_MODE\n");
      expect(argv).not.toContain("$(id)");
    });

    it("adds nothing when no bundle is passed", () => {
      const result = run(image, "sonnet", "ANTHROPIC_API_KEY", "ok", { _EXTRA_ENV: "", _EXTRA_SECRET_ENV: "" });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const env = readFileSync(join(result.state, "model-env.json"), "utf8");
      expect(env).not.toMatch(/PACKAGE_TOKEN|AGENT_\w+_ENV_NAMES/);
      expect(readFileSync(join(result.state, "model-input"), "utf8")).not.toContain("Injected environment variables");
    });

    it("preserves a failing exit status and still publishes sanitized logs", () => {
      const result = run(image, "sonnet", "ANTHROPIC_API_KEY", "fail");
      expect(result.status).toBe(42);
      expect(result.outputs).toMatchObject({ "logs-ready": "true", "container-exit-code": "42" });
      Object.values(result.artifact).forEach(expectClean);
    });

    it("publishes no raw output after SIGKILL skips the exit trap", () => {
      const result = run(image, "sonnet", "ANTHROPIC_API_KEY", "sigkill");
      expect(result.status).toBe(137);
      expect(result.artifact["container.log"]).toContain("***REDACTED-GH_TOKEN***");
      Object.values(result.artifact).forEach(expectClean);
      expect(result.temp).toHaveLength(1);
    });

    it("fails the container when its own redaction pass fails", () => {
      const result = run(image, "sonnet", "ANTHROPIC_API_KEY", "bad-session");
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("secret redaction failed: EEXIST");
      Object.values(result.artifact).forEach(expectClean);
    });
  });
}

describe("launcher", () => {
  it("redacts live output, escapes masks, and keeps values out of argv", () => {
    const result = run("developer", "sonnet", "ANTHROPIC_API_KEY", "ok");
    const lines = result.stdout.split("\n");
    expect(lines).toContain(`::add-mask::${SECRETS.PACKAGE_TOKEN.replace("%", "%25")}`);
    expect(lines).toContain(`::add-mask::${SECRETS.GH_TOKEN}`);
    expect(result.stdout).not.toContain(SECRETS.OPENAI_API_KEY); // not delivered
    expectClean(lines.filter((l) => !l.startsWith("::add-mask::")).join("\n"));
    expectClean(readFileSync(join(result.state, "docker-argv"), "utf8"));
    expectClean(readFileSync(join(result.state, "output"), "utf8"));
  });

  it.each([["ok", 1], ["fail", 42]])("withholds logs when the container may still be running (%s)", (mode, status) => {
    const result = run("developer", "sonnet", "ANTHROPIC_API_KEY", mode, { FAKE_STUCK: "1" });
    expect(result.status).toBe(status);
    expect(result.outputs["logs-ready"]).toBe("false");
    expect(result.outputs["logs-dir"]).toBeUndefined();
    expect(result.temp).toEqual([]);
  }, 20_000);

  it.each([["ok", 1], ["fail", 42]])("withholds all logs when runner-side redaction fails (%s)", (mode, status) => {
    const result = run("developer", "sonnet", "ANTHROPIC_API_KEY", mode, { FAKE_UNREADABLE: "1" });
    expect(result.status).toBe(status);
    expect(result.stdout).toContain("::error::run-agent: no logs will be uploaded: EACCES");
    expect(result.outputs).toEqual({ "logs-ready": "false", "container-exit-code": mode === "ok" ? "0" : "42" });
    expect(result.temp).toEqual([]);
  });

  it("does not start a container when the secret set is invalid", () => {
    const result = run("developer", "sonnet", "ANTHROPIC_API_KEY", "ok", { _EXTRA_SECRET_ENV: "PACKAGE_TOKEN=first-canary\nsecond-canary" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("AGENT_EXTRA_ENV record on line 2");
    expect(result.stdout + result.stderr).not.toContain("canary");
    expect(existsSync(join(result.state, "docker-argv"))).toBe(false);
    expect(result.outputs["logs-ready"]).toBeUndefined();
  });

  /** Runs the launcher with a module that patches Node built-ins loaded first. */
  function runPatched(patch: string, mode: string, extraEnv: Record<string, string> = {}) {
    const { state, args, env } = setup("developer", "sonnet", "ANTHROPIC_API_KEY", mode, extraEnv);
    const preload = join(state, "preload.cjs");
    writeFileSync(preload, `${patch}\nrequire("node:module").syncBuiltinESMExports();\n`);
    // SIGKILL: a catchable signal would trigger the launcher's own container cleanup and hide a leak.
    const result = spawnSync(process.execPath, ["--require", preload, ...args], {
      env, encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL",
    });
    return { ...inspect(state), state, status: result.status, stdout: result.stdout };
  }

  it("does not start a container when the capture file cannot be created", () => {
    const result = runPatched(`
      const fs = require("node:fs");
      const open = fs.openSync;
      fs.openSync = (path, ...rest) => {
        if (String(path).endsWith("docker-output.log")) throw Object.assign(new Error("full"), { code: "ENOSPC" });
        return open(path, ...rest);
      };`, "ok");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("no logs will be uploaded: ENOSPC");
    expect(result.outputs["logs-ready"]).toBe("false");
    expect(existsSync(join(result.state, "docker-argv"))).toBe(false);
    expect(result.temp).toEqual([]);
  });

  it("stops the container when the launcher fails after starting it", () => {
    const result = runPatched(`
      const cp = require("node:child_process");
      const spawn = cp.spawn;
      cp.spawn = (...args) => {
        const child = spawn(...args);
        if (args[0] === "bash") child.stdout.once("data", () => child.emit("error", new Error("injected")));
        return child;
      };`, "hang", { FAKE_STUCK: "1" });
    expect(result.status).toBe(1);
    expect(result.outputs["logs-ready"]).toBe("false");
    const pid = Number(readFileSync(join(result.state, "pid"), "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
    expect(result.temp).toEqual([]);
  }, 20_000);

  async function startHanging() {
    const fixture = setup("developer", "sonnet", "ANTHROPIC_API_KEY", "hang");
    const child = spawn(process.execPath, fixture.args, { env: fixture.env, stdio: ["ignore", "pipe", "inherit"] });
    const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
    await new Promise<void>((resolve) => {
      let seen = "";
      child.stdout.on("data", (d) => { if ((seen += d).includes("stderr ")) resolve(); });
    });
    return { ...fixture, child, exited };
  }

  it("stops the container and sanitizes its logs on cancellation", async () => {
    const { state, child, exited } = await startHanging();
    child.kill("SIGINT");
    expect(await exited).not.toBe(0);
    const { outputs, artifact, temp } = inspect(state);
    expect(outputs["logs-ready"]).toBe("true");
    Object.values(artifact).forEach(expectClean);
    expect(temp).toHaveLength(1);
  }, 20_000);

  it("announces nothing when killed, and --cleanup removes the raw files", async () => {
    const { state, env, child, exited } = await startHanging();
    child.kill("SIGKILL");
    await exited;
    expect(inspect(state).outputs).toEqual({});
    expect(inspect(state).temp).toHaveLength(1);
    const pid = Number(readFileSync(join(state, "pid"), "utf8"));
    const cleaned = spawnSync(process.execPath, [launcher, "--cleanup"], { env: { ...env, FAKE_STUCK: "1" }, encoding: "utf8" });
    expect(cleaned.status, cleaned.stdout + cleaned.stderr).toBe(0);
    expect(inspect(state).temp).toEqual([]);
    expect(() => process.kill(pid, 0)).toThrow();
  }, 20_000);
});

describe("workflow upload gates", () => {
  const workflows = readdirSync(new URL(".github/workflows/", repoRoot))
    .filter((f) => f.endsWith(".yml"))
    .map((f) => [f, read(`.github/workflows/${f}`)] as const)
    .filter(([, text]) => /uses: \S*\.github\/actions\/run-agent\s/.test(text));

  it("covers all eight agent-container workflows", () => {
    expect(workflows).toHaveLength(8);
  });

  it.each(workflows)("%s uploads only sanitized logs", (_name, text) => {
    const steps = text.split(/^ {6}- /m);
    const agent = steps.filter((s) => s.includes(".github/actions/run-agent\n"));
    const uploads = steps.filter((s) => s.includes("actions/upload-artifact@"));
    expect(agent).toHaveLength(1);
    expect(agent[0]).toMatch(/^ {8}id: agent$/m);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toContain("if: always() && steps.agent.outputs.logs-ready == 'true'\n");
    expect(uploads[0]).toContain("path: ${{ steps.agent.outputs.logs-dir }}\n");
    expect(text).not.toContain("}/agent-logs");
  });
});
