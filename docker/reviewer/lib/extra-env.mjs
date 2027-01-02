// Parser and name policy for caller-supplied environment bundles, shared by the
// run-agent launcher and both agent images (docs/design/custom-agent-context.md,
// Decision 1).
//
// docker/reviewer/ is a separate build context, so this file and extra-env.sh
// are duplicated there byte for byte; .github/scripts/test/extra-env.test.ts
// enforces the match.
//
// A bundle is LF- or CRLF-separated NAME=value records and is only ever treated
// as data. Errors name a variable or a record number, never record content: a
// malformed record may be the continuation line of a multiline secret.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { RedactionError, SECRET_NAMES_MANIFEST, describeError, parseSecretNames } from "./secret-redaction.mjs";

/** Carry JSON arrays of names, never values, into the container. */
export const PUBLIC_NAMES_MANIFEST = "AGENT_PUBLIC_ENV_NAMES";
export const OMITTED_NAMES_MANIFEST = "AGENT_OMITTED_ENV_NAMES";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Framework, runner, model provider and CLI, Git, loader, shell, and Docker
// client settings. DOCKER_* matters because the launcher passes values to the
// container through the Docker client's own environment.
export const RESERVED_PREFIXES = [
  "_", "ACTIONS_", "AGENT_", "ANTHROPIC_", "BASH_", "CLAUDE_", "CODEX_", "DOCKER_", "DYLD_", "GH_", "GITHUB_", "GIT_",
  "GROK_", "LD_", "OPENAI_", "RUNNER_", "SSH_", "XAI_",
];

const words = (text) => text.trim().split(/\s+/);

export const RESERVED_NAMES = new Set([
  // Controls that change how the shell, Node.js, or Python executes, and
  // variables that Bash itself assigns.
  ...words(`
    BASHOPTS BASHPID CDPATH DIRSTACK ENV EUID EXECIGNORE FUNCNAME GLOBIGNORE GROUPS HOME IFS LINENO LOGNAME NODE_OPTIONS
    NODE_PATH OLDPWD OPTARG OPTERR OPTIND PATH PIPESTATUS POSIXLY_CORRECT PPID PS4 PWD PYTHONHOME PYTHONPATH RANDOM
    REPLY SECONDS SHELL SHELLOPTS SHLVL SRANDOM UID USER`),
  // Every other variable the run-agent action and the entrypoints use, including
  // internal ones: a caller's value would be overwritten, or change behavior.
  // extra-env.test.ts checks this list against the sources.
  ...words(`
    ADMIN_ASSIGNEES ALLOWLIST_RESOLVER_TOKEN BASE_COMMITS BASE_REF BASE_SHA BRANCH_COMMITS BRANCH_NAME CFILE CHECKS_JSON
    CODE_REVIEWERS COMMITS_SINCE_BASE CONFLICTED_FILES CONTEXT_FILE CURSOR ESCALATION_ASSIGNEE EXISTING_DRAFT_PR_URL
    EXISTING_LABELS EXISTING_PR_IS_DRAFT EXISTING_PR_JSON EXISTING_PR_NUMBER EXISTING_PR_URL FAILED FAILURE_DETAILS
    FALLBACK_BODY FIX_BRANCH FIX_CHECKS_ALLOW FIX_CHECKS_SNAPSHOT FIX_CHECKS_WAIT_SECONDS FIX_PR_NUMBER FIX_PR_URL
    GROOM_DESIGN_ANCHOR_MODEL GROOM_IMPL_ANCHOR_MODEL GUARD HAS_NEXT HEAD_AFTER_CLAUDE HEAD_BEFORE_CLAUDE HEAD_REF
    HEAD_SHA INLINE_COMMENTS_JSON ISSUE_BODY ISSUE_COMMENTS ISSUE_COMMENTS_JSON ISSUE_DATA ISSUE_JSON ISSUE_LABELS
    ISSUE_NUM ISSUE_TITLE LINKED_ISSUE_BODY LINKED_ISSUE_CONTEXT LINKED_ISSUE_TITLE LOGS MERGE_BASE MERGE_EXIT
    ORIGINAL_PRE_PUSH OUTGOING_GUARD OUTGOING_GUARD_PID OWNER PAGE_JSON PAGE_NODES PRE_COMMIT_CHECK_CMD
    PRE_COMMIT_SCRIPTS_DIR PR_AUTHOR PR_BODY PR_IS_DRAFT PR_JSON PR_LABELS_JSON PR_NUMBER PR_STATE PR_TITLE PR_URL
    REMOTE_AT_START REPO_NAME RESOLVED_LIST RESOLVE_COUNT RESOLVE_THREADS_FILE REVIEWER_BOT_LOGIN REVIEWER_LOGIN
    REVIEWS_JSON REVIEW_HEAD_SHA REVIEW_MATCHES REVIEW_THREADS_JSON SCRIPTS_DIR STAGED_CHECK STAGED_EXIT SUB_ISSUE_COUNT
    SUMMARY_BODY UNJUSTIFIED_FILES UNMERGED_PATHS UNRESOLVABLE_FILES UNSTAGED_CHECK UNSTAGED_EXIT WORK_DIR ZDFILE
    ZERODIFF_BODY ZERO_DIFF_FILES`),
]);

// The entrypoints use lowercase names for shell locals. Bash keeps the export
// attribute when a local shadows an exported variable, so the model would see
// the local's value instead of the caller's.
const LOWERCASE_ALLOWED = /^(?:(?:all|ftp|http|https|no)_proxy|npm_config_\w+)$/;

/** Why a syntactically valid name is reserved, or undefined when it is not. */
export function reservedRule(name) {
  const prefix = RESERVED_PREFIXES.find((p) => name.startsWith(p));
  if (prefix) return `names starting with ${prefix} are reserved`;
  if (RESERVED_NAMES.has(name)) return "the name is reserved";
  if (!/[A-Z]/.test(name) && !LOWERCASE_ALLOWED.test(name)) return "lowercase names are reserved";
  return undefined;
}

/** Reject reserved names and names declared more than once. */
function checkNames(names) {
  const seen = new Set();
  for (const name of names) {
    const rule = reservedRule(name);
    if (rule) throw new RedactionError(`extra environment variable ${name} is not allowed: ${rule}`);
    if (seen.has(name)) throw new RedactionError(`extra environment variable ${name} is declared more than once`);
    seen.add(name);
  }
}

/** [name, value] pairs of one bundle, with values kept literally. */
function parseBundle(label, text) {
  if (text.includes("\0")) throw new RedactionError(`${label} contains a NUL byte`);
  const records = [];
  for (const [index, record] of text.split(/\r?\n/).entries()) {
    if (record.trim() === "") continue;
    const at = `${label} record on line ${index + 1}`;
    const equals = record.indexOf("=");
    if (equals < 0) throw new RedactionError(`${at} has no "="; multiline values are not supported`);
    const name = record.slice(0, equals);
    if (!NAME.test(name)) throw new RedactionError(`${at} does not start with a valid variable name`);
    records.push([name, record.slice(equals + 1)]);
  }
  return records;
}

/**
 * Parse and validate both bundles completely before returning anything. An
 * empty value means that the variable must be unset in the container.
 */
export function parseExtraEnv(publicBundle, secretBundle) {
  const publicRecords = parseBundle("extra-env", publicBundle ?? "");
  const secretRecords = parseBundle("AGENT_EXTRA_ENV", secretBundle ?? "");
  const records = [...publicRecords, ...secretRecords];
  checkNames(records.map(([name]) => name));
  const present = (list) => list.filter(([, value]) => value !== "").map(([name]) => name);
  return {
    values: Object.fromEntries(records.filter(([, value]) => value !== "")),
    publicNames: present(publicRecords),
    secretNames: present(secretRecords),
    omittedNames: records.filter(([, value]) => value === "").map(([name]) => name),
  };
}

/** Read and revalidate the manifests inside the container. */
export function readManifests(env) {
  const [secretNames, publicNames, omittedNames] =
    [SECRET_NAMES_MANIFEST, PUBLIC_NAMES_MANIFEST, OMITTED_NAMES_MANIFEST].map((manifest) => parseSecretNames(env[manifest]));
  checkNames([...secretNames, ...publicNames, ...omittedNames]);
  const present = (names) => names.filter((name) => env[name]);
  return { secretNames: present(secretNames), publicNames: present(publicNames), omittedNames };
}

/** Prompt section describing the injected variables; empty when there are none. */
export function contextSection({ secretNames, publicNames }) {
  if (!secretNames.length && !publicNames.length) return "";
  const list = (names) => names.map((name) => `\`${name}\``).join(", ") || "none";
  return `

---

## Injected environment variables

Generated by the framework. The repository's workflow configuration added these variables to your environment:

- Secret: ${list(secretNames)}
- Public: ${list(publicNames)}

Refer to them by name where a tool needs them. Never print a secret's value or write it to a file, commit, comment, or URL.
`;
}

function main([command]) {
  const manifests = readManifests(process.env);
  if (command === "omitted") process.stdout.write(manifests.omittedNames.map((name) => `${name}\n`).join(""));
  else if (command === "context") process.stdout.write(contextSection(manifests));
  else throw new RedactionError("usage: extra-env.mjs omitted|context");
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`ERROR: extra environment rejected: ${describeError(error)}`);
    process.exitCode = 1;
  }
}
