import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = new URL("../../../", import.meta.url);
const developerLib = new URL("docker/scripts/lib/", repoRoot);
const reviewerLib = new URL("docker/reviewer/lib/", repoRoot);
const shellHelper = new URL("secret-redaction.sh", developerLib).pathname;
// Plain JavaScript shipped in the images, so it has no type declarations.
const lib = await import(/* @vite-ignore */ new URL("secret-redaction.mjs", developerLib).href);

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "secret-redaction-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function redact(input: string, secrets: Array<[string, string]>, chunkSize = Infinity): string {
  const redactor = new lib.StreamRedactor(lib.compilePatterns(secrets));
  const bytes = Buffer.from(input);
  const out: Buffer[] = [];
  for (let i = 0; i < bytes.length; i += Math.min(chunkSize, bytes.length)) {
    out.push(redactor.push(bytes.subarray(i, i + chunkSize)));
  }
  out.push(redactor.end());
  return Buffer.concat(out).toString();
}

function shell(script: string, env: Record<string, string> = {}, input = "") {
  return spawnSync("bash", ["-c", `set -euo pipefail\nsource "$HELPER"\n${script}`], {
    encoding: "utf8",
    input,
    env: { PATH: process.env.PATH, HOME: tempDir(), HELPER: shellHelper, ...env },
  });
}

describe("image helper copies", () => {
  it.each(["secret-redaction.mjs", "secret-redaction.sh"])("%s is identical in both images", (name) => {
    expect(readFileSync(new URL(name, reviewerLib), "utf8")).toBe(readFileSync(new URL(name, developerLib), "utf8"));
  });
});

describe("literal matching", () => {
  it("treats regex, sed and replacement metacharacters literally", () => {
    const value = "a.b*[c]^$\\/&|%$1";
    expect(redact(`x ${value} y aXb`, [["S", value]])).toBe("x ***REDACTED-S*** y aXb");
  });

  it("prefers the longest of overlapping values regardless of order", () => {
    const secrets: Array<[string, string]> = [["SHORT", "abcdef"], ["LONG", "abcdefghij"]];
    expect(redact("abcdefghij abcdefgh.", secrets)).toBe("***REDACTED-LONG*** ***REDACTED-SHORT***gh.");
  });

  it("gives the same result for every chunk size", () => {
    const secrets: Array<[string, string]> = [["A", "aab"], ["B", "aabaac"], ["C", "é\"q"]];
    const input = "aaabaacaabaab aabaa é\"q é\\\"q end";
    for (let size = 1; size <= input.length; size++) {
      expect(redact(input, secrets, size), `chunk size ${size}`).toBe(redact(input, secrets));
    }
  });

  it("matches JSON-escaped values, including nested and alternative escapes", () => {
    const value = 'p"a\\s/<&>é';
    const once = JSON.stringify(value);
    const nested = JSON.stringify(JSON.stringify({ token: value }));
    const go = once.replace(/[<>&]/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`);
    const ascii = once.replace("é", "\\u00e9").replaceAll("/", "\\/");
    for (const text of [once, nested, go, ascii]) {
      const out = redact(text, [["S", value]]);
      expect(out).toContain("***REDACTED-S***");
      expect(out).not.toContain("a\\");
    }
  });

  it("redacts a pasted value whose trailing newline a consumer stripped", () => {
    expect(redact("key=sk-value;", [["S", "sk-value\n"]])).toBe("key=***REDACTED-S***;");
  });

  it("redacts a secret cut off by the end of the output", () => {
    expect(redact("token ghs_0123456", [["S", "ghs_0123456789"]])).toBe("token ***REDACTED-S***");
  });

  it("ignores empty values and rejects undecodable ones without printing them", () => {
    expect(lib.collectSecrets({ A: "", B: "b" }, ["A", "B", "C"])).toEqual([["B", "b"]]);
    expect(() => lib.collectSecrets({ A: "secret\uFFFD" }, ["A"])).toThrow(/^A is not valid UTF-8 and cannot be redacted$/);
  });

  it("removes secrets and upload-hostile characters from file names", () => {
    const patterns = lib.compilePatterns([["S", "hunter22"]]);
    expect(lib.redactName("a:hunter22?.jsonl", patterns)).toBe("a_REDACTED-S_.jsonl");
  });
});

describe("shell interface", () => {
  it("keeps redacting the original value after the environment changes", () => {
    const result = shell(
      'secret_redaction_init; export GH_TOKEN=changed; unset PKG; printf "tok-original pkg-secret" | redact_secrets; env',
      { GH_TOKEN: "tok-original", PKG: "pkg-secret", AGENT_SECRET_ENV_NAMES: '["PKG"]' },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("***REDACTED-GH_TOKEN*** ***REDACTED-PKG***");
    expect(result.stdout).not.toContain("tok-original");
    expect(result.stdout).not.toContain("pkg-secret");
  });

  it("works after the working directory was deleted", () => {
    const result = shell('secret_redaction_init; mkdir "$HOME/w"; cd "$HOME/w"; rmdir "$HOME/w"; printf abc | redact_secrets');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("abc");
  });

  it("fails closed without a snapshot", () => {
    const result = shell("redact_secrets", {}, "text");
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
  });

  it.each(["not json", '{"a":1}', '["BAD-NAME"]'])("rejects the manifest %s without echoing it", (manifest) => {
    const result = shell("secret_redaction_init", { AGENT_SECRET_ENV_NAMES: manifest });
    expect(result.status).not.toBe(0);
    expect(result.stderr).not.toContain(manifest);
  });

  it("empties the log directory when finalization fails", () => {
    const logs = tempDir();
    writeFileSync(join(logs, "container.log"), "tok-original\n");
    writeFileSync(join(logs, "session"), "not a directory");
    const result = shell('secret_redaction_init; secret_redaction_finalize "$LOGS"', { GH_TOKEN: "tok-original", LOGS: logs });
    expect(result.status).not.toBe(0);
    expect(spawnSync("ls", ["-A", logs], { encoding: "utf8" }).stdout).toBe("");
  });
});

describe("framework-posted comments", () => {
  it("redacts the body immediately before every comment the entrypoint posts", () => {
    const entrypoint = readFileSync(new URL("docker/scripts/entrypoint.sh", repoRoot), "utf8");
    const lines = entrypoint.split("\n").map((l) => l.trim());
    const posts = lines.flatMap((l, i) => (/^gh (pr|issue) comment /.test(l) ? [i] : []));
    expect(posts.length).toBeGreaterThan(0);
    for (const i of posts) {
      const body = lines[i].match(/--body "\$(\w+)"$/)?.[1];
      expect(body, lines[i]).toBeDefined();
      expect(lines[i - 1]).toBe(`${body}="$(printf '%s' "$${body}" | redact_secrets)"`);
    }
  });
});

describe("copyTranscripts", () => {
  it("copies only regular JSON and JSONL files and never follows links", () => {
    const root = tempDir();
    const out = tempDir();
    const outside = join(tempDir(), "outside.json");
    writeFileSync(outside, "host file");
    mkdirSync(join(root, "a"));
    writeFileSync(join(root, "a", "one.jsonl"), "sec-value\n");
    writeFileSync(join(root, "a", "index.sqlite"), "sec-value");
    symlinkSync(outside, join(root, "a", "link.json"));
    symlinkSync(join(outside, ".."), join(root, "linked-dir"));
    lib.copyTranscripts(root, out, lib.compilePatterns([["S", "sec-value"]]));
    const files = spawnSync("find", [".", "-not", "-type", "d"], { cwd: out, encoding: "utf8" }).stdout.trim();
    expect(files).toBe("./a/one.jsonl");
    expect(readFileSync(join(out, "a", "one.jsonl"), "utf8")).toBe("***REDACTED-S***\n");

    symlinkSync(root, join(out, "root-link"));
    const fromLink = tempDir();
    lib.copyTranscripts(join(out, "root-link"), fromLink, []);
    expect(spawnSync("ls", ["-A", fromLink], { encoding: "utf8" }).stdout).toBe("");
  });
});
