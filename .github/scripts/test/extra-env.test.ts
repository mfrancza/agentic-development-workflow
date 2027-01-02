import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Parser, name policy, workflow wiring, and prompt contracts for the optional
 * environment bundles. Delivery through the real launcher and entrypoints is
 * covered by run-agent-finalization.test.ts.
 */

const repoRoot = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, repoRoot), "utf8");
const list = (path: string) => readdirSync(new URL(path, repoRoot)).map((f) => `${path}${f}`);
const shellHelper = new URL("docker/scripts/lib/extra-env.sh", repoRoot).pathname;
// Plain JavaScript shipped in the images, so it has no type declarations.
const lib = await import(/* @vite-ignore */ new URL("docker/scripts/lib/extra-env.mjs", repoRoot).href);

describe("bundle parser", () => {
  it("keeps values literal", () => {
    const value = ` a=b "c" 'd' $E \`f\` $(g) %0A \\n # h `;
    expect(lib.parseExtraEnv(`ONE=${value}\n\n  \nTWO=x`, `THREE=${value}`)).toEqual({
      values: { ONE: value, TWO: "x", THREE: value }, publicNames: ["ONE", "TWO"], secretNames: ["THREE"], omittedNames: [],
    });
  });

  it("removes only the record terminator's CR", () => {
    expect(lib.parseExtraEnv("A1=x\r\nB1=y\r\r\nC1=\r\n", "").values).toEqual({ A1: "x", B1: "y\r" });
  });

  it("reports empty values as omitted and accepts absent bundles", () => {
    expect(lib.parseExtraEnv("A1=\nB1=x", "C1=")).toMatchObject({ values: { B1: "x" }, omittedNames: ["A1", "C1"] });
    expect(lib.parseExtraEnv(undefined, undefined).values).toEqual({});
  });

  it.each([
    ["a continuation line", "KEY=-----BEGIN\ncanary/value\n", "line 2"],
    ["an invalid name", "canary-name=x", "line 1"],
    ["an empty name", "=canary", "line 1"],
    ["surrounding whitespace", " KEY=canary", "line 1"],
    ["an export prefix", "export KEY=canary", "line 1"],
    ["a NUL", "KEY=canary\0", "NUL"],
  ])("rejects %s without echoing it", (_label, bundle, message) => {
    let error: Error | undefined;
    try { lib.parseExtraEnv("", bundle); } catch (e) { error = e as Error; }
    expect(error?.message).toContain(message);
    expect(error?.message).not.toContain("canary");
  });

  it.each([["A1=x\nA1=y", ""], ["", "A1=x\nA1="], ["A1=x", "A1=y"]])("rejects duplicates: %j %j", (pub, secret) => {
    expect(() => lib.parseExtraEnv(pub, secret)).toThrow("A1 is declared more than once");
  });

  it("rejects a reserved name even when its value is empty", () => {
    expect(() => lib.parseExtraEnv("", "OPENAI_API_KEY=")).toThrow("OPENAI_API_KEY is not allowed");
  });
});

describe("reserved names", () => {
  it.each([
    "AGENT_X", "GITHUB_TOKEN", "RUNNER_X", "ACTIONS_X", "_X", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "XAI_API_KEY",
    "CLAUDE_MODEL", "GH_TOKEN", "GIT_DIR", "SSH_AUTH_SOCK", "LD_PRELOAD", "DYLD_X", "BASH_ENV", "PATH", "HOME", "USER",
    "LOGNAME", "SHELL", "ENV", "SHELLOPTS", "BASHOPTS", "IFS", "CDPATH", "NODE_OPTIONS", "NODE_PATH", "PYTHONPATH",
    "PYTHONHOME", "DOCKER_CONFIG", "DOCKER_HOST", "status",
  ])("reserves %s", (name) => expect(lib.reservedRule(name)).toBeDefined());

  it.each(["NODE_AUTH_TOKEN", "NPM_TOKEN", "HTTPS_PROXY", "https_proxy", "npm_config_registry", "TF_VAR_region"])(
    "allows %s", (name) => expect(lib.reservedRule(name)).toBeUndefined());

  it("covers every variable used by run-agent and both entrypoints", () => {
    const shell = [
      ".github/actions/run-agent/action.yml", "docker/scripts/entrypoint.sh", "docker/scripts/expand_team_refs.sh",
      "docker/scripts/git-askpass.sh", "docker/reviewer/entrypoint.sh",
      ...[...list("docker/scripts/lib/"), ...list("docker/reviewer/lib/")].filter((f) => f.endsWith(".sh")),
    ];
    const node = [...list(".github/actions/run-agent/"), ...list("docker/scripts/lib/")].filter((f) => f.endsWith(".mjs"));
    const used = new Set<string>();
    const collect = (files: string[], patterns: RegExp[]) => {
      for (const file of files) {
        for (const pattern of patterns) for (const m of read(file).replace(/^\s*(?:#|\/\/).*$/gm, "").matchAll(pattern)) used.add(m[1]);
      }
    };
    collect(shell, [/\$\{?[#!]?([A-Z_][A-Z0-9_]*)\b/g, /(?<![\w.-])([A-Z_][A-Z0-9_]*)(?:\[[^\]]*\])?\+?=/g, /-e ([A-Z_]+)/g,
      /^ {8}([A-Z_]+): /gm]);
    collect(node, [/\benv\.([A-Z_]+)/g]);
    used.delete("NF"); // an awk built-in
    used.delete("ARGS"); // jq's $ARGS
    used.delete("NAME"); // the "NAME=value" placeholder in action.yml
    expect(used.size).toBeGreaterThan(100);
    const missing = [...used].filter((name) => !lib.reservedRule(name)).sort();
    expect(missing, "add these to RESERVED_NAMES in docker/scripts/lib/extra-env.mjs and copy it to docker/reviewer/lib/").toEqual([]);
  });
});

describe("container side", () => {
  it.each(["extra-env.mjs", "extra-env.sh"])("%s is identical in both images", (name) => {
    expect(read(`docker/reviewer/lib/${name}`)).toBe(read(`docker/scripts/lib/${name}`));
  });

  const init = (env: Record<string, string>) =>
    spawnSync("bash", ["-c", `source ${shellHelper}; extra_env_init; echo started`], {
      env: { PATH: process.env.PATH, ...env }, encoding: "utf8",
    });

  it.each<Record<string, string>>([
    { AGENT_SECRET_ENV_NAMES: '["PATH"]' },
    { AGENT_OMITTED_ENV_NAMES: '["GH_TOKEN"]' },
    { AGENT_PUBLIC_ENV_NAMES: '["A1"]', AGENT_SECRET_ENV_NAMES: '["A1"]' },
    { AGENT_OMITTED_ENV_NAMES: '["A1; id"]' },
    { AGENT_PUBLIC_ENV_NAMES: "A1" },
  ])("refuses to start with manifest %j", (env) => {
    const result = init(env);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("extra environment rejected");
  });
});

const workflows = list(".github/workflows/").filter((f) => f.endsWith(".yml")).map((f) => [f, read(f)] as const);
const launching = workflows.filter(([, text]) => /uses: \S*\.github\/actions\/run-agent\s/.test(text));
const SECRET = "${{ secrets.AGENT_EXTRA_ENV }}";

describe("workflow wiring", () => {
  it("finds all eight agent-container workflows", () => expect(launching).toHaveLength(8));

  const orchestrator = workflows.filter(([f]) => f.endsWith("/agent-review-reusable.yml"));
  it.each([...launching, ...orchestrator])("%s declares both bundles as optional", (_file, text) => {
    expect(text).toMatch(/^ {6}extra-env:(?: \{ required: false, type: string, default: '' \}|\n(?: {8}.*\n)*? {8}required: false\n {8}type: string\n {8}default: ''\n)/m);
    expect(text).toMatch(/^ {6}AGENT_EXTRA_ENV:(?: \{ required: false \}|\n {8}description: .*\n {8}required: false)$/m);
  });

  it.each(launching)("%s binds the secret only in the container step", (_file, text) => {
    const steps = text.split(/^ {6}- /m).filter((s) => s.includes(SECRET));
    expect(steps).toHaveLength(1);
    expect(steps[0]).toContain(".github/actions/run-agent\n");
    expect(steps[0]).toContain("          extra-env: ${{ inputs.extra-env }}\n");
    expect(steps[0]).toContain(`          extra-secret-env: ${SECRET}\n`);
    expect(text.split("secrets.AGENT_EXTRA_ENV")).toHaveLength(2);
  });

  it("forwards both bundles from the review orchestrator to its worker", () => {
    const review = orchestrator[0][1].split(/^ {2}review:$/m)[1];
    expect(review).toContain("      extra-env: ${{ inputs.extra-env }}\n");
    expect(review).toContain(`      AGENT_EXTRA_ENV: ${SECRET}\n`);
    expect(orchestrator[0][1].split("secrets.AGENT_EXTRA_ENV")).toHaveLength(2);
  });

  it("opts no repository-owned caller in", () => {
    for (const [file, text] of workflows.filter(([f]) => !f.endsWith("-reusable.yml"))) {
      expect(text, file).not.toMatch(/extra-env|AGENT_EXTRA_ENV/);
    }
  });

  it("reads the bundles only through the launcher", () => {
    const action = read(".github/actions/run-agent/action.yml");
    expect(action.match(/inputs\.extra-(?:secret-)?env/g)).toHaveLength(2);
    expect(action.match(/_EXTRA_(?:SECRET_)?ENV/g)).toHaveLength(2);
  });
});

describe("prompts", () => {
  it.each([...list("docker/scripts/prompts/"), ...list("docker/reviewer/prompts/")])("%s covers credentials and failed installs", (file) => {
    const text = read(file);
    expect(text).toContain("**Injected environment variables**");
    expect(text).toMatch(/Never print a secret's value/);
    expect(text).toMatch(/Never write or edit `resolved`, `integrity`/);
    expect(text).toMatch(/If a package install or a registry login fails, [^\n]*escalate/);
  });
});
