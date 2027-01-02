# Model Guidance

This document is the **single source of truth for tier selection** in this repository.
Humans use it when labeling issues, and the grooming agent reads it alongside
[`label-criteria.json`](../agents/grooming/label-criteria.json) and its
[`groom prompt`](../docker/scripts/prompts/groom.md).

**Reviewed October 27, 2026.** The authoritative **provisioned model inventory** is
[`automation_labels` in Terraform](../terraform/modules/labels/main.tf), not the examples here.
Vendor availability is a separate question: a provisioned label does not guarantee that a
vendor still serves that model. The developer and reviewer `resolve_provider()` functions are
the runtime routing authorities; see [Provider Notes](#provider-notes).

## Tier Summary

Grooming guidance covers **Anthropic, OpenAI, and xAI**. Select exactly one generic
model label from the criteria for the chosen provider; do not invent cross-provider aliases.
The workload categories below are repository selection guidance, not claims of equivalent
capability across vendors. This supersedes the Anthropic-only scope of
[Decision 6 of the usage-guidance design](design/agent-usage-guidance.md).

### Provider selection during grooming

1. Preserve any existing `model:*` label — both generic model labels and per-agent overrides
   (e.g. `model:review:opus`, `model:developer:haiku`). Any `model:*` label ends model selection,
   regardless of provider or label scope.
2. With no `model:*` label, honor an explicit execution-provider preference in the issue or
   repository instructions. Merely mentioning a vendor as the subject of a task is not a
   provider preference; neither is a per-agent override a preference for all other agents.
   With no explicit preference, the groomer anchors to the model the downstream workflow will
   fall through to: `GROOM_DESIGN_ANCHOR_MODEL` (`DESIGN_DEFAULT_MODEL || DEFAULT_MODEL`) for
   design-family (`plan`) tasks, and `GROOM_IMPL_ANCHOR_MODEL` (`DEFAULT_MODEL`) for every other
   task. `GROOM_DEFAULT_MODEL` is deliberately not an anchor: it only selects the model the groomer
   itself runs on. The groomer infers the anchor's vendor using
   the `resolve_provider()` routing rules in `docker/scripts/entrypoint.sh` — Anthropic accepts a
   tier alias or any `claude-*` prefix; OpenAI uses an explicit allowlist (`gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6-sol`, `gpt-6-astra`,
   `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-luna`), not a `gpt-*` prefix rule; xAI uses an
   explicit allowlist of `grok-*` model IDs (`grok-4.20-0309-non-reasoning`,
   `grok-4.20-0309-reasoning`, `grok-4.20-multi-agent-0309`, `grok-4.3`, `grok-4.5`, `grok-4.6`,
   `grok-4.7`) — and selects
   from that vendor's Task-Class Matrix column. The groomer emits **no** `model:*` label when the
   task's capability class matches the anchor model's class under the Cross-Vendor Class Table —
   the downstream workflow then falls through to the configured default, honoring `DEFAULT_MODEL`
   (or `DESIGN_DEFAULT_MODEL` for design tasks). When the class differs, the groomer emits exactly
   one same-vendor label from that task's Task-Class Matrix row. Anthropic is the safe default
   when the anchor is empty.
3. Use that provider's column in the Task-Class Matrix and the model-specific criteria below.
   For Anthropic, choose a tier alias; for OpenAI and xAI, choose a provisioned named model.
   Record the task family, anchor model, inferred vendor, selected task class, and label outcome in the
   grooming comment (see the groom prompt for the exact template). For example, a scoped fix
   explicitly requesting OpenAI selects `model:gpt-5.6-terra`; an xAI architectural plan can
   select `model:grok-4.20-0309-reasoning`. For the anchor-based case, the outcome is either
   "no label applied — task class matches anchor class" or "applied `model:<name>` — task class
   differs from anchor class".
4. A provider preference does not establish account access. Operators must configure its key
   for downstream runs; the groomer's own provider/key does not prove downstream availability.
   Never inspect or print secret values. If the requested provider is known to be unavailable
   or preferences conflict, ask for clarification instead of silently substituting a vendor.

### Anthropic tier aliases (grooming-agent picks)

| Tier alias | Series used for this pricing review | When to reach for it |
|---|---|---|
| `model:haiku` | Claude Haiku 5.5 | Clearly mechanical changes: typo, comment, single config value, or a small documentation correction with no research or design decisions. If uncertain, choose Sonnet. |
| `model:sonnet` | Claude Sonnet 5.6 | Non-trivial but well-specified implementation, scoped debugging, or a straightforward dependency upgrade. The cost-conscious Anthropic choice for typical scoped work. |
| `model:opus` | Claude Opus 5.6 | Deep reasoning, architectural design, cross-cutting refactors, new agent types, security-sensitive changes, ambiguous scope, or issues classified `plan`. Highest capability among the three Anthropic grooming choices, not the entire vendor catalog. |

Aliases float with the Claude Code CLI; the repository passes them through rather than pinning
these series. Current 5.5 IDs such as `model:claude-haiku-5-5` are dateless, fixed model
snapshots; unlike pre-4.6 convenience aliases, they do not float to a later version.
Check the vendor's availability before choosing an older model ID from Terraform.

The [current Anthropic overview][anthropic-models] also describes models outside these grooming
tiers, including Fable 5.1. It now recommends starting with Opus 5 for most workloads.
**Sonnet is this repository's cost-conscious Anthropic grooming choice, not Anthropic's current default recommendation.**
Do not extend grooming to additional families just because the vendor offers them.
`model:claude-fable-5-1` and `model:claude-fable-5-2` are provisioned for manual selection (operators may apply it to override the
default) but are not grooming-agent choices — the groomer selects only tier aliases for Anthropic.

Claude Opus 5.6 requires 30-day data retention unless the organization is eligible for zero data retention; noncompliant Claude API requests fail with a 400 error. Check [Anthropic’s retention requirements](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention) before use. Fable 5.2 also has retention and access requirements.

### OpenAI models (grooming and manual selection)

The repository's September refresh ([PR #547](https://github.com/mfrancza/agentic-development-workflow/pull/547))
provisions the GPT-5.6 family and GPT-6 Astra. The removed `model:gpt-5` and `model:o3` labels
are not active recommendations or accepted OpenAI routing choices here.
Use [OpenAI's current model guidance][openai-models] and task-specific evaluations when choosing:

- `model:gpt-5.6-luna`: a low-cost candidate for mechanical work and narrowly bounded checks.
- `model:gpt-5.6-terra`: a candidate for routine implementation and standard review.
- `model:gpt-5.6-sol`: a candidate for demanding coding and cross-component reasoning.
- `model:gpt-6-astra`: an escalation candidate for the hardest end-to-end implementation,
  architectural design, or review when a cheaper model fails your quality bar.
- `model:gpt-6-luna`: OpenAI's most efficient model for focused, high-volume tasks; haiku-class alternative to gpt-5.6-luna.
- `model:gpt-6.1-terra`: a fast, efficient candidate for routine implementation and standard review; sonnet-class alternative to gpt-5.6-terra.
- `model:gpt-6.1-sol`: near-Astra performance at lower cost; opus-class alternative to gpt-5.6-sol for demanding work.

- `model:gpt-6.3-astra`: available for manual selection for coding and agentic work.
- `model:gpt-6.2-astra`: available for manual selection for coding and agentic work.
- `model:gpt-6.2-sol`: available for manual selection for coding and agentic work.
- `model:gpt-6-sol`: available for manual selection for coding and agentic work.

These are workload analogies, **not demonstrated equivalence** to Anthropic tiers.
Astra costs 2.5× Sol for the normalized token budget below; evaluate whether fewer retries or
better outcomes justify the premium rather than selecting it for every `plan` issue.

### xAI (Grok) models (grooming and manual selection)

The xAI haiku class is empty after `grok-build-0.1` reached end of life on 2026-11-19.
Mechanical xAI tasks use sonnet-class `grok-4.3` when an xAI label is needed; pairing skips
the empty class and follows its configured fallback chain.

The [September audit, PR #546](https://github.com/mfrancza/agentic-development-workflow/pull/546)
confirmed the repository's Grok Build CLI inventory. Refer to Terraform for the exact label set
and the [Dockerfiles](../docker/Dockerfile) ([reviewer](../docker/reviewer/Dockerfile)) for the CLI pin.
The CLI default and the vendor's recommended model are not necessarily the same.
[xAI currently recommends Grok 4.7 for coding and general text work][xai-models].

- `model:grok-4.3` or `model:grok-4.20-0309-non-reasoning`: lower-cost routine implementation candidates.
- `model:grok-4.20-0309-reasoning`: a reasoning-enabled candidate for diagnosis and design.
- `model:grok-4.20-multi-agent-0309`: an operator experiment for decomposition-heavy work;
  selecting the model does not create additional repository agent identities or workflow jobs.
- `model:grok-4.5`: an alternative when its lower cached-input rate matters for a stable prefix.
- `model:grok-4.6`: a capable candidate for an xAI coding evaluation, including complex work;
  its standard input/output rates equal Grok 4.5's and Grok 4.7's.
- `model:grok-4.7`: the vendor-recommended starting point and xAI's most capable model; a
  premium escalation candidate for the most demanding long-horizon implementation, system
  design, or review tasks.

## Cross-Vendor Class Table

> This section mirrors `.github/scripts/data/model-classes.json`; edit the JSON and refresh this section in the same PR.

**Consumed by:** the `resolve-model` composite action (`.github/actions/resolve-model/action.yml`) when the `REVIEW_MODEL_PAIRING` Actions variable has `enabled: true`. The data file (`.github/scripts/data/model-classes.json`) and the loader (`.github/scripts/src/lib/model-classes.ts`) are the authoritative runtime sources; this section is a human-readable mirror. See [`docs/design/configurable-model-pair-preferences.md`](design/configurable-model-pair-preferences.md) Decision 3 for the design rationale.

The table below maps each capability class to its canonical and alternative model IDs per vendor.
The **first model listed** in each vendor cell is the **canonical pick** — the model the pairing
resolver selects by default when it needs one representative for a `(class, vendor)` combination.
Additional entries in the same cell are recognized members of that class (alternative IDs the
resolver treats as equivalent for pairing purposes).

| Class | Anthropic | OpenAI | xAI |
|---|---|---|---|
| `haiku` | `haiku`, `claude-haiku-4-5`, `claude-haiku-5-5` | `gpt-5.6-luna`, `gpt-6-luna` | — |
| `sonnet` | `sonnet`, `claude-sonnet-5-5`, `claude-sonnet-5-6` | `gpt-5.6-terra`, `gpt-6.1-terra` | `grok-4.3`, `grok-4.20-0309-non-reasoning`, `grok-4.5` |
| `opus` | `opus`, `claude-opus-5-5`, `claude-opus-5-6`, `claude-fable-5-1`, `claude-fable-5-2` | `gpt-5.6-sol`, `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6-sol` | `grok-4.20-0309-reasoning`, `grok-4.20-multi-agent-0309`, `grok-4.6`, `grok-4.7` |

No model currently appears under more than one class. If a future edit places a model in multiple
classes, add a short paragraph here naming the model, listing every class it appears under in the
JSON, and stating which class `modelToClass` resolves it to and why. The Vitest test in
`.github/scripts/test/model-classes.test.ts` (check 3) enforces that dual-class models are named
in this section.

**Claude-family prefix normalization.** When the pairing resolver cannot find a Claude model ID in
`modelToClass` or the forward class-table scan (e.g., a hallucinated future snapshot such as
`claude-sonnet-4-6`), it applies a last-resort prefix lookup based on Claude's stable
`claude-<family>-<version>` naming convention:

- `claude-haiku-*` → `haiku` class
- `claude-sonnet-*` → `sonnet` class
- `claude-opus-*` → `opus` class

Any `claude-*` ID whose family segment does not match one of the three tiers (e.g.,
`claude-mystery-1-0`) remains unresolved, and the resolver falls through to `DEFAULT_MODEL` as
before. The normalization only fires on a miss — explicit `modelToClass` entries always take
precedence. See Decision 4 of [`docs/design/auto-review-marker-race.md`](design/auto-review-marker-race.md)
for the full rationale.

## Cross-Vendor Cost Analysis

### Sources and assumptions

Rates were re-read from official sources on **October 27, 2026**:

- [Anthropic model pricing, caching, batch, and long-context billing][anthropic-pricing].
- [OpenAI API pricing (Standard and Batch)][openai-pricing], with model-specific conditions for
  [GPT-5.6 Sol][openai-sol] and [GPT-6 Astra][openai-astra].
- [xAI model prices][xai-models], [batch/priority pricing][xai-pricing], and
  [Batch API support and turnaround][xai-batch].

All rates below are **USD per one million tokens**, first-party API, standard service tier,
short-context requests. They are not subscription prices or guarantees of the CLI's actual bill.
The alias rows use the Claude series in the Tier Summary, not every older provisioned snapshot.
The table is a dated comparison, not a second model registry.

### Pricing reference and normalized task benchmark

The illustrative token budget is **20,000 uncached input tokens + 5,000 output tokens**:

`cost = (20,000 × input rate + 5,000 × output rate) / 1,000,000`

This is arithmetic, **not a measured average agent run or a performance benchmark**.
It excludes cache writes, tool/search charges, retries, and additional billed reasoning tokens.
Count all turns of an agent run, not just the initial prompt; tokenizers also differ across models.
The cached-input column is informational and is **not** used in the uncached cost calculation.

| Model label | Input $/1M | Cached input $/1M | Output $/1M | Cost per normalized task |
|---|---|---|---|---|
| `model:gpt-5.6-luna` | $0.20 | $0.02 | $1.20 | $0.0100 |
| `model:grok-4.3` | $1.25 | $0.20 | $2.50 | $0.0375 |
| `model:grok-4.20-0309-non-reasoning` | $1.25 | $0.20 | $2.50 | $0.0375 |
| `model:grok-4.20-0309-reasoning` | $1.25 | $0.20 | $2.50 | $0.0375 |
| `model:grok-4.20-multi-agent-0309` | $1.25 | $0.20 | $2.50 | $0.0375 |
| `model:haiku` | $0.10 | $0.01 | $0.50 | $0.0045 |
| `model:gpt-6-luna` | $0.10 | $0.01 | $0.50 | $0.0045 |
| `model:grok-4.5` | $2.00 | $0.30 | $6.00 | $0.0700 |
| `model:grok-4.6` | $2.00 | $0.50 | $6.00 | $0.0700 |
| `model:grok-4.7` | $2.00 | $0.50 | $6.00 | $0.0700 |
| `model:gpt-6.1-terra` | $1.00 | $0.05 | $5.00 | $0.0450 |
| `model:sonnet` | $2.00 | $0.20 | $10.00 | $0.0900 |
| `model:gpt-5.6-terra` | $2.00 | $0.20 | $12.00 | $0.1000 |
| `model:gpt-5.6-sol` | $4.00 | $0.40 | $20.00 | $0.1800 |
| `model:gpt-6.1-sol` | $2.00 | $0.10 | $10.00 | $0.0900 |
| `model:opus` | $4.00 | $0.20 | $20.00 | $0.1800 |
| `model:gpt-6.3-astra` | $8.00 | $0.40 | $40.00 | $0.3600 |
| `model:gpt-6.2-astra` | $8.00 | $0.40 | $40.00 | $0.3600 |
| `model:gpt-6.2-sol` | $2.00 | $0.10 | $10.00 | $0.0900 |
| `model:gpt-6-sol` | $2.00 | $0.20 | $10.00 | $0.0900 |
| `model:gpt-6-astra` | $10.00 | $1.00 | $50.00 | $0.4500 |

**Price conditions:** Haiku 5.5 lists $0.10/$0.50 for prompts up to 100k tokens and
$0.50/$2.50 above 100k; this table uses the short-context rates. Opus 5.5 and Sonnet 5.5
charge cache reads at 5% of base input, while Haiku 5.5 charges 10%. Sol's $4/$20 pricing is
promotional, available at least through **November 21, 2026**; re-check before budgeting beyond
that date. At the short-context rates, Haiku is **20× cheaper** than Sonnet for input and output.

**Long context:** xAI's listed models charge 2× input, cached input, and output at **≥200k prompt
tokens**, for the entire request. OpenAI's listed family uses 2× input/cache rates and 1.5×
output for prompts **>272k input tokens**. Claude Sonnet 5 and Opus 5 include their 1M context
at standard token rates; do not apply a blanket long-context multiplier across vendors or
assume every model has a 1M context window. Consult model-specific limits before a large run.

### Billing mechanisms and practical implications

| Mechanism | Anthropic grooming series | Provisioned OpenAI family | xAI |
|---|---|---|---|
| Prompt cache | Hits cost 0.1× base input; 5-minute writes cost **1.25×**, not 0.25×; 1-hour writes cost 2×. | Listed hits cost 0.1× base input (90% discount); listed writes cost 1.25×. | Use the model-specific cached column: Grok 4.5 is 85% below base input, Grok 4.6 is 75% below. |
| Batch API | 50% off input/output for eligible asynchronous requests. | Listed Batch rates are 50% of Standard. | Documented: 20% off for Grok 4.3 and the three provisioned Grok 4.20 variants; other models have no listed batch discount. Check acceptance per model. |
| Cache plus batch | Discounts stack; account for cache creation and expiry. | Use the explicit Batch cached/write rates, not an assumed discount. | Batch discounts apply to cached and reasoning tokens too, where the model is eligible. |

The entrypoints run interactive CLI tool loops, not Batch API jobs. Batch savings require a
separate asynchronous workload; this document does not enable caching or batching in workflows.
Repeated grooming prompts may be cache candidates, but minimum prefix length, cache lifetime,
cache-write charges, and actual hit rates determine savings. Do not assume the whole prompt hits.

For an illustrative **all-input-cache-hit** Haiku request with no cache creation cost, the same
token budget costs `$0.002 + $0.025 = $0.027`, not $0.025. Uncached Haiku Batch costs $0.0225;
Luna Batch costs $0.0050 for the same budget, so Haiku Batch is not the cheapest option here.
Grok 4.5 and 4.6 all-hit examples cost $0.036 and $0.040 respectively: useful for comparing
stable-prefix workloads, not proof that either has the lowest total cost per successful issue.

Choose by measured completion quality, total billed tokens, latency, and retry rate. Price alone
does not establish a best-value capability tier. Honor the provider-selection rules above
rather than switching vendors solely for a lower token price.

## Task-Class Matrix

All three provider columns inform **grooming selection** within the chosen provider, not
replacement of an existing label. Entries are representative candidates, not exhaustive
inventory or benchmark-proven substitutes. Compare their token costs in the pricing table above.
Task complexity matters more than file count: documentation research and a one-file security
change are not automatically mechanical work.

| Task class | Anthropic | OpenAI | xAI (Grok) | Selection boundary |
|---|---|---|---|---|
| `do` — mechanical; typo, single value, small doc correction | `model:haiku` ($0.0045) | `model:gpt-5.6-luna`, `model:gpt-6-luna` | `model:grok-4.3` (sonnet class) | No research, ambiguity, or design decisions; otherwise use a scoped-work model. |
| `bug` — scoped diagnosis and fix | `model:sonnet` ($0.0900) | `model:gpt-5.6-terra`, `model:gpt-6.1-terra` | `model:grok-4.3` | A small diff alone does not make diagnosis trivial. |
| `enhancement` / `do` — typical scoped implementation | `model:sonnet` ($0.0900) | `model:gpt-5.6-terra`, `model:gpt-6.1-terra` | `model:grok-4.6`, `model:grok-4.20-0309-non-reasoning` | Clear requirements and a bounded implementation path. |
| `dependency upgrade` | `model:sonnet` ($0.0900) | `model:gpt-5.6-terra`, `model:gpt-6.1-terra` | `model:grok-4.5` | Escalate breaking migrations with architectural trade-offs to a design-capable model. |
| Documentation audit, pricing research, bounded validation without `plan` | `model:sonnet` ($0.0900) | `model:gpt-5.6-terra`, `model:gpt-6.1-terra` | `model:grok-4.6`, `model:grok-4.7` | Research is non-mechanical even if only Markdown changes; ambiguous scope needs a design-capable model. |
| `plan` — design, architecture, or validation planning | `model:opus` ($0.1800) | `model:gpt-5.6-sol`, `model:gpt-6.1-sol` | `model:grok-4.20-0309-reasoning`, `model:grok-4.7` | Use a design-capable model within the chosen provider; a human may deliberately choose a cheaper model for a procedural plan. |
| Cross-cutting refactor or under-specified bug / enhancement | `model:opus` ($0.1800) | `model:gpt-5.6-sol`, `model:gpt-6.1-sol` | `model:grok-4.6`, `model:grok-4.7` | Multiple interacting components or unresolved trade-offs. |
| New agent type or decomposition-heavy design | `model:opus` ($0.1800) | `model:gpt-5.6-sol`, `model:gpt-6.1-sol` | `model:grok-4.20-multi-agent-0309` | Model selection does not change workflow topology or permissions. |
| Hardest long-horizon implementation or system design | `model:opus` ($0.1800) | `model:gpt-6-astra`, `model:gpt-5.6-sol`, `model:gpt-6.1-sol` | `model:grok-4.6`, `model:grok-4.7` | Evaluate Astra as a premium escalation, not an automatic default. |
| Code review — targeted mechanical check | `model:haiku` ($0.0045) | `model:gpt-5.6-luna`, `model:gpt-6-luna` | `model:grok-4.3` (sonnet class) | Small, isolated change with no security or cross-component implications. |
| Code review — standard multi-file PR | `model:sonnet` ($0.0900) | `model:gpt-5.6-terra`, `model:gpt-6.1-terra` | `model:grok-4.6`, `model:grok-4.7` | Correctness, tests, and repository conventions. |
| Code review — architectural / security-sensitive | `model:opus` ($0.1800) | `model:gpt-5.6-sol`, `model:gpt-6-astra`, `model:gpt-6.1-sol` | `model:grok-4.6`, `model:grok-4.7` | Human review remains necessary where required; model capability is not authorization. |
| Design — bounded feature specification without `plan` | `model:sonnet` ($0.0900) | `model:gpt-5.6-terra`, `model:gpt-6.1-terra` | `model:grok-4.6`, `model:grok-4.7` | If classified `plan`, use the `plan` row instead. |

## Evidence

[Anthropic's current overview][anthropic-models], [OpenAI's model guidance][openai-models],
and [xAI's model guidance][xai-models] support the workload descriptions, not a universal
cross-vendor ranking. This repository has no controlled evaluation demonstrating that the
September models are interchangeable at a given tier.

The previous SWE-bench Verified and MMLU-Pro discussion did not identify model versions,
scores, or comparable agent harnesses. It is not evidence that every Opus beats every Sonnet
or that the quality gap disappears on single-file changes. Use task-representative evaluations
with fixed prompts, tool budgets, and success criteria before changing defaults.

### Repository history (descriptive, not a success benchmark)

Reproduce a rolling sample with:

```bash
gh issue list --repo mfrancza/agentic-development-workflow \
  --state closed --limit 50 --json number,title,labels,closedAt
```

On **September 12, 2026**, the 50 returned closed issues included 7 carrying `model:sonnet`,
6 carrying `model:opus`, 1 carrying `model:haiku`, 1 carrying `model:gpt-5.6-sol`, and 35 with
no model label. Examples include scoped work on #492 (Sonnet), an adoption-doc correction
on #496 (Haiku), and the vendor-refresh issue #448 (Opus).
These are issue-label observations, not verified execution models or clean-merge outcomes.
Labels can change, closed issues need not have merged PRs, and per-agent overrides can change
which model actually runs. The earlier August sample is historical, not a current evaluation.

## Decision Heuristics

- **Preserve intentional choices.** If any generic label matching `^model:[^:]+$` exists,
  the groomer must not add, remove, or replace it. This includes named vendor models and snapshots.
- **Per-agent overrides also block selection.** A label such as `model:review:opus` ends model
  selection just as a generic label does — any `model:*` label takes precedence. Preserve all
  existing `model:*` labels unchanged, whether they are tier aliases, named vendor models, snapshots,
  or per-agent overrides.
- **When selecting, emit exactly one generic model label** from the chosen provider's criteria.
  For Anthropic: mechanical → Haiku; scoped, non-trivial work → Sonnet; design-heavy,
  cross-cutting, security-sensitive, ambiguous, or `plan` → Opus. OpenAI and xAI follow their
  task-matrix columns, including reasoning-capable choices for `plan` work.
- **When unsure, move beyond the mechanical category within the chosen provider.**
  Documentation-only is not synonymous with trivial.
- **Manual exceptions are not grooming rules.** A human may override a bounded procedural plan
  to Sonnet; the groomer preserves it rather than creating an exception to the criteria.

## Provider Notes

The tier-alias vocabulary is Anthropic-specific; grooming and operator guidance span all three providers.
Read `resolve_provider()` in the [developer entrypoint](../docker/scripts/entrypoint.sh) and
[reviewer entrypoint](../docker/reviewer/entrypoint.sh) for accepted model names and key validation.
Anthropic names route to Claude Code, OpenAI names to Codex, and xAI names to Grok Build CLI.
The repository accepts the `claude-*` namespace but uses explicit allowlists for OpenAI and xAI;
routing acceptance is not proof of vendor availability or account access.

Terraform still contains legacy Claude series/snapshot labels that current Anthropic docs mark
retired on the first-party API. They are not recommendations here. Consult the
[vendor deprecation page][anthropic-deprecations] before using a historical label; refreshing that
inventory and checking affected open issues belongs to the vendor-refresh work, not this pricing review.
Models present only in a vendor catalog are not automatically provisioned in this repository.

## Adding a Model

Adding a model touches several files that must stay in sync. Make these changes in the same PR:

- **Labels:** add `model:<id>` in [`terraform/modules/labels/main.tf`](../terraform/modules/labels/main.tf).
- **Routing:** for OpenAI and xAI models, add the ID to the matching case arm of `resolve_provider()` in both the [developer entrypoint](../docker/scripts/entrypoint.sh) and the [reviewer entrypoint](../docker/reviewer/entrypoint.sh), including the "Unknown model" error message. Anthropic `claude-*` IDs already route by prefix.
- **Class table:** add the ID to [`.github/scripts/data/model-classes.json`](../.github/scripts/data/model-classes.json) and refresh the **Cross-Vendor Class Table** section above.
- **Pricing and grooming criteria:** every provisioned `model:gpt-*` and `model:grok-*` label must have a row in the **Pricing reference** table in this document and an entry in [`agents/grooming/label-criteria.json`](../agents/grooming/label-criteria.json), even if it is meant only for manual selection. `model-guidance.test.ts` requires the priced labels, the criteria labels and the provisioned OpenAI/xAI labels to match exactly. Anthropic pinned IDs (`model:claude-*`) are the exception: only the `haiku` / `sonnet` / `opus` tier aliases are priced and have criteria, so a new `claude-*` label needs neither.
- **Task-class matrix:** add the model to the **Task-Class Matrix** only if the groomer should select it.
- **Anchor recognition:** for OpenAI models, also add the ID to the OpenAI list in [`docker/scripts/prompts/groom.md`](../docker/scripts/prompts/groom.md) step 2, so the groomer recognizes it when it is a default (anchor) model.
- **Docs:** update the provider section in this document and the `model:<name>` examples in [`AGENTS.md`](../AGENTS.md).
- **CLI support:** confirm that the agent CLI pinned in **both** [`docker/Dockerfile`](../docker/Dockerfile) and [`docker/reviewer/Dockerfile`](../docker/reviewer/Dockerfile) can run the model. If it can't, bump that CLI's version `ARG` in both Dockerfiles in the same PR, keeping the two values identical. Routing acceptance and vendor availability don't guarantee CLI support.

**Checking CLI support.** Each provider runs through a different CLI with its own pinned version:

| Provider | CLI and version `ARG` | How to check support |
|---|---|---|
| Anthropic | Claude Code, `CLAUDE_CODE_VERSION` | Check the Claude Code release notes for the model. An unsupported model fails immediately with `Claude Code <version> does not support this model; version <x> or newer is required`. |
| OpenAI | Codex, `CODEX_CLI_VERSION` | Check the Codex release notes for the model. A model the CLI doesn't know still runs, but logs `Model metadata for <id> not found. Defaulting to fallback metadata`, which can degrade results. Treat that warning as unsupported. |
| xAI | Grok Build CLI, `GROK_BUILD_CLI_VERSION` | Run `grok models` at the pinned version and confirm the ID is listed. Vendor docs alone are not enough. |

**When bumping a CLI:**

- Read the release notes between the old and new versions for changes to the flags and output the entrypoints rely on, and list anything relevant in the PR description.
- After merge, run the new model once through the real workflow and confirm the run succeeds without the warnings above.
- Repos that pull the published GHCR images only get the new CLI after the next release tag.

## Repo Defaults

The configured fallback is set in
[`terraform/terraform.tfvars`](../terraform/terraform.tfvars), exported by the
[`agent-vars` module](../terraform/modules/agent-vars/main.tf).
It is a fallback, not evidence that every workflow always runs the configured model, and operators can change it.

`DESIGN_DEFAULT_MODEL` is an optional agent-specific override for the designer (`AGENT_ACTION=design`):
the design workflow uses it as the fallback when no `model:*` label is present, and falls through to
`DEFAULT_MODEL` when empty. `GROOM_DEFAULT_MODEL` is the parallel override for the grooming agent
(`AGENT_ACTION=groom`): the grooming workflow runs the groomer on `GROOM_DEFAULT_MODEL || DEFAULT_MODEL`.
It does **not** change the groomer's vendor anchors, which stay on the downstream defaults
(`GROOM_IMPL_ANCHOR_MODEL` = `DEFAULT_MODEL`, `GROOM_DESIGN_ANCHOR_MODEL` =
`DESIGN_DEFAULT_MODEL || DEFAULT_MODEL`; see § "Provider selection during grooming"), so a cheaper
grooming model never changes which tasks get a `model:*` label. Neither variable changes
`DEFAULT_MODEL` itself.

For exact label sources and fallback wiring, read the
[caller and reusable workflows](../.github/workflows/) and
[`resolve-model` activity](../.github/scripts/src/resolve-model.ts).
Where enabled, resolution checks the relevant per-agent label first, then a generic label,
then the configured default; duplicates fail at the tier being evaluated.
Issue-driven runs read issue labels; review reads **PR labels**. The two feedback workflows
resolve developer labels from the linked issue, falling back when none is linked.
Conflict resolution passes the configured default directly rather than resolving model labels.

For intentional Astra implementation plus Opus review, keep `model:gpt-6-astra` and
`model:review:opus` on the issue (and any design sub-issues), and put `model:review:opus`
on the PR too: an issue's review override alone is not read by the reviewer workflow.

[anthropic-models]: https://platform.claude.com/docs/en/models/overview
[anthropic-pricing]: https://platform.claude.com/docs/en/about-claude/pricing
[anthropic-deprecations]: https://platform.claude.com/docs/en/about-claude/model-deprecations
[openai-models]: https://developers.openai.com/api/docs/guides/latest-model
[openai-pricing]: https://developers.openai.com/api/docs/pricing
[openai-sol]: https://developers.openai.com/api/docs/models/gpt-5.6-sol
[openai-astra]: https://developers.openai.com/api/docs/models/gpt-6-astra
[xai-models]: https://docs.grok.com/developers/models
[xai-pricing]: https://docs.grok.com/developers/pricing
[xai-batch]: https://docs.grok.com/developers/advanced-api-usage/batch-api

---

## Change Log

Entries below record changes at their original dates; historical model lists and prices are not
current selection guidance.

- **2026-11-09 (rev 15)** — Added the "Adding a Model" checklist (Issue #877), including the
  requirement to confirm, and if needed bump, the pinned agent CLI in both Dockerfiles. Prompted by
  Claude Code 2.1.150 refusing `claude-opus-5-5` (#873) and Codex 0.146.0 lacking metadata for
  `gpt-6.1-terra` / `gpt-6.1-sol` (#874).
- **2026-11-09 (rev 14)** — Updated default models (Issue #836, PR #842): removed the stale
  "This remains the repository default" note from the Sonnet tier description; updated the Sonnet
  note to clarify it is the cost-conscious Anthropic grooming choice. Updated `groom.md` step 3.2's
  OpenAI allowlist to include `gpt-6.1-sol`, `gpt-6.1-terra`, and `gpt-6-luna` so the groomer
  recognizes the new anchors.

- **2026-11-09 (rev 13)** — Added newly available models (Issue #833): `claude-fable-5-1`
  (Anthropic; opus class; provisioned for manual selection, not a grooming-agent tier), `gpt-6.1-sol`
  (OpenAI; opus class; near-Astra performance at lower cost), `gpt-6.1-terra` (OpenAI; sonnet class;
  fast, efficient for routine work), `gpt-6-luna` (OpenAI; haiku class; most efficient for
  focused tasks), `grok-4.7` (xAI; opus class; most capable xAI model). Updated Cross-Vendor Class
  Table, Task-Class Matrix, pricing reference, provider allowlists, and grooming criteria accordingly.

- **2026-11-02 (rev 12)** — Split the grooming vendor anchor (Issue #794): the groomer now anchors
  on `GROOM_IMPL_ANCHOR_MODEL` (`DEFAULT_MODEL`) for implementation tasks and
  `GROOM_DESIGN_ANCHOR_MODEL` (`DESIGN_DEFAULT_MODEL || DEFAULT_MODEL`) for design (`plan`) tasks,
  replacing the single `GROOM_VENDOR_ANCHOR_MODEL` (`GROOM_DEFAULT_MODEL || DEFAULT_MODEL`), as
  the design doc's Decisions 1–2 specified. With `GROOM_DEFAULT_MODEL = haiku` the single anchor
  left mechanical tasks unlabeled, so they ran downstream on `DEFAULT_MODEL`. The grooming comment
  now also records the task family.

- **2026-11-01 (rev 11)** — Vendor-anchor model selection policy (Issue #776): updated
  § "Provider selection during grooming" step 2 to describe the full anchor-class-match policy —
  the groomer reads `GROOM_VENDOR_ANCHOR_MODEL` (resolved as `GROOM_DEFAULT_MODEL || DEFAULT_MODEL`),
  infers the anchor's vendor via `resolve_provider()` in `docker/scripts/entrypoint.sh`, and emits
  **no** `model:*` label when the task class matches the anchor's class under the Cross-Vendor Class
  Table (leaving downstream workflows to fall through to `DEFAULT_MODEL` / `DESIGN_DEFAULT_MODEL`).
  Updated step 3's comment-recording fields to: anchor model, inferred vendor, selected task class,
  and label outcome. Added `GROOM_DEFAULT_MODEL` and `DESIGN_DEFAULT_MODEL` descriptions to
  § "Repo Defaults".

- **2026-11-01 (rev 10)** — Aligned "Provider selection during grooming" step 2 with the
  `GROOM_VENDOR_ANCHOR_MODEL`-based fallback introduced in PR #788 (Issue #775). The previous
  "retain Anthropic" static fallback conflicted with the updated `groom.md` prompt, which derives
  the default provider from the anchor model name. Step 2 now describes the same resolution rules
  used by the prompt: `gpt-*` → OpenAI, `grok-*` → xAI, tier aliases / `claude-*` → Anthropic,
  empty or unrecognized → Anthropic safe default.

- **2026-09-12 (rev 9)** — Addressed PR #567 review: included Anthropic, OpenAI, and xAI in
  grooming selection, aligned the prompt and label criteria, and added cross-provider coverage.
  Preserved existing overrides and the no-preference Anthropic fallback; no workflow defaults,
  provider credentials, or provisioned labels changed.

- **2026-09-12 (rev 8)** — End-to-end review for Issue #564 against Terraform and official
  vendor sources. Consolidated pricing and recomputed normalized costs; corrected cache-write,
  batch, long-context, and promotional-price assumptions. Added research and premium-escalation
  task boundaries, distinguished vendor advice from repository policy, and replaced unsupported
  benchmark/outcome claims with a dated descriptive sample. Aligned grooming preservation rules
  with generic/per-agent labels and kept `plan` → Opus consistent with the criteria.

- **2026-09-12 (rev 7)** — xAI Grok model audit (Issue #460): confirmed `grok models` at Grok
  Build CLI v1.0.13 is unchanged from the rev 6 refresh — 7 text/coding models
  (`grok-4.20-0309-non-reasoning`, `grok-4.20-0309-reasoning`, `grok-4.20-multi-agent-0309`,
  `grok-4.3`, `grok-4.5`, `grok-4.6`, `grok-build-0.1`) with no additions or retirements.
  No discrepancy between the Grok Build CLI v1.0.13 model list and the vendor docs at
  [docs.x.ai/docs/models](https://docs.x.ai/docs/models). No label changes to
  `terraform/modules/labels/main.tf` or entrypoint arms (already in sync). Added grok-4.5
  cached input pricing ($0.30/1M; 85% discount vs $2.00/1M standard input) to Tier Summary,
  pricing reference, billing-plan table, practical guidance, and cross-vendor notes, per vendor
  docs update confirmed at implementation time. Retired-label sweep: no labels retired; sweep
  is a no-op (0 open issues carry any of the 7 Grok labels).
  Addresses [Issue #460](https://github.com/mfrancza/agentic-development-workflow/issues/460).

- **2026-08-30 (rev 6)** — Updated xAI label set: replaced retired `model:grok-3` /
  `model:grok-3-mini` / `model:grok-code-fast-1` labels (which routed to grok-4.3) with the
  current Grok Build CLI v1.0.13 model list (`model:grok-4.3` through `model:grok-build-0.1`).
  Removed stale grok-4.3-effective cost rows from the normalized benchmark and task-class matrix.
  Addresses [Issue #356](https://github.com/mfrancza/agentic-development-workflow/issues/356)
  (reviewer entrypoint Grok Build CLI migration; same label refresh as Issue #354/#355 deferred to
  this PR by [PR #365](https://github.com/mfrancza/agentic-development-workflow/pull/365)).

- **2026-08-30 (rev 5)** — Added *Repo Defaults* section auditing the repo-wide `DEFAULT_MODEL = "sonnet"` setting and all eight `agent-*.yml` per-workflow defaults against the guidance. All confirmed aligned; no follow-up issues opened. Added cross-links to this document from the `model:<name>` entry in `AGENTS.md` and from the `model:<name>` bullet in `README.md`. Addresses [issue #337](https://github.com/mfrancza/agentic-development-workflow/issues/337).

- **2026-08-30 (rev 4)** — Added `code review` and `design` task classes to the Task-Class Matrix.
  Code review rows cover three sub-flavors (targeted/haiku, standard/sonnet,
  architectural-security-sensitive/opus); design rows cover scoped feature design (sonnet) and
  system/architectural design (opus). Addresses
  [PR #350](https://github.com/mfrancza/agentic-development-workflow/pull/350) reviewer feedback.

- **2026-08-30 (rev 3)** — Expanded Task-Class Matrix to include all vendors. Each row now shows
  the Anthropic grooming default with its cost/task figure and cross-vendor alternatives (OpenAI
  and xAI labels, cheapest-first within the same capability tier). Added introductory key
  explaining the benchmark and the † notation for variable o3 costs. Addresses
  [PR #350](https://github.com/mfrancza/agentic-development-workflow/pull/350) reviewer feedback.

- **2026-08-30 (rev 2)** — Expanded Tier Summary to cover all provisioned providers: added OpenAI
  (`gpt-5.6-luna/terra/sol`, `gpt-5`, `o3`) and xAI (`grok-3`, `grok-3-mini`, `grok-code-fast-1`,
  noting retirement and grok-4.3 redirect). Updated Anthropic series floors to current
  (haiku-4-5 / sonnet-5 / opus-5). Added Cross-Vendor Cost Analysis section with per-token
  pricing reference, normalized standard-task benchmark ($0.010–$0.450/task range), billing-plan
  and discount summary (prompt cache, batch API), and cross-vendor capability-tier comparison
  table. Addresses [PR #350](https://github.com/mfrancza/agentic-development-workflow/pull/350)
  reviewer feedback.

- **2026-08-30** — Initial version. Tier summary, task-class matrix, evidence (Anthropic model
  docs, SWE-Bench Verified, MMLU-Pro, bounded ~50-issue repo history), decision heuristics,
  and provider notes written per
  [issue #334](https://github.com/mfrancza/agentic-development-workflow/issues/334) and the
  design in [`docs/design/agent-usage-guidance.md`](design/agent-usage-guidance.md) decisions 1–3.

### Image model aliases

Both images resolve repository-owned model aliases from `.github/scripts/data/model-aliases.json` before choosing a provider. The bare `sonnet`, `opus`, and `haiku` names now resolve to the same fixed IDs as their canonical aliases rather than floating in the Claude CLI. Logs record the requested and resolved IDs and the map's SHA-256 digest. Fixed IDs remain unchanged. After editing the map, run `npx tsx src/generate-model-aliases.ts` in `.github/scripts` and commit both generated adapters. Keep workflow helper and image releases aligned when introducing a new fixed model. The developer and reviewer Docker build contexts remain `docker/` and `docker/reviewer/` respectively.
