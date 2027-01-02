// Secret tracking and redaction primitives shared by both agent images and the
// run-agent action's runner-side launcher (.github/actions/run-agent/).
//
// docker/reviewer/ is a separate build context, so this file and
// secret-redaction.sh are duplicated there byte for byte;
// .github/scripts/test/secret-redaction.test.ts enforces the match.
//
// Matching is exact (the raw value and its JSON-escaped forms, longest first).
// It guards against accidental leaks, not against a model that deliberately
// encodes a credential. Secret values are only ever read from the environment
// or stdin: never pass one in argv or include one in an error message.

import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Framework credentials that may be delivered to a container. */
export const FRAMEWORK_SECRET_NAMES = [
  "GH_TOKEN",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "XAI_API_KEY",
  "ALLOWLIST_RESOLVER_TOKEN",
];

/** Carries the JSON array of injected secret names into the container. */
export const SECRET_NAMES_MANIFEST = "AGENT_SECRET_ENV_NAMES";

// A secret cut off by the end of the stream (e.g. SIGKILL mid-write) matches
// no full pattern; redact the remnant once it is long enough to be meaningful.
const MIN_TRUNCATED_BYTES = 8;

/** An error whose message is fixed text and therefore safe to print. */
export class RedactionError extends Error {}

/** Describe an error without its message, which may embed paths or content. */
export function describeError(error) {
  if (error instanceof RedactionError) return error.message;
  return typeof error?.code === "string" ? error.code : "unexpected error";
}

export function parseSecretNames(manifest) {
  if (!manifest) return [];
  let names;
  try {
    names = JSON.parse(manifest);
  } catch {
    throw new RedactionError("injected secret name manifest is not valid JSON");
  }
  if (!Array.isArray(names) || !names.every((n) => typeof n === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(n))) {
    throw new RedactionError("injected secret name manifest must be a JSON array of variable names");
  }
  return names;
}

/** Nonempty [name, value] pairs for the given names. */
export function collectSecrets(env, names) {
  const secrets = [];
  for (const name of new Set(names)) {
    const value = env[name];
    if (!value) continue;
    // Node replaces undecodable environment bytes, so the real value could
    // never be matched. Refuse instead of silently not redacting it.
    if (value.includes("\uFFFD")) throw new RedactionError(`${name} is not valid UTF-8 and cannot be redacted`);
    secrets.push([name, value]);
  }
  return secrets;
}

const jsonEscape = (s) => JSON.stringify(s).slice(1, -1);
const unicodeEscape = (pattern, upper) => (s) =>
  s.replace(pattern, (c) => {
    const hex = c.charCodeAt(0).toString(16).padStart(4, "0");
    return `\\u${upper ? hex.toUpperCase() : hex}`;
  });
const slashEscape = (s) => s.replaceAll("/", "\\/");

// The encodings in use across the CLIs and gh: plain, with "/" escaped, with
// <, > and & escaped (Go), and ASCII-only, in either hex case.
const JSON_ENCODERS = [(s) => s, slashEscape].flatMap((slash) => [
  (s) => slash(jsonEscape(s)),
  ...[/[<>&]/g, /[^\x20-\x7e]/g, /[<>&]|[^\x20-\x7e]/g].flatMap((pattern) =>
    [false, true].map((upper) => (s) => unicodeEscape(pattern, upper)(slash(jsonEscape(s))))),
]);

/** The value plus its JSON-escaped forms, `depth` levels of nesting deep. */
export function secretForms(value, depth = 3) {
  const forms = new Set([value]);
  // A pasted secret often carries a trailing newline that consumers strip.
  if (value.trim()) forms.add(value.trim());
  let level = [...forms];
  for (let i = 0; i < depth; i++) {
    level = [...new Set(level.flatMap((s) => JSON_ENCODERS.map((encode) => encode(s))))].filter((s) => !forms.has(s));
    for (const s of level) forms.add(s);
  }
  return [...forms];
}

/** Compile secrets to byte patterns, longest first. */
export function compilePatterns(secrets) {
  const patterns = new Map();
  for (const [name, value] of secrets) {
    for (const form of secretForms(value)) {
      if (!patterns.has(form)) patterns.set(form, { name, bytes: Buffer.from(form) });
    }
  }
  return [...patterns.values()].sort((a, b) => b.bytes.length - a.bytes.length);
}

/**
 * Streaming literal redactor. Output is withheld only while the tail of the
 * input could still turn out to be a secret, so chunk boundaries never matter.
 */
export class StreamRedactor {
  #byFirstByte = new Array(256);
  #carry = Buffer.alloc(0);
  #marker;

  constructor(patterns, marker = (name) => `***REDACTED-${name}***`) {
    for (const p of patterns) (this.#byFirstByte[p.bytes[0]] ??= []).push(p);
    this.#marker = marker;
  }

  push(chunk) {
    return this.#process(this.#carry.length ? Buffer.concat([this.#carry, chunk]) : chunk, false);
  }

  end() {
    return this.#process(this.#carry, true);
  }

  #process(buf, final) {
    const out = [];
    let copied = 0;
    let i = 0;
    scan: while (i < buf.length) {
      const rest = buf.length - i;
      for (const { name, bytes } of this.#byFirstByte[buf[i]] ?? []) {
        const size = Math.min(rest, bytes.length);
        if (buf.compare(bytes, 0, size, i, i + size) !== 0) continue;
        if (size < bytes.length) {
          if (!final) break scan;
          if (size < MIN_TRUNCATED_BYTES) continue;
        }
        out.push(buf.subarray(copied, i), Buffer.from(this.#marker(name)));
        i += size;
        copied = i;
        continue scan;
      }
      i++;
    }
    out.push(buf.subarray(copied, i));
    this.#carry = Buffer.from(buf.subarray(i));
    return Buffer.concat(out);
  }
}

/** Redact a file name; markers avoid characters artifact uploads reject. */
export function redactName(name, patterns) {
  const redactor = new StreamRedactor(patterns, (secret) => `REDACTED-${secret}`);
  const redacted = Buffer.concat([redactor.push(Buffer.from(name)), redactor.end()]).toString();
  return redacted.replace(/[\x00-\x1f"*:<>?|\\]/g, "_");
}

/** Write a redacted copy of a regular file. The destination must not exist. */
export function redactFile(source, destination, patterns) {
  // O_NOFOLLOW/O_NONBLOCK: the source tree is writable by the model, which
  // could plant a symlink to another file or a FIFO that never returns.
  const input = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(input).isFile()) throw new RedactionError("log source is not a regular file");
    const output = openSync(destination, "wx", 0o644);
    try {
      const redactor = new StreamRedactor(patterns);
      const chunk = Buffer.alloc(1024 * 1024);
      for (let n; (n = readSync(input, chunk, 0, chunk.length, null)) > 0;) {
        writeFileSync(output, redactor.push(chunk.subarray(0, n)));
      }
      writeFileSync(output, redactor.end());
    } finally {
      closeSync(output);
    }
  } finally {
    closeSync(input);
  }
}

/** Relative path segments of every regular file below root; links are ignored. */
export function* walkFiles(root, segments = []) {
  let entries;
  try {
    // readdir follows a symlink given as its argument, so check the root too.
    if (!lstatSync(join(root, ...segments)).isDirectory()) return;
    entries = readdirSync(join(root, ...segments), { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) yield* walkFiles(root, [...segments, entry.name]);
    else if (entry.isFile()) yield [...segments, entry.name];
  }
}

/** Copy redacted JSON/JSONL transcripts from one tree into another. */
export function copyTranscripts(source, destination, patterns) {
  for (const segments of walkFiles(source)) {
    const file = segments.at(-1);
    if (!/\.jsonl?$/.test(file)) continue;
    const target = segments.map((s) => redactName(s, patterns));
    const directory = join(destination, ...target.slice(0, -1));
    // World-writable so the runner, which may have another uid, can delete it.
    mkdirSync(directory, { recursive: true, mode: 0o777 });
    let path = join(directory, target.at(-1));
    for (let n = 1; existsSync(path); n++) path = join(directory, `${n}-${target.at(-1)}`);
    try {
      redactFile(join(source, ...segments), path, patterns);
    } catch (error) {
      // A CLI process that outlived the session may still rotate its files.
      if (error.code !== "ENOENT") throw error;
    }
  }
}

/**
 * Transcript locations of every supported CLI. Only these trees are harvested:
 * their parents hold credentials and configuration (e.g. ~/.codex/auth.json).
 */
export function transcriptRoots(env, home) {
  const claude = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const codex = env.CODEX_HOME || join(home, ".codex");
  const grok = env.GROK_HOME || join(home, ".grok");
  return [
    [join(claude, "projects"), ["claude"]],
    [join(codex, "sessions"), ["codex"]],
    [join(grok, "sessions"), ["grok", "sessions"]],
    [join(grok, "logs"), ["grok", "logs"]],
  ];
}

/** Redact the log directory in place, then harvest transcripts into session/. */
export function finalizeContainerLogs(logsDir, patterns, env = process.env, home = homedir()) {
  try {
    for (const segments of [...walkFiles(logsDir)]) {
      const path = join(logsDir, ...segments);
      const temporary = `${path}.redacting`;
      rmSync(temporary, { force: true });
      redactFile(path, temporary, patterns);
      renameSync(temporary, path);
    }
    const session = join(logsDir, "session");
    mkdirSync(session, { recursive: true, mode: 0o777 });
    for (const [root, target] of transcriptRoots(env, home)) {
      copyTranscripts(root, join(session, ...target), patterns);
    }
  } catch (error) {
    // Never leave unredacted output behind for a caller to pick up.
    for (const entry of readdirSync(logsDir)) rmSync(join(logsDir, entry), { recursive: true, force: true });
    throw error;
  }
}

/** Read stdin as `<snapshot JSON> NUL <text>`, calling onText per text chunk. */
export async function readSnapshot(onText) {
  const header = [];
  let patterns;
  for await (const chunk of process.stdin) {
    if (patterns) {
      onText(chunk, patterns);
      continue;
    }
    const nul = chunk.indexOf(0);
    header.push(nul < 0 ? chunk : chunk.subarray(0, nul));
    if (nul < 0) continue;
    try {
      patterns = compilePatterns(JSON.parse(Buffer.concat(header).toString()));
    } catch {
      throw new RedactionError("secret snapshot is missing or invalid");
    }
    onText(chunk.subarray(nul + 1), patterns);
  }
  if (!patterns) throw new RedactionError("secret snapshot is missing or invalid");
  return patterns;
}

async function main([command, logsDir]) {
  switch (command) {
    case "snapshot": {
      const names = [...FRAMEWORK_SECRET_NAMES, ...parseSecretNames(process.env[SECRET_NAMES_MANIFEST])];
      process.stdout.write(JSON.stringify(collectSecrets(process.env, names)));
      return;
    }
    case "filter": {
      let redactor;
      await readSnapshot((text, patterns) => {
        redactor ??= new StreamRedactor(patterns);
        process.stdout.write(redactor.push(text));
      });
      process.stdout.write(redactor.end());
      return;
    }
    case "finalize":
      process.umask(0); // honour the directory modes requested below
      finalizeContainerLogs(logsDir, await readSnapshot(() => {}));
      return;
    default:
      throw new RedactionError("usage: secret-redaction.mjs snapshot|filter|finalize <logs-dir>");
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`ERROR: secret redaction failed: ${describeError(error)}`);
    process.exitCode = 1;
  });
}
