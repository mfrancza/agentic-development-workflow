# Design: Caller-customized agent context

**Issue:** [#951](https://github.com/mfrancza/agentic-development-workflow/issues/951)

## Requirements as understood

Callers need three opt-in extensions: named environment values, an image derived
from the published developer or reviewer image, and a command that prepares the
checked-out project before the model starts. Existing callers retain their
current behavior when these options are absent. Extensions apply to every
agent-container workflow, including grooming, reviewer model matrices, and
manually dispatched recovery paths. Workflows that do not launch containers need
no new interface except when forwarding options to a container workflow.

The [grooming clarification](https://github.com/mfrancza/agentic-development-workflow/issues/951#issuecomment-8274391284)
requires separate delivery stages and treats the proposed composed-secret
transport as unproven until exercised in the workflow test repository. It also
preserves provider-key isolation, trusted `helpers-ref` bootstrap, and existing
event, sender, head-repository, lifecycle, and concurrency gates.

### Runtime motivation and current constraints

The parent records a real authentication failure in
[Brale-xyz/api-gateway#1025](https://github.com/Brale-xyz/api-gateway/pull/1025):
the container lacked the package token needed by the project's `.npmrc`, and
the agent fabricated a lockfile entry instead of generating it with the package
manager. This is the incident evidence supplied by the issue, not an independently
reproduced run. Implementation must retain the incident link and add its own
controlled reproduction. This design extends a working allowlist; it does not
replace working workflow expressions based on schema warnings.

Source inspection establishes these integration points:

- [run-agent](../../.github/actions/run-agent/action.yml) pulls or builds an image,
  forwards a fixed environment contract, and chooses exactly one model-provider key.
- [Developer entrypoint](../../docker/scripts/entrypoint.sh) dispatches the actions;
  [reviewer entrypoint](../../docker/reviewer/entrypoint.sh) is separate. Both images
  already declare `USER agent` and retain their respective entrypoints.
- Developer log harvesting redacts five fixed variable names; reviewer harvesting
  redacts four. Both rely on an exit trap and currently tolerate cleanup errors.
- The [pre-commit backstop](../../docker/scripts/lib/pre-commit-checks.sh) is optional,
  `.github/`-gated, and fail-open. For implement it runs after the model has pushed;
  for fix-deployment it runs after entrypoint publication. It cannot prevent a leak.
- Implement and design delegate publication to the model. Other branch-writing
  paths publish in the entrypoint. The existing model-session push prohibition
  applies to fix-checks and respond-review; preserve that contract and the
  [original-checkout lease](entrypoint-force-with-lease.md).

The credential policy is settled by the parent: injected credentials permit
read-only access, sandbox writes, or writes requiring another party's approval.
They must not grant unilateral writes to external systems. This is a caller
contract, not automatic scope inspection or credential brokerage. `human-required`
remains assigned to `mfrancza` for review of this security-sensitive interface;
this design neither provisions credentials nor authorizes their deployment.

## Decisions

### 1. One explicit bundle for secrets; a separate bundle for public values

Each container reusable exposes optional string inputs `extra-env` and
`setup-command`, plus the optional named secret `AGENT_EXTRA_ENV`. Both environment
bundles contain LF-separated `NAME=value` records. `run-agent` accepts matching
`extra-env`, `extra-secret-env`, and `setup-command` action inputs, with secret data
bound through step environment variables rather than interpolated shell source.
Secret values must never enter an Actions output or `$GITHUB_ENV`.

This is a **candidate transport**, pending Task A's live probe. Named reusable
secrets and explicit forwarding are supported by
[GitHub's reusable-workflow interface](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows).
That documentation does not establish that our exact composed, multiline bundle
works across every call layer. The probe must exercise the caller's `secrets:`
mapping directly, using a block scalar containing a secret expression, including
an absent secret. Do not replace it with a caller step: reusable call jobs cannot
run preparatory steps. Cross-organization access and nesting need their own
evidence, not a same-owner success presented as proof. If a suitable approved
cross-organization sandbox is unavailable, record that limitation and leave that
support claim gated. If composition fails, stop the transport task and return
the evidence for a design amendment; do not silently fall back to all secrets.

Candidate caller fragment, within an existing authorized reusable call job:

```yaml
with:
  extra-env: |
    PROJECT_TEST_MODE=integration
  setup-command: ./scripts/start-test-services.sh
secrets:
  AGENT_EXTRA_ENV: |
    PROJECT_PACKAGE_TOKEN=${{ secrets.PROJECT_PACKAGE_READ_TOKEN }}
  # Preserve the call's existing explicit App/model secret mappings.
```

Parsing is data-only: split each nonblank line at its first `=`, preserve the
remaining value literally, and never `source`, `eval`, expand substitutions, or
interpret quotes/comments. Accept CRLF by removing only the record terminator's
CR. Ignore blank records. Reject records without `=`, NULs, duplicate names
within or across bundles, and invalid names. Values may contain spaces, `=`,
quotes, dollar signs, percent signs, and backslashes. Multiline values are not
supported by this first line-oriented interface; document the restriction and
test rejection of malformed continuation records. Public entries are not secret
and must not be used to carry credentials.

An empty value means **omit the variable**, including when an Actions secret
expression resolves to empty. This resolves “unset names stay unset” without
claiming Actions distinguishes missing from deliberately empty secrets. Explicit
empty-variable injection is out of scope. Do not recover a missing bundle value
from an ambient runner variable of the same name. For an omitted declared name,
also remove an image `ENV` default before running setup/model, so it really is
unset. Unmentioned image defaults retain their normal behavior.

Names use `^[A-Za-z_][A-Za-z0-9_]*$`. A shared reserved-name policy rejects the
entire framework contract even if that variable is absent on this action, plus
environment controls that change execution or credential handling. Reserve
`AGENT_*`, `GITHUB_*`, `RUNNER_*`, `ACTIONS_*`, all names starting `_`,
provider API keys, legacy `CLAUDE_*`, `GH_*`, `GIT_*`, `SSH_*`,
`LD_*`, `DYLD_*`, `BASH_*`, and exact controls including `PATH`, `HOME`, `USER`,
`LOGNAME`, `SHELL`, `ENV`, `BASH_ENV`, `SHELLOPTS`, `BASHOPTS`, `IFS`, `CDPATH`,
`NODE_OPTIONS`, `NODE_PATH`, `PYTHONPATH`, `PYTHONHOME`, `DOCKER_CONFIG`, and every
current optional identifier/configuration name accepted by either entrypoint
or run-agent. Keep that last inventory derived from source and tested for
coverage as the contract grows. Rejection identifies the name and rule, never
the value. Validate the full bundle before exporting any entry.

The action's launcher exports only accepted nonempty values in its own child
process and passes Docker `-e NAME` arguments; values stay out of argv, consistent
with [Docker's name-only environment forwarding](https://docs.docker.com/reference/cli/docker/container/run/#env).
Use a subprocess environment map rather than shell variable assignment that could
overwrite launcher internals. Pass framework-owned name manifests to the container
for secret tracking, omission handling, and model context; never pass either raw
bundle to the model. Revalidate manifests at entrypoint startup.

Alternatives: forwarding ambient job environment or `toJSON(secrets)` violates
opt-in isolation; one declared reusable secret per custom name is not extensible;
a JSON map would support multiline values but changes the parent's proposed
interface and increases caller-side quoting. Keep the bounded line format until
the live test establishes whether it works. Provider keys remain on their
existing dedicated route and cannot be reintroduced through the extra bundle.

### 2. Secret tracking covers setup, logs, and artifacts from the beginning

Snapshot the nonempty injected secret values before setup/model execution.
The tracked set also includes existing framework secrets actually delivered to
the container, retaining the developer resolver-token case. Never depend on the
model leaving its environment unchanged. On the runner, register each individual
secret value with Actions masking before any command could emit it; escape
workflow-command metacharacters. Masking the entire multiline bundle is insufficient.

Use literal byte matching, longest values first, rather than interpolating values
into `sed` expressions or command arguments. The common redactor must handle raw
values and JSON-escaped representations in transcripts. Copy/harvest the session
files produced by each supported CLI, with fixture-backed coverage of their
actual paths; do not assume the existing Claude-only JSONL copy covers all CLIs.
Apply redaction to `container.log`, session transcripts, setup output, and any
diagnostics or comments the framework itself publishes. Error messages must not
include matching content. Output may identify secret names only.

Retain container-side redaction but add runner-side finalization using the same
tracked values, obtained from the original inputs. Capture raw Docker output in
a private temporary file outside artifact roots, mask live workflow output, and
stage artifacts into a fresh sanitized directory only after Docker has stopped
and writers are closed. Gate every log upload on successful sanitization; on
failure or interrupted container cleanup, fail visibly and upload no raw logs.
Keep raw files out of upload globs and remove temporary secret/config files on
success and failure. This closes the existing exit-trap/SIGKILL gap for injected
secrets without depending on the trap's success. Do not turn a failed container
into success merely because finalization succeeded.

Alternatives: Actions masking alone does not sanitize artifacts; an exit-only
container pass cannot handle SIGKILL; broad regex redaction can corrupt logs or
interpret secrets as patterns. Exact/JSON-escaped matching is a bounded accidental
leak protection, not protection against an agent deliberately encoding or
exfiltrating a credential. The parent explicitly excludes egress control.

### 3. A separate fail-closed outgoing-secret guard

Reuse secret-tracking primitives, but do not change ordinary test failures into
publication failures. The [existing backstop policy](developer-agent-pre-commit-checks.md)
continues unchanged. The new guard is mandatory whenever injected secret values
exist, independent of `PRE_COMMIT_CHECK_CMD`, its directory, and changed paths.

Before each entrypoint-owned push, inspect the actual destination ref and local
tip and enumerate all commits/objects that would become reachable there beyond
its existing remote tip. For a new branch use the fetched base as the known
reachable baseline; reject missing/ambiguous baselines or enumeration failures.
Scan every newly reachable commit's blobs, tree/path names, and commit messages
for literal secret values, including binary blobs, merge parents, and secrets
added in one commit then removed in a later commit. A tip-only diff is inadequate
because Git publishes intermediate history. Check JSON-escaped forms too where
the redaction helper supports them. Avoid printing patch content, values, or
secret-bearing filenames; report the matched variable name and safe object ID.

Keep publication ownership intact. Install a composed pre-push hook for model-owned
implement/design publication that checks every ref update from hook stdin before
Git transfers objects. For model sessions whose pushes are already forbidden,
retain that prohibition rather than replacing it with a permissive scanner.
Invoke the scanner explicitly for all entrypoint-owned pushes, including both
conflict-resolution paths and fix-deployment, after the final local changes and
before marker injection/readiness/re-review side effects. Hook installation,
scanner errors, unreadable objects, and positive matches fail closed. Compose
existing hooks without discarding their checks and restore their configuration.

This hook is an accidental-leak backstop, not an authorization boundary: a model
with the token can bypass Git hooks or publish through an API. This limitation
is already explicit in the [publication guard design](fix-checks-entrypoint-publication.md).
Prompts prohibit bypass and require scanning before publication. This design
does not claim it can stop deliberate credential exfiltration or arbitrary
model-authored API comments. A containment guarantee would require a separately
reviewed credential/publication architecture.

On a match, stop publication, fail the run, and emit a value-free escalation.
Do not post a patch or a test-output snippet containing the secret. No marker,
readiness change, or re-review request follows a blocked entrypoint publication.
If a model ignores a hook failure, record the failure outside the model session
and ensure the entrypoint still fails rather than promoting the PR. Recovery is
to remove the secret from **every unpublished commit** and rerun from the remote;
never force-push merely to clear the guard. Preserve existing normal push and
pinned-lease rules and shared locks without introducing a later-fetched lease.

Alternatives: only a pre-commit hook misses uncommitted/generated publication
paths and is bypassable; a post-session guard alone runs too late for implement
and design; scanning only the final diff misses leaked intermediate commits.
Moving all publication into the entrypoint would be broader than needed and
would replace settled action contracts.

### 4. Derived images use `image:` with explicit compatibility

Do not add a runtime build hook. Document building a caller-owned image `FROM`
an immutable published developer/reviewer release or digest, using `USER root`
only while adding packages/certificates/files and ending with `USER agent`.
Preserve that base image's entrypoint, prompts, home, and work layout. Never bake
credentials into layers. Full replacement through `image:` remains possible
provided it implements the advertised contract; extensions are not a reason to
silently run a mismatched image.

Store a checked-in contract version and image kind (`developer` or `reviewer`)
as immutable image files and image labels. `run-agent` reads its expected version
from its trusted helper checkout, inspects the effective image before passing
agent credentials, and passes the expected contract/kind using reserved variables.
Both entrypoints compare against their baked files before cloning, setup, or
model execution; missing or unequal metadata fails with expected/actual versions
and rebuild guidance. No caller-supplied override disables the check. Release CI
asserts both images and the action agree. Use an initial explicit contract
version, incremented for incompatible environment, prompt, setup, logging, or
publication contracts; unrelated compatible changes do not require a bump.
This detects declared incompatibility, not arbitrary edits to a caller-owned
image. Caller images are trusted code, not attested by inherited labels.

Assert `id -u != 0` at the start of both entrypoints, including direct local use.
Do not silently force `--user agent`, which would hide a broken derived Dockerfile.
An image overriding the entrypoint must implement the same checks; supporting
full replacement cannot guarantee arbitrary image code follows the contract.
Existing published images without metadata require an explicit migration to a
new compatible release; there is no permissive legacy fallback. Keep old workflow
pins available during migration and document the expected breaking adoption step.

Add inputs `registry-server`, `registry-username`, and secret
`AGENT_REGISTRY_PASSWORD` (action input `registry-password`). Authentication is
optional and pull-only: require a complete tuple, a host[:port] server without
scheme/path, a nonempty `image`, and an image registry matching that server. Use
`docker login --password-stdin` with an isolated mode-0700 temporary
`DOCKER_CONFIG`; never alter the runner's normal Docker credentials. Use it for
pull, then delete it in cleanup on every exit. No credential helper may write
outside that directory. The password stays on the runner, is masked, and is
never forwarded into the agent; package credentials still use the extra-secret
bundle. Keep anonymous pulls and source builds working when no tuple is supplied.
Do not repurpose the agent App token as a registry credential or add permissions.

Alternatives: relying on runner login conflicts with reusable-job isolation;
runtime Dockerfile building adds another caller-code boundary; major release
tags alone cannot state interface compatibility; silently accepting old images
defeats the explicit drift check.

### 5. Setup runs once, after checkout, without added privileges

Expose `setup-command` on every container workflow and forward it as reserved
`AGENT_SETUP_COMMAND`. Execute `bash -e -o pipefail -c` with the command supplied
as data, as the existing non-root agent user, from `WORK_DIR` after the action's
target branch/head is checked out and its pre-model gates admit work. The
reviewer runs it after its own head checkout. A groom checkout uses the current
default branch. Run once per container even if conflict resolution invokes the
model multiple times, and never on skip/recovery paths that invoke no model.
Place it through a shared once-only pre-model preparation seam, not globally
before the action has checked out its actual target.

Initialize masks, secret snapshots, log protection, and applicable Git guards
before setup, so setup failures and output receive the same handling. A setup
process inherits exactly the agent's permitted environment. It gets no sudo,
host networking, socket mount, extra capabilities, or separate credentials.
Run in a child shell: environment exports do not mutate the parent; persistent
data belongs in files or an image. Services must daemonize or survive that child
shell and live only until container teardown. Callers own readiness and cleanup
inside their command; document bounded polling and the existing job timeout.

A nonzero setup status fails the container, prevents the model and publication,
and surfaces a sanitized error. Do not echo the command or retry automatically.
An empty command is a no-op. Credentials must be passed via environment, never
embedded into this nonsecret workflow input.

Alternatives: a root setup grants extra privilege; runner-side setup does not
prepare the isolated container; running before clone makes project-relative
scripts impossible; a per-model-call hook starts services repeatedly.

### 6. Workflow plumbing, prompts, and adoption remain explicit

Add the optional interfaces to all container reusables and forward them through
review's orchestrator/worker matrix, with credentials bound only in the admitted
container execution path. Keep secret bundles out of matrix JSON, outputs, model
selection, and authorization jobs. Audit the fix-checks polling and labeled/manual
conflict recovery callers as well as the normal stubs. Repository-owned stubs
default to no extras; adopters opt in per stub, not through a repo-wide implicit
variable map. Preserve the four-step helper bootstrap and invoke only helpers
from its verified checkout. No trigger, authorization, permission, or lock changes
are required for the feature.

Before model invocation, append a framework-generated context section listing
only successfully injected custom names and their public/secret classification.
Use the same content for every provider and both images. Do not enumerate the
whole process environment. Generic prompts instruct agents to use named
credentials without printing them, never bypass the guard, and stop/escalate on
package-install or registry-authentication failures. Agents must not fabricate
`resolved`, `integrity`, or other lockfile metadata; lockfiles are generated with
the project's package manager after prerequisites work. Preserve each action's
existing escalation contract and publication owner.

Document this in `docs/adopting.md`, with the caller credential policy prominently
next to examples and an explicit warning that groom consumes the least trusted
text. Derived images/setup execute trusted caller code. Reviewers should opt in
only to credentials/tools necessary for review. Document the exact format,
omission and reserved-name rules, private image pulls, pin alignment, setup
lifecycle, failure recovery, residual exfiltration risk, and image migration.
Update README/AGENTS by linking to the authoritative contracts rather than
copying environment or trigger inventories. No change to labels is needed.

## Out of scope

- MCP configuration (issue #973), OIDC/VPN credentials minted by caller steps,
  runtime caller-Dockerfile builds, and network egress controls.
- Credential-scope inspection, a credential proxy, stronger isolation from a
  malicious image/setup/model, or preventing encoded deliberate exfiltration.
- Arbitrary extra Docker flags, mounts, privileged execution, and persistent services.
- Multiline/NUL environment values, explicit empty custom variables, and credentials
  stored in images or passed as public inputs.
- Changes to event triggers, agent identities, App grants, review/merge policy,
  branch protection, or enabling new production credentials as part of this design.

## Validation and delivery

Land image support independently while the transport probe runs. Logging and the
publication guard must land before enabling extra-secret injection; setup can
ship after logging and the image startup checks. Documentation follows the final
interfaces, and integrated e2e validation closes the work. Each implementation
PR updates the contract documentation it changes; the guide task owns the complete
adopter walkthrough. Do not release an intermediate secret-injection path lacking
redaction or the outgoing guard.

Unit and shell-integration tests cover parsing literal hostile-looking data,
empty/unset values including image defaults, duplicates, reserved names, provider
key isolation, masking escapes, overlapping values, JSON escaping, binary blobs,
removed-in-later-commit secrets, merge histories, scanner errors, and all actual
publication paths. Fake CLIs exercise prompts and setup ordering for all actions
and reviewer workers without model spend. Exercise redactor failures, forced
container termination, and upload suppression; assert raw files cannot enter
artifact paths. Validate isolated registry cleanup, password absence from argv
and the container, contract/kind mismatch, root rejection, empty/default options,
and setup failure preventing model startup. Keep existing portability, provider,
concurrency, push-audit, and adoption-guide contract tests passing. For `.github/`
changes run `npm ci && npm run typecheck && npm test` in `.github/scripts`, plus
the repository's workflow lint checks.

Live tests use the approved [workflow test repository](workflow-test-repository.md)
and its credential/environment boundary. Use synthetic canaries and sandbox-only
registry/package fixtures; no production package token, new App permission, or
protection bypass. If an approved fixture is unavailable, record a blocked or
inconclusive case and request the maintainer's provisioning decision. Task A
first proves exact secret composition and forwarding before broad wiring.
The final test must demonstrate a real package-manager-generated lockfile using
an injected read credential, a derived developer and reviewer image with an added
tool, private pulling, and a setup-started local service. Negative cases verify
root/version mismatch, setup failure, reserved/provider-key injection, missing
secret omission, no unselected provider keys, leak rejection before remote ref
movement, and sanitized logs/transcripts after failures and interrupted cleanup.
Cover groom and multi-reviewer forwarding explicitly. Cross-organization behavior
requires an approved separate-owner fixture, or remains an explicitly unvalidated
claim. Record source/helper/image digests, exact caller YAML, run URLs, nonsecret
presence assertions, remote SHAs before/after rejected publication, artifact
inspection results, and cleanup outcomes. No secret values belong in evidence.

Rollback disables the new options in caller stubs and reverts to the last matching
workflow/helper/image set. Keep failed-run logs sanitized during rollback. For a
confirmed leak, revoke/rotate the credential through the human owner; deleting a
file or rewriting a local commit is not credential recovery.

## Task breakdown

| Issue | Task | Dependencies |
| --- | --- | --- |
| [#974](https://github.com/mfrancza/agentic-development-workflow/issues/974) | Validate the composed-secret transport in the approved workflow sandbox; record evidence and limits. | None; parallel with [#975](https://github.com/mfrancza/agentic-development-workflow/issues/975) and [#978](https://github.com/mfrancza/agentic-development-workflow/issues/978) |
| [#975](https://github.com/mfrancza/agentic-development-workflow/issues/975) | Implement dynamic secret tracking, both-image redaction, runner finalization, and sanitized upload gating. | None; internal primitives before injection |
| [#976](https://github.com/mfrancza/agentic-development-workflow/issues/976) | Add fail-closed outgoing-history secret guards to model-owned and entrypoint-owned publication paths. | [#975](https://github.com/mfrancza/agentic-development-workflow/issues/975) |
| [#977](https://github.com/mfrancza/agentic-development-workflow/issues/977) | Wire validated opt-in environment bundles through every container reusable, review worker, launcher, and prompt context. | [#974](https://github.com/mfrancza/agentic-development-workflow/issues/974), [#975](https://github.com/mfrancza/agentic-development-workflow/issues/975), [#976](https://github.com/mfrancza/agentic-development-workflow/issues/976) |
| [#978](https://github.com/mfrancza/agentic-development-workflow/issues/978) | Add derived-image contract/kind checks, non-root assertions, isolated private pulls, and release checks. | None; parallel with [#974](https://github.com/mfrancza/agentic-development-workflow/issues/974) and [#975](https://github.com/mfrancza/agentic-development-workflow/issues/975) |
| [#979](https://github.com/mfrancza/agentic-development-workflow/issues/979) | Add once-only non-root setup after target checkout across developer and reviewer paths. | [#975](https://github.com/mfrancza/agentic-development-workflow/issues/975), [#978](https://github.com/mfrancza/agentic-development-workflow/issues/978) |
| [#980](https://github.com/mfrancza/agentic-development-workflow/issues/980) | Complete adopter documentation, caller examples, credential policy, migration, and recovery instructions. | [#977](https://github.com/mfrancza/agentic-development-workflow/issues/977), [#978](https://github.com/mfrancza/agentic-development-workflow/issues/978), [#979](https://github.com/mfrancza/agentic-development-workflow/issues/979) |
| [#981](https://github.com/mfrancza/agentic-development-workflow/issues/981) | Validate the integrated behavior end to end in approved sandboxes and publish redacted evidence. | [#974](https://github.com/mfrancza/agentic-development-workflow/issues/974), [#975](https://github.com/mfrancza/agentic-development-workflow/issues/975), [#976](https://github.com/mfrancza/agentic-development-workflow/issues/976), [#977](https://github.com/mfrancza/agentic-development-workflow/issues/977), [#978](https://github.com/mfrancza/agentic-development-workflow/issues/978), [#979](https://github.com/mfrancza/agentic-development-workflow/issues/979), [#980](https://github.com/mfrancza/agentic-development-workflow/issues/980) |

Native blocked-by relationships mirror this table. All implementation issues are
draft sub-issues of issue #951 until this design receives human review and merges.
