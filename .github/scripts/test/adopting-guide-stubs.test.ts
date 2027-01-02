import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Static contract test: every caller stub published in docs/adopting.md must
 * satisfy the `workflow_call` contract of the reusable workflow it calls.
 *
 * Why this exists: PR #578 added two required inputs (`review-author`,
 * `pr-author`) to agent-respond-review-reusable.yml, and the guide's stub was
 * not updated. Any adopter who copied that stub and pinned `@v0` would have
 * failed at workflow validation the moment the moving tag advanced. The same
 * failure class hit an external adopter with `secrets: inherit` (#581). This
 * test fails CI when a reusable's required inputs or declared secrets drift
 * away from the stub the guide tells adopters to copy.
 *
 * The parser is deliberately indentation-based (no YAML dependency), matching
 * the style of the other static workflow tests in this directory. It relies on
 * the formatting conventions the reusables and the guide already follow:
 * two-space indentation, one key per line.
 */

const repoRoot = new URL("../../../", import.meta.url);
const workflowsDir = new URL(".github/workflows/", repoRoot);
const guide = readFileSync(new URL("docs/adopting.md", repoRoot), "utf8");

function indentOf(line: string): number {
  return (line.match(/^( *)/) ?? ["", ""])[1].length;
}

/**
 * Collects the child keys of a mapping that starts on `startLine` (the line
 * holding `key:`), i.e. every line whose indentation is exactly
 * `childIndent` and that looks like `name:` or `name: value`, until a
 * non-blank, non-comment line with indentation < childIndent is reached.
 * For each child key, also captures the raw lines of its nested block so the
 * caller can inspect attributes such as `required: true`.
 */
function childBlocks(
  lines: string[],
  startLine: number,
  childIndent: number,
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  let current: string | null = null;
  for (let i = startLine + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    const ind = indentOf(line);
    if (ind < childIndent) break;
    if (ind === childIndent) {
      const m = line.match(/^ *([A-Za-z0-9_.-]+):/);
      if (!m) break;
      current = m[1];
      result.set(current, []);
      continue;
    }
    if (current !== null) result.get(current)!.push(line);
  }
  return result;
}

/** Finds the first line index matching `re` at exactly `indent` spaces. */
function findLine(
  lines: string[],
  re: RegExp,
  indent: number,
  from = 0,
): number {
  for (let i = from; i < lines.length; i++) {
    if (indentOf(lines[i]) === indent && re.test(lines[i].trim())) return i;
  }
  return -1;
}

interface ReusableContract {
  requiredInputs: string[];
  allInputs: string[];
  secrets: string[];
}

function parseReusable(content: string): ReusableContract {
  const lines = content.split("\n");
  const onIdx = findLine(lines, /^on:$/, 0);
  expect(onIdx, "reusable has a top-level on:").toBeGreaterThanOrEqual(0);
  const callIdx = findLine(lines, /^workflow_call:$/, 2, onIdx);
  expect(callIdx, "reusable has on.workflow_call").toBeGreaterThanOrEqual(0);
  const sections = childBlocks(lines, callIdx, 4);

  const inputs = new Map<string, string[]>();
  const secrets = new Map<string, string[]>();
  const inputsIdx = findLine(lines, /^inputs:$/, 4, callIdx);
  if (inputsIdx >= 0 && sections.has("inputs")) {
    for (const [k, v] of childBlocks(lines, inputsIdx, 6)) inputs.set(k, v);
  }
  const secretsIdx = findLine(lines, /^secrets:$/, 4, callIdx);
  if (secretsIdx >= 0 && sections.has("secrets")) {
    for (const [k, v] of childBlocks(lines, secretsIdx, 6)) secrets.set(k, v);
  }

  const isRequired = (block: string[]) =>
    block.some((l) => /^\s*required:\s*true\s*$/.test(l));

  return {
    requiredInputs: [...inputs].filter(([, b]) => isRequired(b)).map(([k]) => k),
    allInputs: [...inputs.keys()],
    secrets: [...secrets.keys()],
  };
}

/** Static prefixes of every concurrency group a reusable declares, at any level. */
function reusableGroups(content: string): string[] {
  return [...content.matchAll(/^\s*group:\s*(.+)$/gm)].map((m) => groupPrefix(m[1]));
}

interface ActionContract {
  requiredInputs: string[];
  allInputs: string[];
}

/** Parses a composite action's top-level `inputs:`. */
function parseAction(content: string): ActionContract {
  const lines = content.split("\n");
  const inputsIdx = findLine(lines, /^inputs:$/, 0);
  const inputs = inputsIdx >= 0 ? childBlocks(lines, inputsIdx, 2) : new Map<string, string[]>();
  const isRequired = (block: string[]) => block.some((l) => /^\s*required:\s*true\s*$/.test(l));
  return {
    requiredInputs: [...inputs].filter(([, b]) => isRequired(b)).map(([k]) => k),
    allInputs: [...inputs.keys()],
  };
}

interface ActionStub {
  action: string;
  withKeys: string[];
}

/** Extracts every step in the guide's ```yaml blocks that `uses:` one of this repository's composite actions. */
function parseGuideActionStubs(): ActionStub[] {
  const stubs: ActionStub[] = [];
  const blocks = [...guide.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]);
  const usesRe =
    /^( *)(- )?uses:\s+mfrancza\/agentic-development-workflow\/\.github\/actions\/([A-Za-z0-9_-]+)@/;

  for (const block of blocks) {
    const lines = block.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(usesRe);
      if (!m) continue;
      // Keys of this step sit at the indentation of `uses`, after any `- `.
      const keyIndent = m[1].length + (m[2] ? 2 : 0);
      let withKeys: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].trim() === "") continue;
        if (indentOf(lines[j]) < keyIndent) break;
        if (indentOf(lines[j]) === keyIndent && lines[j].trim() === "with:") {
          withKeys = [...childBlocks(lines, j, keyIndent + 2).keys()];
          break;
        }
      }
      stubs.push({ action: m[3], withKeys });
    }
  }
  return stubs;
}

interface Stub {
  reusable: string;
  job: string;
  withKeys: string[];
  secretKeys: string[];
  /** Static prefixes of the concurrency groups the stub holds around this call. */
  callerGroups: string[];
}

/** The fixed part of a concurrency group, before its first `${{`. */
function groupPrefix(group: string): string {
  return group.split("${{")[0].trim();
}

/**
 * Static prefixes of `concurrency: { group: ... }` blocks at exactly `indent`
 * within lines[start, end).
 */
function concurrencyGroups(lines: string[], start: number, end: number, indent: number): string[] {
  const groups: string[] = [];
  for (let i = start; i < end; i++) {
    if (indentOf(lines[i]) !== indent || lines[i].trim() !== "concurrency:") continue;
    for (let j = i + 1; j < end && (lines[j].trim() === "" || indentOf(lines[j]) > indent); j++) {
      const m = lines[j].match(/^\s*group:\s*(.+)$/);
      if (m && indentOf(lines[j]) === indent + 2) groups.push(groupPrefix(m[1]));
    }
  }
  return groups;
}

/** Extracts every job in the guide's ```yaml blocks that `uses:` a published reusable. */
function parseGuideStubs(): Stub[] {
  const stubs: Stub[] = [];
  const blocks = [...guide.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]);
  const usesRe =
    /^( *)uses:\s+mfrancza\/agentic-development-workflow\/\.github\/workflows\/([A-Za-z0-9_-]+-reusable\.yml)@/;

  for (const block of blocks) {
    const lines = block.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(usesRe);
      if (!m) continue;
      const indent = m[1].length;
      // Walk back to the job key (the nearest line at indent-2 ending in ':').
      let job = "?";
      let jobLine = -1;
      for (let j = i - 1; j >= 0; j--) {
        if (indentOf(lines[j]) === indent - 2 && /^[A-Za-z0-9_-]+:$/.test(lines[j].trim())) {
          job = lines[j].trim().slice(0, -1);
          jobLine = j;
          break;
        }
      }
      // A `uses:` line with no enclosing job key is an illustrative fragment
      // (e.g. the helpers-ref gotcha shows `uses:` + `with:` on their own),
      // not a stub adopters copy wholesale. Skip it.
      if (job === "?") continue;
      // Sibling keys of `uses:` within this job block.
      const siblings = childBlocks(lines, i - 1, indent);
      const withIdx = findLine(lines, /^with:$/, indent, i);
      const secretsIdx = findLine(lines, /^secrets:$/, indent, i);
      const withKeys =
        withIdx >= 0 && siblings.has("with")
          ? [...childBlocks(lines, withIdx, indent + 2).keys()]
          : [];
      const secretKeys =
        secretsIdx >= 0 && siblings.has("secrets")
          ? [...childBlocks(lines, secretsIdx, indent + 2).keys()]
          : [];
      // Locks the stub holds around this call: workflow-level, plus the job's own.
      let jobEnd = jobLine + 1;
      while (
        jobEnd < lines.length &&
        (lines[jobEnd].trim() === "" || indentOf(lines[jobEnd]) > indent - 2)
      ) jobEnd++;
      const callerGroups = [
        ...concurrencyGroups(lines, 0, lines.length, 0),
        ...concurrencyGroups(lines, jobLine + 1, jobEnd, indent),
      ];
      stubs.push({ reusable: m[2], job, withKeys, secretKeys, callerGroups });
    }
  }
  return stubs;
}

const reusableFiles = readdirSync(workflowsDir).filter((f) =>
  f.endsWith("-reusable.yml"),
);
const stubs = parseGuideStubs();

describe("docs/adopting.md caller stubs match their reusable workflow contracts", () => {
  it("finds at least one stub per externally published agent reusable", () => {
    const covered = new Set(stubs.map((s) => s.reusable));
    for (const f of reusableFiles) {
      // terraform-ci-reusable.yml is consumer-only (documented gotcha) and
      // test-*-reusable.yml are this repo's own regression harnesses.
      // The review worker is an internal nested reusable, invoked only by the
      // lock-holding public agent-review reusable; it has no adopter stub.
      if (f === "terraform-ci-reusable.yml" || f === "agent-review-worker-reusable.yml" || f.startsWith("test-")) continue;
      expect(covered, `guide has a stub for ${f}`).toContain(f);
    }
  });

  for (const stub of stubs) {
    const contract = parseReusable(
      readFileSync(new URL(stub.reusable, workflowsDir), "utf8"),
    );

    describe(`${stub.reusable} (job: ${stub.job})`, () => {
      it("passes every required input", () => {
        const missing = contract.requiredInputs.filter(
          (k) => !stub.withKeys.includes(k),
        );
        expect(missing, "required inputs missing from the guide stub").toEqual([]);
      });

      it("passes only inputs the reusable declares", () => {
        const unknown = stub.withKeys.filter((k) => !contract.allInputs.includes(k));
        expect(unknown, "stub passes inputs the reusable does not declare").toEqual([]);
      });

      it("names every secret the reusable declares", () => {
        // AGENT_EXTRA_ENV is opt-in per stub and documented separately.
        expect(stub.secretKeys).not.toContain("AGENT_EXTRA_ENV");
        const missing = contract.secrets.filter((k) => k !== "AGENT_EXTRA_ENV" && !stub.secretKeys.includes(k));
        expect(missing, "declared secrets missing from the guide stub").toEqual([]);
      });

      // A caller that holds the same concurrency group the reusable takes
      // itself makes the reusable's job wait on a lock its own caller holds.
      it("does not hold a concurrency group the reusable takes itself", () => {
        const inner = reusableGroups(
          readFileSync(new URL(stub.reusable, workflowsDir), "utf8"),
        );
        const conflicts = stub.callerGroups.filter((g) => g !== "" && inner.includes(g));
        expect(conflicts, "stub holds a lock the reusable also takes; remove the stub's concurrency block").toEqual([]);
      });
    });
  }
});

describe("auto-trigger adopter routing contract", () => {
  it("subscribes to both PR events and forwards their routing fields", () => {
    const section = guide.split("### `agent-auto-trigger` reusable workflow")[1].split("\n---")[0];
    const stub = section.match(/```yaml\n([\s\S]*?)```/)?.[1];
    expect(stub).toBeDefined();
    expect(stub).toMatch(/pull_request:\s*\n\s*types: \[opened, ready_for_review\]/);
    for (const field of ["pr-is-draft", "pr-body", "pr-head-repository", "pr-author-login", "developer-bot-login"]) {
      expect(stub).toMatch(new RegExp(`^\\s+${field}:`, "m"));
    }
    for (const retired of ["pr-head-ref", "pr-author-is-bot"]) {
      expect(stub).not.toMatch(new RegExp(`^\\s+${retired}:`, "m"));
    }
    expect(stub).toContain("github.event.pull_request.draft");
    expect(stub).toContain("github.event.pull_request.body");
    expect(stub).toContain("github.event.pull_request.head.repo.full_name");
    expect(stub).toContain("github.event.pull_request.user.login");
  });
});

const actionsDir = new URL(".github/actions/", repoRoot);
const actionStubs = parseGuideActionStubs();

describe("docs/adopting.md composite-action calls match the action contracts", () => {
  for (const stub of actionStubs) {
    const contract = parseAction(
      readFileSync(new URL(`${stub.action}/action.yml`, actionsDir), "utf8"),
    );

    describe(`${stub.action}`, () => {
      it("passes every required input", () => {
        const missing = contract.requiredInputs.filter((k) => !stub.withKeys.includes(k));
        expect(missing, "required inputs missing from the guide step").toEqual([]);
      });

      it("passes only inputs the action declares", () => {
        const unknown = stub.withKeys.filter((k) => !contract.allInputs.includes(k));
        expect(unknown, "guide step passes inputs the action does not declare").toEqual([]);
      });
    });
  }
});
