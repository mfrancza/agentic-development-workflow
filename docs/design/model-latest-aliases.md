# Design: Current model inventory and repository-owned latest aliases

**Issue:** [#955](https://github.com/mfrancza/agentic-development-workflow/issues/955)

## Requirements as understood

Issue #955 requests a verified refresh of the text/coding model inventory and a
uniform `<model>-latest` floating alias for every provisioned family across
Anthropic, OpenAI and xAI. Aliases must work through generic and per-agent
labels, all three defaults, reviewer sets, reviewer pairing, and local
`AGENT_MODEL` configuration. Logs, author markers and reviewer headers must
identify the concrete model actually requested from the CLI.

The [grooming comment](https://github.com/mfrancza/agentic-development-workflow/issues/955#issuecomment-7831108449)
adds no policy answers; its constraints are incorporated here: verify live
inventories and CLI support, synchronize both CLI pins and routing functions,
keep the class-table documentation mirror current, and demonstrate one real
alias workflow per provider.

The issue's model table is a candidate list, not a verified current catalog.
The inventory task must check Anthropic and OpenAI `GET /v1/models`, including
all pages, and `grok models` using the pinned Grok Build CLI. Retirement
requires the provider's deprecation/shutdown evidence; absence from one
account's response or an access error alone does not prove retirement.
For example, OpenAI distinguishes deprecated-but-usable models from shutdown
models in its [deprecations documentation](https://developers.openai.com/api/docs/deprecations),
and its [list endpoint](https://developers.openai.com/api/reference/resources/models/methods/list)
reports models available to the requesting organization. No particular addition,
removal, Fable target, or CLI upgrade is certified by this design.

Current sources inspected are `terraform/modules/labels/main.tf`, both
entrypoints, both Dockerfiles, `resolve-model.ts` and its library,
`resolve-reviewer-set.ts`, `model-pair.ts`, `model-classes.json`, the grooming
criteria, and `docs/model-guidance.md`. Current pins are Claude Code 2.1.321,
Codex 0.167.0 and Grok Build CLI 1.0.13. Recheck these when implementation starts.

This is a requested naming/configuration enhancement. No workflow trigger,
gate, bootstrap expression, build-context contract or concurrency rule is
being replaced as defective. There is no runtime-failure claim against those
working paths. Preserve them under the live-run-history rule in `AGENTS.md`;
any later proposal to replace one needs its own runtime evidence.

## Decisions

### 1. Verify the inventory before publishing targets

Follow every step of [Adding a Model](../model-guidance.md#adding-a-model).
Record a dated evidence table with provider, fixed ID, family, inventory source
and redacted result, CLI/version, support result, and any retirement URL and
effective shutdown date. Include the Fable 5.2 candidate explicitly. Exclude
image, audio, embedding and other models that cannot perform this repository's
text/coding sessions. Investigate every newly listed text/coding model rather
than restricting the refresh to the examples in Issue #955.

Check Claude Code release notes and a bounded invocation for Fable and other
additions. Reject Codex support evidence containing the fallback-metadata
warning described in the checklist. Check xAI membership using the pinned
binary, then exercise execution. If a newer CLI is required, document the old
failure and relevant intervening release notes and bump both Dockerfiles in
the same PR. Do not change prompts or CLI flags to hide unsupported models.
An unavailable credential or ambiguous lifecycle result leaves the affected
inventory decision pending and escalated; it does not justify guessing.

If a retired ID is an active default or pairing reference, replace it with a
verified supported fixed ID of the same family in the inventory PR so the
intermediate state remains runnable; record any unavoidable family change for
maintainer review.

Retain all verified, supported fixed IDs beside the aliases for reproducible
runs, including older active versions. Remove confirmed retired IDs from active
labels, routing enumerations, class data, criteria and current guidance in one
inventory PR. Repair stale examples in `AGENTS.md`, the Terraform label header
and criteria. Historical design documents, incident evidence and changelogs
remain historical; they are not an active model inventory. Prefix-based
Anthropic routing remains an extensibility contract, not a promise that every
possible `claude-*` string is currently supported.

**Alternatives:** Documentation-only discovery fails the issue's #877
requirement. Removing every older version would sacrifice reproducibility
without retirement evidence. Deferring all removals would leave the requested
refresh incomplete.

### 2. One authored map with explicit family names and compatibility synonyms

Add `.github/scripts/data/model-aliases.json` with this shape:

```json
{
  "aliases": {
    "claude-sonnet-latest": "claude-sonnet-5-5"
  },
  "synonyms": {
    "sonnet": "claude-sonnet-latest"
  }
}
```

This is a schema illustration, not the complete initial catalog. Canonical
aliases point directly to fixed IDs. Synonyms point only to canonical aliases;
reject chains, cycles, empty strings and malformed entries. Use the following
family keys, conditional on the verified inventory retaining those families:

| Provider | Canonical aliases |
|---|---|
| Anthropic | `claude-haiku-latest`, `claude-sonnet-latest`, `claude-opus-latest`, `claude-fable-latest` |
| OpenAI | `gpt-luna-latest`, `gpt-terra-latest`, `gpt-sol-latest`, `gpt-astra-latest` |
| xAI | `grok-latest`, `grok-build-latest`, `grok-non-reasoning-latest`, `grok-reasoning-latest`, `grok-multi-agent-latest` |

Versionless names retain the provider namespace. The three extra xAI aliases
preserve distinct execution variants represented by the existing 4.20 IDs;
collapsing those variants into `grok-latest` would erase selectable families
and conflate capability classes. Plain versioned general Grok IDs belong to
`grok-latest`; Build and the explicitly named variants belong to their own
families. Record family membership for every retained ID in the inventory
evidence table. If discovery reveals another distinct supported family, add
its versionless alias and document the choice before merging the catalog.

“Latest” means the newest fixed release in that family verified with the
pinned CLI and committed into the map, not whatever an online API returns at
execution time. Use release evidence, not lexicographic sorting. Moving a
family between already provisioned IDs is one authored target-line change;
regenerate image artifacts afterward. Adding a new fixed ID still follows
the complete multi-file Adding a Model checklist.

Keep `sonnet`, `opus`, and `haiku` and all existing per-agent tier labels as
supported synonyms with no scheduled removal. They now resolve through the
map to exactly the corresponding canonical alias target. Document this change
from CLI-owned floating behavior in release notes. New guidance and grooming
use canonical aliases. Do not introduce unprefixed `sonnet-latest` synonyms.

**Alternatives:** Removing bare aliases breaks adopters unnecessarily. Keeping
their CLI-owned meaning violates provider parity. Live discovery at startup
makes identical revisions non-reproducible and adds network/access-dependent
selection. Vendor-neutral class renaming is unrelated and remains out of scope.

### 3. Resolve in the workflow and again at image ingress

Provide a pure TypeScript normalizer backed by the map, used by workflow
activities, and a small standalone Node adapter for the images. Both Docker
images already include Node. Avoid new shell-maintained alias case statements.

The developer build context is `docker/`; the reviewer context is
`docker/reviewer/`. Preserve both contracts. A deterministic generator in
`.github/scripts/` emits a self-contained CommonJS adapter containing the map
into `docker/scripts/lib/model-aliases.cjs` and
`docker/reviewer/lib/model-aliases.cjs`. These committed files are generated
build artifacts, never separately authored registries. The reviewer Dockerfile
copies its adapter explicitly without acquiring developer publication helpers.
Tests regenerate in memory and demand byte-for-byte equality of both artifacts
with the one authored JSON map and generator. Thus remote action downloads,
source builds and published images require no caller checkout, runtime fetch,
or repository-root Docker build context. A map edit requires regeneration,
just as other source edits require producing build output.

After choosing the existing model-input fallback, each entrypoint resolves
`AGENT_MODEL` before provider selection, key validation, logging, CLI invocation
or prompt assembly. Export the fixed result and use it for the existing marker,
header and reviewer-verification code. Normalize nonempty grooming anchors
before their provider/class lookup too; preserve the empty-anchor behavior.
The normalizer is idempotent on fixed IDs. An unrecognized `*-latest` name is
a clear error, including `claude-*` names that would otherwise route by prefix.
Other fixed strings retain the existing provider-routing rules and error paths.
Never silently fall back to another model after alias resolution fails.

Log `Requested model: <input>; resolved model: <fixed ID>` for an alias, and
retain the usual fixed-ID `Model:` line. Log the map content digest as well.
The image's bundled map owns local runs. A workflow resolves to a fixed ID
using its trusted helper revision and passes that ID to the image; image
ingress leaves it unchanged. An older image therefore either supports that
fixed ID or fails visibly, never remaps it using a different alias revision.
Document that adopters must align helper/image releases for newly added models.

**Alternatives:** Workflow-only resolution misses local and pulled-image use.
Image-only resolution is too late for pairing, matrix identities and key
forwarding. Widening build contexts or downloading a map during startup would
change working build contracts unnecessarily. Two handwritten language-specific
maps would drift; generated, checked artifacts preserve one authority.

### 4. Normalize before policy comparisons and reviewer fan-out

In `src/lib/resolve-model.ts`, normalize the chosen label/default/pairing
result on every return path. Keep the existing precedence and label-count
errors: two single-model labels remain ambiguous even if they resolve to the
same fixed ID. Extend `src/resolve-reviewer-set.ts` so every label, configured
set and single-reviewer fallback yields fixed IDs before matrix slugs, artifact
names and deduplication. An alias plus its target in a reviewer set produces
one leg, preserving first-occurrence order and the existing set waterfall.

In `model-pair.ts`, normalize the author, default, class-table candidate IDs,
and explicit-map keys and values before lookups and equality comparisons.
Normalize only model-valued configuration fields; provider preferences, policy
and fallback-chain ordering remain unchanged. Reject explicit-map keys that
collapse onto the same fixed ID with conflicting reviewer values; identical
values can coalesce. This prevents an alias from evading same-model checks.
Old PR markers containing bare aliases remain readable through synonyms;
new markers always contain fixed IDs. Historical aliases cannot retrospectively
identify which fixed model an old CLI selected, so make no such claim.

Keep fixed IDs authoritative for capability membership in
`model-classes.json`. Derive alias and synonym membership at load time from
the target's `modelToClass`, rather than copying targets into another table.
Keep forward candidate ordering and classes intact, replacing selected model
names with their family aliases where floating behavior is intended. Resolve
those candidates before comparison. The documentation mirror shows fixed
membership and the derived alias names together. Fable's class is explicit in
the inventory/class data, not inferred from the three tier-name prefixes.

The `run-agent` action already forwards keys by provider prefix (plus bare
Anthropic synonyms). Keep that contract; test canonical aliases and resolved
IDs against it, and continue forwarding only one provider key. No workflow
trigger, trust bootstrap or permission changes are required.

**Alternatives:** Normalizing only final output gives incorrect explicit-map,
same-model and reviewer deduplication results. Handwritten alias classes
become stale whenever targets move. Changing pairing policy would exceed the
issue's stated boundaries.

### 5. Adopt aliases after runtime support lands

Provision generic canonical labels and all four existing per-agent scopes
(`developer`, `groom`, `design`, `review`) for every canonical alias, retaining
legacy tier labels and verified fixed generic labels. Terraform may derive
these alias label keys from the JSON map; validate descriptions and maximum
label length. Do not widen agent scopes or alter selection precedence.

Update grooming criteria, the groom prompt's model recognition, and the
Task-Class Matrix by substituting canonical aliases for selected family IDs.
Preserve the established vendor-anchor decision, existing-label guard,
no-label-on-matching-class behavior and task/class choices from
[groomer vendor anchors](groomer-model-selection-vendor-anchor.md).
Fable and other manual-only choices remain manual-only. Criteria for retained
fixed IDs describe manual overrides; they must not cause new grooming to emit
fixed IDs. Update guidance tests to distinguish fixed inventory coverage,
canonical alias picks and compatibility synonyms instead of demanding an
extra duplicate pricing row for each alias.

Change this repo's `default_model`, `design_default_model` and
`groom_default_model` to `gpt-terra-latest`, `gpt-sol-latest` and
`claude-haiku-latest`. Replace existing reviewer and pairing model references
with aliases of the same families; do not reorder candidates or change policy.
If a current reference is retired, record its verified replacement explicitly.
Change only defaults already intentionally configured: optional empty defaults
remain empty. Apply through the usual Terraform review/apply workflow, without
out-of-band variable edits or credential changes.

Update `docs/model-guidance.md`, `AGENTS.md`, setup examples in `README.md`,
Terraform variable/module documentation and release notes together. Describe
one map, traceability, compatibility and helper/image version alignment.
The Adding a Model checklist must require alias-target maintenance, adapter
regeneration, class mirror refresh and CLI verification. Historical evidence
need not be rewritten to pretend it used the new convention.

**Alternatives:** Switching defaults before image/resolver support creates
avoidable failed runs. Dropping fixed labels prevents reproducible selection.
Changing a Grok reasoning task to plain `grok-latest` solely to reduce alias
count changes the task matrix and is rejected.

## Validation and rollout

The inventory PR refreshes all active model surfaces together. The alias core
lands next, then workflow consumers, then label/default/grooming adoption.
Until adoption, the existing fixed defaults continue working. Each PR touching
`.github/` runs `npm ci`, `npm run typecheck`, and `npm test` in `.github/scripts`
before commit, plus relevant image builds and Terraform validation for its scope.

Tests must cover malformed maps, absent targets, target routing in both
entrypoints, one alias per inventoried family, no alias targets that are
aliases, target/class consistency, generated adapter parity, and all legacy
synonyms. Exercise every alias through generic and per-agent labels, each
default, pairing inputs and both direct image entrypoints. Include unknown
aliases, same-model comparisons, explicit-map collisions, reviewer-set
alias/ID deduplication, no-label anchor matching, and preservation of existing
precedence and failure behavior. Stub CLI execution to assert the exact fixed
`--model` argument and corresponding markers/headers; a unit test passing
alone is not the live acceptance result.

The final task uses the existing sandbox from
[Issue #961](https://github.com/mfrancza/agentic-development-workflow/issues/961),
currently documented as `mfrancza/agentic-workflow-test`. Use its approved
operator procedure and existing scoped credentials. Pin callers/helpers to the
immutable candidate SHA and images to the candidate digest; do not change
credentials, protection, identity or billing configuration. Missing approved
provider access is an escalation to the sandbox maintainer, not permission to
provision access.

Create a disposable same-repository PR with a bounded trivial diff for each
provider. Apply `model:review:claude-sonnet-latest`,
`model:review:gpt-terra-latest` or `model:review:grok-latest` respectively, then
apply the existing `agent:review` trigger using an authorized sandbox identity.
Per-PR reviewer labels select one leg despite configured reviewer sets. Wait
for completion, verify the fixed-ID `Model:` log line and actual CLI request,
and inspect the submitted review header/marker at the intended head SHA.
Success must include a real review, not a skipped/zero-job green run. Disable
unrelated auto-trigger paths using the sandbox's fixture procedure if needed
and restore any temporary fixture settings afterward.

Record alias, resolved fixed ID, map digest/helper SHA, both image revisions
where tested, relevant CLI version, PR/head SHA, successful workflow URL and
header/log evidence. Link the results in a comment on Issue #955 and the
validation sub-issue. Add deterministic/direct-image coverage for both images
and every input form; the three paid runs establish real provider execution
rather than pretending to exercise every combination. Close disposable PRs
unmerged and restore fixtures. Keep validation open until all three providers
have successful evidence. The design PR closes planning Issue #955 under the
normal design lifecycle; implementation completion is tracked by the sub-issues.

Rollback selects retained fixed IDs in Terraform and labels and restores the
previous alias targets through a reviewed map edit plus regenerated artifacts.
Do not recover by delegating alias meaning back to a vendor CLI.

## Out of scope

- Pairing-policy changes, fallback-chain reordering, task/class reassignment or
  capability-class renaming.
- Automatic online model discovery or unattended alias-target promotion.
- New providers, credentials, GitHub App permissions, identities, protection,
  billing setup or sandbox infrastructure.
- CLI flag/prompt behavior changes beyond required support-version bumps and
  alias naming/recognition in grooming guidance.
- Retroactive relabeling of issues, rewriting historical markers, or making
  retired fixed IDs usable again.

## Task breakdown and dependencies

| Issue | Task | Depends on |
|---|---|---|
| [#967](https://github.com/mfrancza/agentic-development-workflow/issues/967) | Verify and refresh supported fixed-model inventory and CLI pins | None |
| [#968](https://github.com/mfrancza/agentic-development-workflow/issues/968) | Add canonical alias map, normalizer and generated adapters to both images | [#967](https://github.com/mfrancza/agentic-development-workflow/issues/967) |
| [#969](https://github.com/mfrancza/agentic-development-workflow/issues/969) | Normalize workflow selection, classes, pairing and reviewer sets | [#968](https://github.com/mfrancza/agentic-development-workflow/issues/968) |
| [#970](https://github.com/mfrancza/agentic-development-workflow/issues/970) | Provision alias labels and migrate grooming, defaults and operator guidance | [#969](https://github.com/mfrancza/agentic-development-workflow/issues/969) |
| [#971](https://github.com/mfrancza/agentic-development-workflow/issues/971) | End-to-end validation and three-provider sandbox evidence | Issue #967, Issue #968, Issue #969, Issue #970 |

The tasks intentionally sequence changes to the same catalog and consumers;
no task is advertised as independent while editing those shared surfaces.
The final validation task depends directly on every implementation task.
Dependencies are recorded as native GitHub blocked-by relationships.
