#!/bin/bash
set -euo pipefail

# Fail before any checkout or model execution, including direct local runs.
if [[ "$(id -u)" == 0 ]]; then
    echo "ERROR: Agent images must run as a non-root user; rebuild with USER agent." >&2
    exit 1
fi
if [[ ! -r /opt/agent/contract/version || ! -r /opt/agent/contract/kind ]] ||
   [[ -z "${AGENT_EXPECTED_CONTRACT_VERSION:-}" || "${AGENT_EXPECTED_IMAGE_KIND:-}" != "developer" ]] ||
   [[ "$(cat /opt/agent/contract/version)" != "$AGENT_EXPECTED_CONTRACT_VERSION" || "$(cat /opt/agent/contract/kind)" != "$AGENT_EXPECTED_IMAGE_KIND" ]]; then
    echo "ERROR: Image contract is missing or mismatched; use a matching workflow and rebuild the developer image." >&2
    exit 1
fi

# =============================================================================
# Developer Agent Entrypoint
# Dispatches to the appropriate action based on AGENT_ACTION.
# Each invocation is a short-lived container triggered by a GitHub event.
# =============================================================================

# Optional configuration (accept old names as a transient fallback; see #82)
AGENT_MODEL="${AGENT_MODEL:-${CLAUDE_MODEL:-sonnet}}"
AGENT_MAX_TURNS="${AGENT_MAX_TURNS:-${CLAUDE_MAX_TURNS:-100}}"
ADMIN_ASSIGNEES="${ADMIN_ASSIGNEES:-}"
CODE_REVIEWERS="${CODE_REVIEWERS:-}"
ESCALATION_ASSIGNEE="${ESCALATION_ASSIGNEE:-}"

SCRIPTS_DIR="/opt/agent"
WORK_DIR="/home/agent/work"

# Post-lock freshness logic for fix-checks.  It has no action side effects and
# is sourced so its API/state-machine behaviour is directly testable.
source "${SCRIPTS_DIR}/lib/fix-checks-guard.sh"

# Pre-commit checks backstop: runs the configured check command when a push
# would touch .github/.  Fail-open — does not abort the caller on backstop
# errors.  Requires log() (defined below) and the standard env vars
# (WORK_DIR, GITHUB_REPO, GH_TOKEN).
source "${SCRIPTS_DIR}/lib/pre-commit-checks.sh"
source "${SCRIPTS_DIR}/lib/branch-push.sh"
source "${SCRIPTS_DIR}/lib/model-push-guard.sh"
source "${SCRIPTS_DIR}/lib/reply-only-rereview.sh"

# -----------------------------------------------------------------------------
# Helpers
# -----------------------------------------------------------------------------

log() {
    echo "[agent] $(date -Iseconds) $*"
}

source "${SCRIPTS_DIR}/expand_team_refs.sh"

resolve_provider() {
    local model="$1"
    # NOTE: This function is duplicated in docker/reviewer/entrypoint.sh
    # (reviewer image). Keep both in sync when adding a model. Per design
    # decision 2 in docs/design/multi-provider-models.md, if a third image
    # ever requires it, promote to a shared lib COPYed into both images.
    case "$model" in
        # Anthropic — top-level aliases (Claude Code CLI resolves to the latest
        # snapshot of each series) plus every model ID that begins with the
        # stable `claude-` namespace. This covers current dateless fixed IDs
        # (e.g. `claude-sonnet-5-5`) and legacy dated snapshots alike. See
        # docs/design/anthropic-model-labels.md for the rationale — the
        # explicit-allowlist trade-off from docs/design/multi-provider-models.md
        # is inverted here because the Anthropic model list grows every quarter
        # and the `claude-*` prefix is a stable, namespace-scoped guard.
        sonnet|opus|haiku|claude-*)
            echo "anthropic"
            ;;
        gpt-6-astra|gpt-5.6-sol|gpt-5.6-terra|gpt-5.6-luna|gpt-6.1-sol|gpt-6.1-terra|gpt-6-luna)
            echo "openai"
            ;;
        # xAI Grok models — ground truth is the `model:grok-*` label set in
        # terraform/main.tf (Decision 5 of docs/design/grok-build-cli.md).
        # Keep this list identical to the xai arm in docker/reviewer/entrypoint.sh
        # and to the Terraform label set; add new models to all three in the same PR.
        grok-4.20-0309-non-reasoning|grok-4.20-0309-reasoning|grok-4.20-multi-agent-0309|grok-4.3|grok-4.5|grok-4.6|grok-build-0.1|grok-4.7)
            echo "xai"
            ;;
        *)
            log "ERROR: Unknown model '${model}'. Anthropic models must be one of the aliases 'sonnet', 'opus', 'haiku', or a model ID beginning with 'claude-' (e.g. 'claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-1'). Other supported values: gpt-6-astra, gpt-5.6-sol, gpt-5.6-terra, gpt-5.6-luna, gpt-6.1-sol, gpt-6.1-terra, gpt-6-luna, grok-4.20-0309-non-reasoning, grok-4.20-0309-reasoning, grok-4.20-multi-agent-0309, grok-4.3, grok-4.5, grok-4.6, grok-build-0.1, grok-4.7" >&2
            exit 1
            ;;
    esac
}

run_anthropic() {
    local prompt_file="$1"
    shift
    local user_prompt="$*"

    printf '%s\n' "$user_prompt" | claude --print \
        --dangerously-skip-permissions \
        --model "$AGENT_MODEL" \
        --max-turns "$AGENT_MAX_TURNS" \
        --system-prompt-file "${SCRIPTS_DIR}/prompts/${prompt_file}"
}

run_openai() {
    local prompt_file="$1"
    shift
    local user_prompt="$*"

    local system_prompt combined
    system_prompt="$(cat "${SCRIPTS_DIR}/prompts/${prompt_file}")"
    # Codex exec has no --system-prompt flag; prepend the per-action system
    # prompt to the task prompt with a clear separator.
    combined="${system_prompt}

---

${user_prompt}"

    # --sandbox danger-full-access: the outer agent container is the trust
    # boundary (Decision 1 of docs/design/inner-sandbox-posture.md). Codex's
    # workspace-write sandbox enforces confinement via Linux user namespaces
    # (clone(CLONE_NEWUSER)/unshare), which the outer docker run seccomp
    # default blocks; the run therefore fails closed before doing any work.
    # danger-full-access is Codex v0.146.0's documented no-sandbox mode.
    # The alarming name is intentional: a future maintainer who encounters it
    # will search for why, find Decision 3 of docs/design/inner-sandbox-posture.md,
    # and understand the trade-off. See that document for the full rationale.
    printf '%s\n' "$combined" | codex exec \
        --model "$AGENT_MODEL" \
        --sandbox danger-full-access \
        -
}

run_xai() {
    local prompt_file="$1"
    shift
    local user_prompt="$*"

    local system_prompt combined
    system_prompt="$(cat "${SCRIPTS_DIR}/prompts/${prompt_file}")"
    # Grok Build CLI's headless mode (-p/--single) takes the prompt as a
    # positional string argument; there is no stdin-via-dash sigil (verified
    # against `grok --help` at CLI v1.0.13 — see PR description). Prepend
    # the per-action system prompt to the task prompt with the same `---`
    # separator convention used by run_openai(). See
    # docs/design/grok-build-cli.md Decision 3.
    combined="${system_prompt}

---

${user_prompt}"

    # `grok -p` / `grok --single` is the headless / scripting mode (verified
    # against `grok --help` at CLI v1.0.13 — see PR description for the
    # exact help excerpt).
    # --model selects the specific Grok model (short form -m also accepted).
    # No --sandbox flag: the outer agent container is the trust boundary
    # (Decision 1 of docs/design/inner-sandbox-posture.md). The grok
    # --sandbox workspace profile delegates to bubblewrap (bwrap), which
    # requires unprivileged user-namespace creation — a syscall class blocked
    # by the outer docker run seccomp default. Omitting the flag leaves grok
    # in its default no-sandbox posture (verified: no --sandbox equivalent of
    # "none" exists in grok v1.0.13's flag surface). See Decision 2 of
    # docs/design/inner-sandbox-posture.md. The reviewer image's run_xai()
    # applies the same omission and is the mirroring reference.
    # --always-approve auto-approves tool executions (equivalent to Claude
    # Code's --dangerously-skip-permissions); required for unattended CI runs.
    # --max-turns passes AGENT_MAX_TURNS through to the CLI's built-in turn
    # cap (the pinned v1.0.13 release exposes --max-turns <N>; see PR
    # description). This matches the best-effort policy stated in
    # docs/design/grok-build-cli.md Decision 3.
    # --no-auto-update suppresses background update-check network calls in CI.
    # XAI_API_KEY is read directly from the environment — no grok login step
    # needed (shape a; see docs/design/grok-build-cli.md Decision 4 and the
    # PR description for the verified authentication details).
    grok -p "$combined" \
        --model "$AGENT_MODEL" \
        --always-approve \
        --max-turns "$AGENT_MAX_TURNS" \
        --no-auto-update
}

run_agent() {
    local prompt_file="$1"
    shift

    case "$AGENT_PROVIDER" in
        anthropic)
            run_anthropic "$prompt_file" "$@"
            ;;
        openai)
            run_openai "$prompt_file" "$@"
            ;;
        xai)
            run_xai "$prompt_file" "$@"
            ;;
        *)
            log "ERROR: Unknown provider '${AGENT_PROVIDER}'" >&2
            exit 1
            ;;
    esac
}

setup_repo() {
    git config --global user.name "claude-dev-agent[bot]"
    git config --global user.email "claude-dev-agent[bot]@users.noreply.github.com"

    # Set up credential handling before any git operations
    export GIT_ASKPASS="${SCRIPTS_DIR}/git-askpass.sh"
    export GIT_TERMINAL_PROMPT=0

    log "Cloning ${GITHUB_REPO}"
    rm -rf "$WORK_DIR"
    gh repo clone "$GITHUB_REPO" "$WORK_DIR"
    cd "$WORK_DIR"
}

# inject_authored_by_marker <pr_number>
#
# Stamps the current PR body with a machine-generated HTML-comment marker that
# records the authoring model, enabling downstream tooling to discover it at
# review time without relying on agent compliance.  The function is idempotent:
# any existing <!-- authored-by-model: … --> line is stripped before the new
# one is prepended, so repeated calls on the same PR are safe.
inject_authored_by_marker() {
    local pr_number="$1"

    log "Injecting authored-by-model marker into PR #${pr_number} (model: ${AGENT_MODEL})"

    local current_body stripped_body new_body tmpfile

    # Fetch the current PR body; .body may be null on a brand-new PR, so coerce
    # to an empty string to keep subsequent processing safe.
    current_body="$(gh pr view "$pr_number" --repo "$GITHUB_REPO" --json body --jq '.body // ""')"

    # Strip any existing authored-by-model marker lines so the injection is
    # idempotent across re-runs of the same action.
    # Pattern mirrors the JS regex /<!--\s*authored-by-model:\s*[^\s>]+\s*-->\n?/gi.
    stripped_body="$(printf '%s\n' "$current_body" | sed -E '/<!--[[:space:]]*authored-by-model:[[:space:]]*[^[:space:]>]+[[:space:]]*-->/d')"

    # Prepend the marker on its own line at the very top of the PR body.
    new_body="<!-- authored-by-model: ${AGENT_MODEL} -->
${stripped_body}"

    # Write via --body-file to avoid shell-escaping pitfalls with large PR bodies.
    tmpfile="$(mktemp)"
    printf '%s' "$new_body" > "$tmpfile"
    gh pr edit "$pr_number" --repo "$GITHUB_REPO" --body-file "$tmpfile"
    rm -f "$tmpfile"

    log "authored-by-model marker written to PR #${pr_number} (model: ${AGENT_MODEL})"
}

# check_pr_readiness_and_promote <pr_number>
#
# Implements the three-state PR-readiness check (Decision 1 of
# docs/design/auto-review-marker-race.md):
#   1. isDraft == true  → inject the authored-by-model marker + flip the PR to
#      ready-for-review (normal path).
#   2. isDraft == false AND the authoritative marker ('<!-- authored-by-model: <AGENT_MODEL> -->')
#      is already present in the PR body → partial-run recovery: a prior run completed
#      inject + flip; skip both and log a recovery message.
#   3. isDraft == false AND the marker is absent or does not match the configured model
#      → compliance failure: the agent opened a non-draft PR or promoted it before the
#      entrypoint ran; fail loudly (exit 1) with recovery instructions.
check_pr_readiness_and_promote() {
    local pr_number="$1"
    local is_draft pr_body authoritative_marker

    is_draft="$(gh pr view "$pr_number" --repo "$GITHUB_REPO" --json isDraft --jq '.isDraft')"
    authoritative_marker="<!-- authored-by-model: ${AGENT_MODEL} -->"

    if [ "$is_draft" = "true" ]; then
        # Branch 1: normal path — inject the marker and flip to ready-for-review.
        inject_authored_by_marker "$pr_number"
        log "Flipping PR #${pr_number} to ready-for-review"
        gh pr ready "$pr_number" --repo "$GITHUB_REPO"
        log "PR #${pr_number} is now ready-for-review"
    else
        # PR is not a draft — check whether the authoritative marker is present.
        pr_body="$(gh pr view "$pr_number" --repo "$GITHUB_REPO" --json body --jq '.body // ""')"
        if printf '%s\n' "$pr_body" | grep -qF "$authoritative_marker"; then
            # Branch 2: partial-run recovery — the authoritative marker is present and the
            # PR is already ready-for-review. A prior run successfully completed inject + flip;
            # only downstream steps may remain. Skip injection and flip.
            log "PR #${pr_number} is already ready-for-review with the authoritative marker — partial-run recovery: skipping injection and flip"
        else
            # Branch 3: compliance failure — the agent opened a non-draft PR, called
            # 'gh pr ready' before the entrypoint ran, or wrote its own authored-by-model
            # marker. Fail loudly so the operator can recover.
            log "ERROR: PR #${pr_number} is not a draft and does not contain the authoritative marker '${authoritative_marker}'"
            log "ERROR: The agent may have opened a non-draft PR, promoted it to ready-for-review before the entrypoint ran, or written its own authored-by-model marker."
            log "ERROR: Recovery: convert the PR back to draft with 'gh pr draft ${pr_number} --repo ${GITHUB_REPO}', then re-run the action."
            exit 1
        fi
    fi
}

# agent_escalated_issue <since>
#
# Returns 0 when the agent escalated issue $GITHUB_ISSUE_NUMBER to a human
# during this run instead of opening a PR: the issue carries `human-required`
# and has a comment posted at or after <since> (ISO-8601 UTC). The implement
# and design prompts require both when escalating, so either signal alone is
# not enough. API errors count as "not escalated" so the caller fails loudly.
agent_escalated_issue() {
    local since="$1" has_label new_comments

    has_label="$(gh issue view "$GITHUB_ISSUE_NUMBER" --repo "$GITHUB_REPO" --json labels \
        --jq '[.labels[].name] | any(. == "human-required")' 2>/dev/null)" || return 1
    [ "$has_label" = "true" ] || return 1

    new_comments="$(gh api --paginate "repos/${GITHUB_REPO}/issues/${GITHUB_ISSUE_NUMBER}/comments?since=${since}" \
        --jq '.[].id' 2>/dev/null)" || return 1
    [ -n "$new_comments" ]
}

# -----------------------------------------------------------------------------
# Log capture (docs/design/agent-container-logs.md, decisions 3 & 4)
# Installed before the preamble so env-validation errors are captured too.
# -----------------------------------------------------------------------------

mkdir -p /home/agent/logs

# Save original stderr to fd 3, then wire both stdout and stderr through tee
# so every line lands in the bind-mounted log file AND on the workflow log.
exec 3>&2
exec > >(tee -a /home/agent/logs/container.log) 2>&1

_log_capture_exit() {
    # 1. Emit any final messages before closing the fds — once stdout is
    #    closed, further echo/log calls no longer appear in container.log.
    log "Container exiting — harvesting session files and redacting secrets"

    # 2. Signal EOF to tee by closing both fds that write into its stdin pipe.
    #    stdout must be closed before restoring stderr; leaving either fd open
    #    keeps the pipe open and tee will never see EOF, causing wait to hang.
    #    Re-open stdout to /dev/null after closing so that child processes
    #    (find, sed) have a valid fd and do not emit "bad file descriptor" on exit.
    exec >&-          # close stdout — signals EOF on the pipe to tee
    exec 1>/dev/null  # reopen stdout to /dev/null for subsequent child processes
    exec 2>&3         # restore stderr to the saved original (fd 3)
    exec 3>&-         # close the saved fd

    # 3. Block until the tee subprocess has flushed everything to container.log.
    wait

    # 4. Copy Claude session files into the log directory.  Non-fatal if the
    #    projects directory does not exist (a run that never invoked Claude has
    #    no ~/.claude/projects/).
    mkdir -p /home/agent/logs/session
    cp -a ~/.claude/projects/. /home/agent/logs/session/ 2>/dev/null || true

    # 5. Redact secret values before the workflow reads the bind-mount.
    #    Skip redaction for any variable that is empty — an empty sed pattern
    #    matches every character boundary and corrupts files.
    #    Two-pass BRE escaping: first escape . ^ $ * \ /, then [ separately
    #    ([ cannot appear inside its own bracket expression in a single pass).
    if [ -n "${GH_TOKEN:-}" ]; then
        _escaped_token=$(printf '%s\n' "${GH_TOKEN}" | sed 's/[.^$*\\/]/\\&/g; s/\[/\\[/g')
        find /home/agent/logs -type f \
            -exec sed -i "s/${_escaped_token}/***REDACTED-GH_TOKEN***/g" {} +
    fi
    if [ -n "${ANTHROPIC_API_KEY:-}" ]; then
        _escaped_key=$(printf '%s\n' "${ANTHROPIC_API_KEY}" | sed 's/[.^$*\\/]/\\&/g; s/\[/\\[/g')
        find /home/agent/logs -type f \
            -exec sed -i "s/${_escaped_key}/***REDACTED-ANTHROPIC_API_KEY***/g" {} +
    fi
    if [ -n "${OPENAI_API_KEY:-}" ]; then
        _escaped_openai=$(printf '%s\n' "${OPENAI_API_KEY}" | sed 's/[.^$*\\/]/\\&/g; s/\[/\\[/g')
        find /home/agent/logs -type f \
            -exec sed -i "s/${_escaped_openai}/***REDACTED-OPENAI_API_KEY***/g" {} +
    fi
    if [ -n "${XAI_API_KEY:-}" ]; then
        _escaped_xai=$(printf '%s\n' "${XAI_API_KEY}" | sed 's/[.^$*\\/]/\\&/g; s/\[/\\[/g')
        find /home/agent/logs -type f \
            -exec sed -i "s/${_escaped_xai}/***REDACTED-XAI_API_KEY***/g" {} +
    fi
    if [ -n "${ALLOWLIST_RESOLVER_TOKEN:-}" ]; then
        _escaped_resolver=$(printf '%s\n' "${ALLOWLIST_RESOLVER_TOKEN}" | sed 's/[.^$*\\/]/\\&/g; s/\[/\\[/g')
        find /home/agent/logs -type f \
            -exec sed -i "s/${_escaped_resolver}/***REDACTED-ALLOWLIST_RESOLVER_TOKEN***/g" {} +
    fi
}
# Save the exit code before the trap runs so the container exits with the
# original code even after the trap body executes additional commands.
trap '_exit_code=$?; _log_capture_exit || true; exit $_exit_code' EXIT

# -----------------------------------------------------------------------------
# Preamble: resolve provider and validate credentials/required vars
# (before any gh call, clone, or Claude invocation)
# -----------------------------------------------------------------------------

# 1. Resolve the provider from AGENT_MODEL; unknown model → fail loud
AGENT_PROVIDER="$(resolve_provider "$AGENT_MODEL")"
export -n AGENT_PROVIDER  # keep script-local; unexport in case it was inherited from the environment

# 2. Validate the selected provider's API key
case "$AGENT_PROVIDER" in
    anthropic)
        : "${ANTHROPIC_API_KEY:?ANTHROPIC_API_KEY is required}"
        ;;
    openai)
        : "${OPENAI_API_KEY:?OPENAI_API_KEY is required}"
        # Codex CLI does not read OPENAI_API_KEY from the environment; it
        # authenticates from ~/.codex/auth.json, which this login writes
        # (issue #227 — without it every request goes out with no
        # Authorization header and fails 401).
        printenv OPENAI_API_KEY | codex login --with-api-key
        ;;
    xai)
        : "${XAI_API_KEY:?XAI_API_KEY is required}"
        # Grok Build CLI v1.0.13 reads XAI_API_KEY directly from the
        # environment (shape a — bare env-var; verified against `grok --help`
        # at the pinned release — see PR description). No grok login step
        # needed: the CLI uses XAI_API_KEY as the auth fallback when no
        # session token is active. See docs/design/grok-build-cli.md Decision 4.
        command -v grok >/dev/null 2>&1 || { log "ERROR: grok binary not found on PATH — image build is broken"; exit 1; }
        ;;
esac

# 3. Validate remaining required vars
: "${GH_TOKEN:?GH_TOKEN is required}"
: "${GITHUB_REPO:?GITHUB_REPO is required}"
: "${AGENT_ACTION:?AGENT_ACTION is required (implement|fix-checks|respond-review|fix-deployment|groom|design|resolve-conflicts)}"

export GH_TOKEN

# 4. Log the resolved configuration (model names are not secrets; this makes
#    every run self-documenting and enables cost attribution and validation)
log "Model: ${AGENT_MODEL} (provider: ${AGENT_PROVIDER}, max turns: ${AGENT_MAX_TURNS})"

# -----------------------------------------------------------------------------
# Actions
# -----------------------------------------------------------------------------

# action_implement
#
# Fetches GITHUB_ISSUE_NUMBER, creates the agent/issue-N branch, runs Claude on
# the implement.md prompt to write and push a solution, then verifies the agent
# opened a draft PR, runs the pre-commit-checks backstop, and calls
# check_pr_readiness_and_promote to inject the authored-by-model marker and flip
# the PR to ready-for-review.
#
# Pre-commit checks backstop: pre_commit_checks_run is called after PR_NUMBER is
# resolved from the PR URL (Claude pushes the branch and creates the PR
# internally, so the check runs after the push — the diff window
# HEAD_BEFORE_CLAUDE..HEAD still covers Claude's commits).
action_implement() {
    : "${GITHUB_ISSUE_NUMBER:?GITHUB_ISSUE_NUMBER is required for implement}"

    log "Fetching issue #${GITHUB_ISSUE_NUMBER}"
    ISSUE_JSON="$(gh issue view "$GITHUB_ISSUE_NUMBER" --repo "$GITHUB_REPO" --json title,body,labels)"
    ISSUE_TITLE="$(echo "$ISSUE_JSON" | jq -r '.title')"
    ISSUE_BODY="$(echo "$ISSUE_JSON" | jq -r '.body')"

    # Skip issues labeled 'draft' — they are awaiting design-PR merge.
    # Guard runs before setup_repo to avoid an unnecessary clone for skipped issues.
    if echo "$ISSUE_JSON" | jq -e '[.labels[].name] | any(. == "draft")' > /dev/null; then
        log "Issue #${GITHUB_ISSUE_NUMBER} is labeled 'draft' — skipping until design PR merges"
        return 0
    fi

    BRANCH_NAME="agent/issue-${GITHUB_ISSUE_NUMBER}"
    # Query by branch name only (owner:branch is treated as a literal name by
    # gh and never matches).  Use a jq filter on headRepositoryOwner to exclude
    # PRs from forks with the same branch name.
    OWNER="${GITHUB_REPO%%/*}"

    # Pre-run check: if a draft open PR already exists for this branch (e.g. operator
    # converted it back from ready-for-review for a partial-run recovery), skip the agent
    # run and proceed directly to the three-state readiness check to avoid a redundant
    # model session (Decision 1 of docs/design/auto-review-marker-race.md).
    EXISTING_DRAFT_PR_URL="$(gh pr list --repo "$GITHUB_REPO" --head "$BRANCH_NAME" --state open \
        --json url,isDraft,headRepositoryOwner \
        --jq "[.[] | select(.headRepositoryOwner.login == \"$OWNER\" and .isDraft == true)][0].url // empty")"

    setup_repo

    if [ -n "$EXISTING_DRAFT_PR_URL" ]; then
        log "Existing draft PR found for ${BRANCH_NAME}: ${EXISTING_DRAFT_PR_URL} — skipping agent run; proceeding to marker injection and PR promotion"
        PR_NUMBER="${EXISTING_DRAFT_PR_URL##*/}"
        check_pr_readiness_and_promote "$PR_NUMBER"
        return 0
    fi

    log "Creating branch ${BRANCH_NAME}"
    git checkout -b "$BRANCH_NAME"

    HEAD_BEFORE_CLAUDE="$(git rev-parse HEAD)"
    AGENT_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    log "Running Claude to implement solution"
    run_agent "implement.md" \
        "Implement a solution for this GitHub issue.

Repository: ${GITHUB_REPO}
Issue #${GITHUB_ISSUE_NUMBER}: ${ISSUE_TITLE}
Branch: ${BRANCH_NAME}

${ISSUE_BODY}

CODE_REVIEWERS: ${CODE_REVIEWERS}"

    log "Verifying PR was opened for ${BRANCH_NAME}"
    PR_URL="$(gh pr list --repo "$GITHUB_REPO" --head "$BRANCH_NAME" --state open \
        --json url,headRepositoryOwner \
        --jq "[.[] | select(.headRepositoryOwner.login == \"$OWNER\")][0].url // empty")"
    if [ -z "$PR_URL" ]; then
        if agent_escalated_issue "$AGENT_STARTED_AT"; then
            log "No PR opened: agent escalated issue #${GITHUB_ISSUE_NUMBER} to a human (human-required + comment) — finishing without a PR"
            return 0
        fi
        log "ERROR: no open PR found for ${BRANCH_NAME} (owner: ${OWNER}) and issue #${GITHUB_ISSUE_NUMBER} was not escalated — agent did not complete the issue→PR flow"
        exit 1
    fi
    log "Verified PR: ${PR_URL}"

    PR_NUMBER="${PR_URL##*/}"
    pre_commit_checks_run "$HEAD_BEFORE_CLAUDE" "$PR_NUMBER"
    check_pr_readiness_and_promote "$PR_NUMBER"
}

# action_fix_checks
#
# Checks out GITHUB_PR_NUMBER, runs the fix_checks_should_run staleness guard,
# fetches CI failure details, and runs Claude on the respond-to-checks.md prompt
# to address the failures.  Pushes the updated branch after Claude exits.
#
# Pre-commit checks backstop: pre_commit_checks_run is called after Claude exits
# and before git push, using the existing GITHUB_PR_NUMBER.  The push proceeds
# regardless of backstop outcome (fail-open per Decision 3).
action_fix_checks() {
    : "${GITHUB_PR_NUMBER:?GITHUB_PR_NUMBER is required for fix-checks}"

    setup_repo

    log "Checking out PR #${GITHUB_PR_NUMBER}"
    gh pr checkout "$GITHUB_PR_NUMBER" --repo "$GITHUB_REPO"
    BRANCH_NAME="$(git rev-parse --abbrev-ref HEAD)"

    if ! fix_checks_should_run; then
        return 0
    fi

    log "Fetching check failure details"
    FAILURE_DETAILS="$(gh pr checks "$GITHUB_PR_NUMBER" --repo "$GITHUB_REPO" 2>/dev/null || echo "No details available")"

    HEAD_BEFORE_CLAUDE="$(git rev-parse HEAD)"

    log "Running Claude to fix check failures"
    run_agent_without_push "respond-to-checks.md" \
        "The following CI checks failed on PR #${GITHUB_PR_NUMBER}:

${FAILURE_DETAILS}

Fix the issues and commit the changes locally. Do not push; the entrypoint publishes after the session." || return 1

    pre_commit_checks_run "$HEAD_BEFORE_CLAUDE" "$GITHUB_PR_NUMBER"

    log "Pushing fixes"
    git push origin "$BRANCH_NAME"

    inject_authored_by_marker "$GITHUB_PR_NUMBER"
}

# action_respond_review
#
# Checks out GITHUB_PR_NUMBER, gathers reviews and inline/issue comments, and
# runs Claude on the respond-to-review.md prompt to address outstanding feedback.
# After Claude exits, pushes the updated branch (fast-forward or
# --force-with-lease) when HEAD changed, and requests re-review from all
# previously assigned reviewers.
#
# Pre-commit checks backstop: pre_commit_checks_run is called after Claude exits
# and before the push decision, using the existing GITHUB_PR_NUMBER.  The push
# proceeds regardless of backstop outcome (fail-open per Decision 3).
action_respond_review() {
    : "${GITHUB_PR_NUMBER:?GITHUB_PR_NUMBER is required for respond-review}"

    setup_repo

    log "Checking out PR #${GITHUB_PR_NUMBER}"
    gh pr checkout "$GITHUB_PR_NUMBER" --repo "$GITHUB_REPO"
    BRANCH_NAME="$(git rev-parse --abbrev-ref HEAD)"

    local checkout_sha remote_ref remote_sha
    checkout_sha="$(git rev-parse --verify 'HEAD^{commit}')" || return 1
    remote_ref="refs/remotes/origin/${BRANCH_NAME}"
    if ! git fetch --no-tags origin "+refs/heads/${BRANCH_NAME}:${remote_ref}"; then
        branch_push_review_failure "initial fetch failed; model not invoked" "$BRANCH_NAME" "$checkout_sha" "unavailable" "$checkout_sha" || return 1
    fi
    if ! remote_sha="$(git rev-parse --verify --end-of-options "${remote_ref}^{commit}" 2>/dev/null)"; then
        branch_push_review_failure "cannot resolve initial remote commit; model not invoked" "$BRANCH_NAME" "$checkout_sha" "unavailable" "$checkout_sha" || return 1
    fi
    local -r REMOTE_AT_START="$remote_sha"
    if [[ "$checkout_sha" != "$REMOTE_AT_START" ]]; then
        branch_push_review_failure "checkout differs from initial remote; model not invoked" "$BRANCH_NAME" "$checkout_sha" "$REMOTE_AT_START" "$checkout_sha" || return 1
    fi

    log "Resolving merge-base against the PR's base branch"
    BASE_REF="$(gh pr view "$GITHUB_PR_NUMBER" --repo "$GITHUB_REPO" --json baseRefName --jq '.baseRefName')"
    git fetch origin "$BASE_REF"
    BASE_SHA="$(git merge-base "origin/${BASE_REF}" HEAD)"
    COMMITS_SINCE_BASE="$(git log --pretty='format:%h %s' "${BASE_SHA}..HEAD")"

    log "Fetching reviews and comments (IDs preserved for replies)"
    REVIEWS_JSON="$(gh api --paginate "repos/${GITHUB_REPO}/pulls/${GITHUB_PR_NUMBER}/reviews" --jq '[.[] | {id, user: .user.login, state, body, submitted_at}]')"
    INLINE_COMMENTS_JSON="$(gh api --paginate "repos/${GITHUB_REPO}/pulls/${GITHUB_PR_NUMBER}/comments" --jq '[.[] | {id, in_reply_to_id, pull_request_review_id, user: .user.login, path, line, body, created_at}]')"
    ISSUE_COMMENTS_JSON="$(gh api --paginate "repos/${GITHUB_REPO}/issues/${GITHUB_PR_NUMBER}/comments" --jq '[.[] | {id, user: .user.login, body, created_at}]')"

    # Capture HEAD before Claude runs so we can detect whether HEAD changed
    # (new commits, amends, rebases, or any other history rewrite) — we only
    # re-request review when the agent actually changed the branch tip.
    HEAD_BEFORE_CLAUDE="$(git rev-parse HEAD)"

    local reply_dir reply_snapshot_ok=false
    reply_dir="$(mktemp -d)"
    if reply_review_snapshot "$reply_dir/snapshot"; then reply_snapshot_ok=true; fi

    log "Running Claude to address review feedback"
    run_agent_without_push "respond-to-review.md" \
        "Address review feedback on PR #${GITHUB_PR_NUMBER} in ${GITHUB_REPO}.

Branch: ${BRANCH_NAME}
Base ref: ${BASE_REF}
Base SHA (merge-base): ${BASE_SHA}

Commits already on this branch since base:
${COMMITS_SINCE_BASE}

Reviews (top-level review submissions):
${REVIEWS_JSON}

Inline review comments (each has an \`id\` for replying):
${INLINE_COMMENTS_JSON}

PR conversation comments:
${ISSUE_COMMENTS_JSON}" || { rm -rf "$reply_dir"; return 1; }

    pre_commit_checks_run "$HEAD_BEFORE_CLAUDE" "$GITHUB_PR_NUMBER"

    HEAD_AFTER_CLAUDE="$(git rev-parse HEAD)"
    if [ "$HEAD_BEFORE_CLAUDE" = "$HEAD_AFTER_CLAUDE" ]; then
        log "HEAD unchanged; skipping push and re-review request"
    else
        log "HEAD changed; publishing branch"
        branch_push_review "$BRANCH_NAME" "$REMOTE_AT_START" || return 1
        request_rereview "$GITHUB_PR_NUMBER"
    fi

    inject_authored_by_marker "$GITHUB_PR_NUMBER"
    if [[ "$HEAD_BEFORE_CLAUDE" == "$HEAD_AFTER_CLAUDE" && "$reply_snapshot_ok" == true ]]; then
        reply_review_request "$reply_dir/snapshot" "$checkout_sha"
    fi
    rm -rf "$reply_dir"
}

# Re-request review from every user and team currently assigned as a reviewer
# on the PR. "Currently assigned" is the union of:
#   - reviewers with a pending request (GitHub's `requested_reviewers` endpoint)
#   - reviewers who have already submitted a review (from `reviews`)
# GitHub removes a user from `requested_reviewers` once they submit a review, so
# both sources are needed to cover reviewers who already responded to an earlier
# round. Re-requesting a currently-pending reviewer is a harmless no-op.
#
# The PR author is excluded (an app cannot request a review from itself), and
# any error from the GitHub API is logged but does not fail the run — the code
# and replies have already been pushed at this point, so a failed re-review
# request should not mask the successful work.
request_rereview() {
    local pr_number="$1"

    log "Detected HEAD change; requesting re-review from all currently assigned reviewers on PR #${pr_number}"

    local pr_author_login auth_login pending_json reviewer_logins users_json teams_json
    pr_author_login="$(gh api "repos/${GITHUB_REPO}/pulls/${pr_number}" --jq '.user.login' 2>/dev/null || echo "")"
    auth_login="$(gh api user --jq '.login' 2>/dev/null || echo "")"

    pending_json="$(gh api "repos/${GITHUB_REPO}/pulls/${pr_number}/requested_reviewers" 2>/dev/null)" || pending_json='{"users":[],"teams":[]}'
    # Fetch only the reviewer logins, never the full review objects: on a PR
    # with many reviews the bodies exceed the kernel's 128 KiB per-argument
    # limit, and passing them via --argjson failed jq with "Argument list too
    # long" (exit 126). Logins are fed to jq on stdin, which has no size limit.
    reviewer_logins="$(gh api --paginate "repos/${GITHUB_REPO}/pulls/${pr_number}/reviews" --jq '.[].user.login' 2>/dev/null)" || reviewer_logins=''

    users_json="$( { jq -r '(.users // [])[].login' <<<"$pending_json"; printf '%s\n' "$reviewer_logins"; } \
        | jq -Rnc \
            --arg pr_author "$pr_author_login" \
            --arg auth_user "$auth_login" \
            '[inputs | select(. != "" and . != $pr_author and . != $auth_user)] | unique')" || users_json='[]'
    teams_json="$(jq -c '(.teams // []) | map(.slug) | unique' <<<"$pending_json")" || teams_json='[]'

    local user_count team_count
    user_count="$(echo "$users_json" | jq 'length')"
    team_count="$(echo "$teams_json" | jq 'length')"

    if [ "$user_count" -eq 0 ] && [ "$team_count" -eq 0 ]; then
        log "No prior reviewers found; nothing to re-request"
        return 0
    fi

    log "Re-requesting review from users=${users_json} teams=${teams_json}"
    local payload
    payload="$(jq -nc --argjson reviewers "$users_json" --argjson team_reviewers "$teams_json" \
        '{reviewers: $reviewers, team_reviewers: $team_reviewers}')"
    if ! echo "$payload" | gh api -X POST "repos/${GITHUB_REPO}/pulls/${pr_number}/requested_reviewers" --input -; then
        log "WARNING: failed to request re-review; continuing"
    fi
}

# action_fix_deployment
#
# Creates an agent/fix-deploy-issue-N branch, runs Claude on the
# fix-deployment.md prompt to diagnose and fix the deployment failure, pushes
# the branch, opens a draft PR via gh pr create, and flips it to
# ready-for-review.
#
# Pre-commit checks backstop: pre_commit_checks_run is called after gh pr create
# resolves FIX_PR_NUMBER (so the failure comment targets a real PR) and before
# inject_authored_by_marker.  The push always proceeds regardless of backstop
# outcome (fail-open per Decision 3).
action_fix_deployment() {
    : "${GITHUB_RUN_ID:?GITHUB_RUN_ID is required for fix-deployment}"
    : "${GITHUB_ISSUE_NUMBER:?GITHUB_ISSUE_NUMBER is required for fix-deployment}"

    setup_repo

    log "Fetching failed deployment logs"
    LOGS="$(gh run view "$GITHUB_RUN_ID" --repo "$GITHUB_REPO" --log-failed 2>/dev/null || echo "Could not retrieve logs")"

    FIX_BRANCH="agent/fix-deploy-issue-${GITHUB_ISSUE_NUMBER}"
    log "Creating fix branch ${FIX_BRANCH}"
    git checkout -b "$FIX_BRANCH"

    HEAD_BEFORE_CLAUDE="$(git rev-parse HEAD)"
    log "Running Claude to fix deployment"
    run_agent "fix-deployment.md" \
        "Deployment failed on main for issue #${GITHUB_ISSUE_NUMBER}.

Workflow run: ${GITHUB_RUN_ID}
Failed logs:
${LOGS}

Diagnose and fix the deployment failure."

    log "Pushing fix branch"
    git push origin "$FIX_BRANCH"

    FIX_PR_URL="$(gh pr create \
        --repo "$GITHUB_REPO" \
        --head "$FIX_BRANCH" \
        --draft \
        --title "Fix deployment failure for issue #${GITHUB_ISSUE_NUMBER}" \
        --body "Automated fix for deployment failure.

Related issue: #${GITHUB_ISSUE_NUMBER}")"

    log "Created deployment fix PR: ${FIX_PR_URL}"
    FIX_PR_NUMBER="${FIX_PR_URL##*/}"
    pre_commit_checks_run "$HEAD_BEFORE_CLAUDE" "$FIX_PR_NUMBER"
    inject_authored_by_marker "$FIX_PR_NUMBER"
    log "Flipping fix-deployment PR #${FIX_PR_NUMBER} to ready-for-review"
    gh pr ready "$FIX_PR_NUMBER" --repo "$GITHUB_REPO"
    log "Fix-deployment PR #${FIX_PR_NUMBER} is now ready-for-review"
}


action_design() {
    : "${GITHUB_ISSUE_NUMBER:?GITHUB_ISSUE_NUMBER is required for design}"

    BRANCH_NAME="design/issue-${GITHUB_ISSUE_NUMBER}"

    # Preflight: check for an existing open PR on this branch and apply the three-state
    # PR-readiness check (Decision 1 of docs/design/auto-review-marker-race.md).
    # This replaces the previous simple early-return for any open PR.
    # Branch name is load-bearing — the un-draft job parses it — so never deviate.
    OWNER="${GITHUB_REPO%%/*}"
    EXISTING_PR_JSON="$(gh pr list --repo "$GITHUB_REPO" --head "$BRANCH_NAME" --state open \
        --json url,isDraft,headRepositoryOwner \
        --jq "[.[] | select(.headRepositoryOwner.login == \"$OWNER\")][0] // empty")"
    if [ -n "$EXISTING_PR_JSON" ]; then
        EXISTING_PR_URL="$(echo "$EXISTING_PR_JSON" | jq -r '.url // empty')"
        EXISTING_PR_IS_DRAFT="$(echo "$EXISTING_PR_JSON" | jq -r '.isDraft')"
        EXISTING_PR_NUMBER="${EXISTING_PR_URL##*/}"
        if [ "$EXISTING_PR_IS_DRAFT" = "false" ]; then
            log "Non-draft PR #${EXISTING_PR_NUMBER} already exists for ${BRANCH_NAME}: ${EXISTING_PR_URL} — applying readiness check"
        else
            log "Draft PR #${EXISTING_PR_NUMBER} already exists for ${BRANCH_NAME}: ${EXISTING_PR_URL} — skipping agent run; proceeding to marker injection and PR promotion"
        fi
        check_pr_readiness_and_promote "$EXISTING_PR_NUMBER"
        return 0
    fi

    setup_repo

    log "Fetching issue #${GITHUB_ISSUE_NUMBER} (title, body, labels, comments)"
    ISSUE_JSON="$(gh issue view "$GITHUB_ISSUE_NUMBER" --repo "$GITHUB_REPO" --json title,body,labels,comments)"
    ISSUE_TITLE="$(echo "$ISSUE_JSON" | jq -r '.title')"
    ISSUE_BODY="$(echo "$ISSUE_JSON" | jq -r '.body')"
    ISSUE_LABELS="$(echo "$ISSUE_JSON" | jq -r '[.labels[].name] | join(", ")')"
    ISSUE_COMMENTS="$(echo "$ISSUE_JSON" | jq -r '[.comments[] | "**@\(.author.login):** \(.body)"] | join("\n\n---\n\n")')"

    log "Creating branch ${BRANCH_NAME}"
    git checkout -b "$BRANCH_NAME"

    AGENT_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    log "Running Claude to produce design"
    run_agent "design.md" \
        "Design a solution for this GitHub issue.

Repository: ${GITHUB_REPO}
Issue #${GITHUB_ISSUE_NUMBER}: ${ISSUE_TITLE}
Branch: ${BRANCH_NAME}

Labels: ${ISSUE_LABELS:-none}

Issue body:
${ISSUE_BODY}

Issue comments (including grooming Q&A):
${ISSUE_COMMENTS:-none}"

    log "Verifying design PR was opened for ${BRANCH_NAME}"
    PR_URL="$(gh pr list --repo "$GITHUB_REPO" --head "$BRANCH_NAME" --state open \
        --json url,headRepositoryOwner \
        --jq "[.[] | select(.headRepositoryOwner.login == \"$OWNER\")][0].url // empty")"
    if [ -z "$PR_URL" ]; then
        if agent_escalated_issue "$AGENT_STARTED_AT"; then
            log "No design PR opened: agent escalated issue #${GITHUB_ISSUE_NUMBER} to a human (human-required + comment) — finishing without a PR"
            return 0
        fi
        log "ERROR: no open PR found for ${BRANCH_NAME} (owner: ${OWNER}) and issue #${GITHUB_ISSUE_NUMBER} was not escalated — agent did not open a design PR"
        exit 1
    fi
    log "Verified design PR: ${PR_URL}"

    log "Verifying at least one sub-issue was created for issue #${GITHUB_ISSUE_NUMBER}"
    if ! SUB_ISSUE_COUNT="$(gh api "repos/${GITHUB_REPO}/issues/${GITHUB_ISSUE_NUMBER}/sub_issues" --jq 'length')"; then
        log "ERROR: GitHub API call failed while querying sub-issues for issue #${GITHUB_ISSUE_NUMBER} (check permissions, preview headers, and network)"
        exit 1
    fi
    if [ "$SUB_ISSUE_COUNT" -eq 0 ]; then
        log "ERROR: issue #${GITHUB_ISSUE_NUMBER} has no sub-issues — agent did not create the task breakdown"
        exit 1
    fi
    log "Verified ${SUB_ISSUE_COUNT} sub-issue(s) for issue #${GITHUB_ISSUE_NUMBER}"

    PR_NUMBER="${PR_URL##*/}"
    check_pr_readiness_and_promote "$PR_NUMBER"
}

action_groom() {
    : "${GITHUB_ISSUE_NUMBER:?GITHUB_ISSUE_NUMBER is required for groom}"

    expand_admin_assignees

    setup_repo
    cd "$WORK_DIR"

    log "Fetching issue #${GITHUB_ISSUE_NUMBER}"
    ISSUE_JSON="$(gh issue view "$GITHUB_ISSUE_NUMBER" --repo "$GITHUB_REPO" --json title,body,labels)"
    ISSUE_TITLE="$(echo "$ISSUE_JSON" | jq -r '.title')"
    ISSUE_BODY="$(echo "$ISSUE_JSON" | jq -r '.body')"
    EXISTING_LABELS="$(echo "$ISSUE_JSON" | jq -r '[.labels[].name] | join(", ")')"

    log "Running Claude to groom issue"
    run_agent "groom.md" \
        "Groom GitHub issue #${GITHUB_ISSUE_NUMBER} in ${GITHUB_REPO}.

Issue title: ${ISSUE_TITLE}

Issue body:
${ISSUE_BODY}

Existing labels: ${EXISTING_LABELS:-none}

Label criteria are defined in: agents/grooming/label-criteria.json (already checked out in your working directory at ${WORK_DIR})

ADMIN_ASSIGNEES: ${ADMIN_ASSIGNEES}

GROOM_IMPL_ANCHOR_MODEL: ${GROOM_IMPL_ANCHOR_MODEL:-}

GROOM_DESIGN_ANCHOR_MODEL: ${GROOM_DESIGN_ANCHOR_MODEL:-}"
}

action_resolve_conflicts() {
    : "${GITHUB_PR_NUMBER:?GITHUB_PR_NUMBER is required for resolve-conflicts}"

    # Skip if PR already carries conflicts-escalated — a prior resolution attempt already
    # escalated to a human; do not loop. Preflight check avoids an unnecessary clone.
    log "Checking PR #${GITHUB_PR_NUMBER} for conflicts-escalated label"
    PR_LABELS_JSON="$(gh pr view "$GITHUB_PR_NUMBER" --repo "$GITHUB_REPO" --json labels)"
    if echo "$PR_LABELS_JSON" | jq -e '[.labels[].name] | any(. == "conflicts-escalated")' > /dev/null; then
        echo "::notice title=resolve-conflicts declined::PR #${GITHUB_PR_NUMBER} carries 'conflicts-escalated' — a prior resolution attempt escalated to a human; remove the label to re-attempt."
        log "PR #${GITHUB_PR_NUMBER} carries 'conflicts-escalated' label — skipping (prior escalation)"
        return 0
    fi

    setup_repo

    log "Checking out PR #${GITHUB_PR_NUMBER}"
    gh pr checkout "$GITHUB_PR_NUMBER" --repo "$GITHUB_REPO"
    BRANCH_NAME="$(git rev-parse --abbrev-ref HEAD)"

    log "Fetching PR metadata (title, body, base ref)"
    PR_JSON="$(gh pr view "$GITHUB_PR_NUMBER" --repo "$GITHUB_REPO" --json title,body,baseRefName)"
    PR_TITLE="$(echo "$PR_JSON" | jq -r '.title')"
    PR_BODY="$(echo "$PR_JSON" | jq -r '.body')"
    BASE_REF="$(echo "$PR_JSON" | jq -r '.baseRefName')"

    log "Fetching base ref origin/${BASE_REF}"
    git fetch origin "$BASE_REF"

    log "Attempting merge with origin/${BASE_REF}"
    set +e
    git merge "origin/${BASE_REF}"
    MERGE_EXIT="$?"
    set -e

    if [ "$MERGE_EXIT" -eq 0 ]; then
        log "Clean merge — pushing ${BRANCH_NAME}"
        git push origin "$BRANCH_NAME"
        return 0
    elif [ "$MERGE_EXIT" -ne 1 ]; then
        # Hard error (not a standard conflict); do not apply human-required —
        # a re-run after the underlying issue is fixed is the expected recovery.
        log "ERROR: git merge exited with unexpected code ${MERGE_EXIT} (not a standard conflict); aborting"
        git merge --abort 2>/dev/null || true
        exit 1
    fi

    # Conflict path (MERGE_EXIT == 1)
    log "Conflicts detected — gathering context for Claude"

    CONFLICTED_FILES="$(git diff --name-only --diff-filter=U)"
    log "Conflicted files: $(echo "$CONFLICTED_FILES" | tr '\n' ' ')"

    MERGE_BASE="$(git merge-base HEAD "origin/${BASE_REF}")"
    BRANCH_COMMITS="$(git log --oneline "${MERGE_BASE}..HEAD" 2>/dev/null || echo "(none)")"
    BASE_COMMITS="$(git log --oneline "${MERGE_BASE}..origin/${BASE_REF}" 2>/dev/null || echo "(none)")"

    # Try to extract and fetch linked issue (non-fatal if absent or unparseable)
    LINKED_ISSUE_CONTEXT=""
    ISSUE_NUM="$(echo "$PR_BODY" | grep -oE 'Closes #[0-9]+' | grep -oE '[0-9]+' | head -1 || true)"
    if [ -n "$ISSUE_NUM" ]; then
        log "Fetching linked issue #${ISSUE_NUM}"
        ISSUE_DATA="$(gh issue view "$ISSUE_NUM" --repo "$GITHUB_REPO" --json title,body 2>/dev/null || true)"
        if [ -n "$ISSUE_DATA" ]; then
            LINKED_ISSUE_TITLE="$(echo "$ISSUE_DATA" | jq -r '.title')"
            LINKED_ISSUE_BODY="$(echo "$ISSUE_DATA" | jq -r '.body')"
            LINKED_ISSUE_CONTEXT="Linked issue #${ISSUE_NUM}:
Title: ${LINKED_ISSUE_TITLE}
Body:
${LINKED_ISSUE_BODY}"
        fi
    fi

    log "Invoking Claude to resolve conflicts"
    set +e
    CLAUDE_OUTPUT="$(run_agent "resolve-conflicts.md" \
        "Resolve merge conflicts on PR #${GITHUB_PR_NUMBER} in ${GITHUB_REPO}.

Branch: ${BRANCH_NAME}
Merging: origin/${BASE_REF} into ${BRANCH_NAME}

PR title: ${PR_TITLE}

PR body:
${PR_BODY}

${LINKED_ISSUE_CONTEXT}

Conflicted files (edit each to remove all conflict markers, then git add):
${CONFLICTED_FILES}

Commits on this branch since merge-base (intent of the PR):
${BRANCH_COMMITS}

Commits on ${BASE_REF} since merge-base (changes that introduced the conflict):
${BASE_COMMITS}")"
    AGENT_EXIT="$?"
    set -e

    if [ "$AGENT_EXIT" -ne 0 ]; then
        log "ERROR: run_agent exited with code ${AGENT_EXIT} (API failure, max-turn exhaustion, or CLI error) — aborting merge and escalating"
        git merge --abort 2>/dev/null || true
        log "Applying human-required and conflicts-escalated labels to PR #${GITHUB_PR_NUMBER}"
        if [ -n "${ESCALATION_ASSIGNEE:-}" ]; then
            gh pr edit "$GITHUB_PR_NUMBER" --repo "$GITHUB_REPO" --add-label "human-required" --add-label "conflicts-escalated" --add-assignee "$ESCALATION_ASSIGNEE"
        else
            gh pr edit "$GITHUB_PR_NUMBER" --repo "$GITHUB_REPO" --add-label "human-required" --add-label "conflicts-escalated"
        fi
        AGENT_FAIL_BODY="## Automated conflict resolution failed

The conflict-resolution agent exited unexpectedly (exit code ${AGENT_EXIT}) before completing resolution. The merge has been aborted.

Conflicted files:
$(echo "$CONFLICTED_FILES" | sed 's/^/- /')

Please resolve the conflicts manually, commit the merge, push, and remove the \`conflicts-escalated\` label when done so future conflicts on this PR are auto-resolved again. Remove \`human-required\` separately when the PR no longer needs human attention."
        gh pr comment "$GITHUB_PR_NUMBER" --repo "$GITHUB_REPO" --body "$AGENT_FAIL_BODY"
        exit 1
    fi

    # Verification: both checks must produce no output for the resolution to be valid.
    # git diff --cached --check: staged content (index vs HEAD) — catches markers Claude staged via git add.
    # git diff --check: unstaged content (working tree vs index) — catches files Claude edited but never staged.
    # git ls-files --unmerged: index-state check — catches files never git-added by Claude.
    log "Verifying no conflict markers or unmerged paths remain"
    set +e
    # Use -c core.whitespace=-trailing-space so only conflict markers (not
    # trailing whitespace) trigger a non-zero exit; prose/generated output
    # commonly contains trailing whitespace and should not cause false-positive
    # escalations.
    STAGED_CHECK="$(git -c core.whitespace=-trailing-space diff --cached --check 2>&1)"
    STAGED_EXIT="$?"
    UNSTAGED_CHECK="$(git -c core.whitespace=-trailing-space diff --check 2>&1)"
    UNSTAGED_EXIT="$?"
    UNMERGED_PATHS="$(git ls-files --unmerged)"
    set -e

    if [ "$STAGED_EXIT" -ne 0 ] || [ "$UNSTAGED_EXIT" -ne 0 ] || [ -n "$UNMERGED_PATHS" ]; then
        log "Verification failed — aborting merge and escalating to human"
        [ -n "$STAGED_CHECK" ]   && log "Staged markers:   ${STAGED_CHECK}"
        [ -n "$UNSTAGED_CHECK" ] && log "Unstaged markers: ${UNSTAGED_CHECK}"
        [ -n "$UNMERGED_PATHS" ] && log "Unmerged paths:   ${UNMERGED_PATHS}"

        git merge --abort 2>/dev/null || true

        # Collect unresolvable file names (from unmerged index or original conflict list).
        # git ls-files --unmerged separates metadata from the path with a tab; split on tab
        # so paths containing spaces are preserved correctly.
        UNRESOLVABLE_FILES="$(echo "$UNMERGED_PATHS" | awk -F'\t' '{print $NF}' | sort -u)"
        if [ -z "$UNRESOLVABLE_FILES" ]; then
            UNRESOLVABLE_FILES="$CONFLICTED_FILES"
        fi

        log "Applying human-required and conflicts-escalated labels to PR #${GITHUB_PR_NUMBER}"
        if [ -n "${ESCALATION_ASSIGNEE:-}" ]; then
            gh pr edit "$GITHUB_PR_NUMBER" --repo "$GITHUB_REPO" --add-label "human-required" --add-label "conflicts-escalated" --add-assignee "$ESCALATION_ASSIGNEE"
        else
            gh pr edit "$GITHUB_PR_NUMBER" --repo "$GITHUB_REPO" --add-label "human-required" --add-label "conflicts-escalated"
        fi

        FALLBACK_BODY="## Automated conflict resolution failed

The conflict-resolution agent was unable to automatically resolve all merge conflicts in this PR. The following files require manual attention:

$(echo "$UNRESOLVABLE_FILES" | sed 's/^/- /')

Please resolve the conflicts manually, commit the merge, push, and remove the \`conflicts-escalated\` label when done so future conflicts on this PR are auto-resolved again. Remove \`human-required\` separately when the PR no longer needs human attention."

        gh pr comment "$GITHUB_PR_NUMBER" --repo "$GITHUB_REPO" --body "$FALLBACK_BODY"

        exit 1
    fi

    # Additional verification: every originally conflicted file must have a staged
    # change relative to HEAD. An "ours"-only resolution re-stages the file as-is
    # (clearing the unmerged index entry) without producing any diff, so the marker
    # checks above all pass while the conflicting changes are silently discarded.
    # Per the design spec (docs/design/resolve-conflicts.md), such a result requires
    # escalation — unless the agent explicitly justified it with the
    # "**Kept PR side (ours):**" marker in the file's "### <file-path>" summary section.
    ZERO_DIFF_FILES=""
    for CFILE in $CONFLICTED_FILES; do
        if git diff --cached --quiet HEAD -- "$CFILE" 2>/dev/null; then
            ZERO_DIFF_FILES="${ZERO_DIFF_FILES}${CFILE}"$'\n'
        fi
    done
    ZERO_DIFF_FILES="$(printf '%s' "$ZERO_DIFF_FILES" | sed '/^$/d')"
    if [ -n "$ZERO_DIFF_FILES" ]; then
        log "Zero-diff files detected (staged result identical to PR branch HEAD): $(echo "$ZERO_DIFF_FILES" | tr '\n' ' ')"
        UNJUSTIFIED_FILES=""
        while IFS= read -r ZDFILE; do
            [ -z "$ZDFILE" ] && continue
            # Check whether CLAUDE_OUTPUT contains the justification marker within
            # the "### <file-path>" summary section for this file.
            if echo "$CLAUDE_OUTPUT" | awk -v hdr="### ${ZDFILE}" '
                $0 == hdr { in_section=1; next }
                in_section && /^### / { in_section=0 }
                in_section && index($0, "**Kept PR side (ours):**") { found=1; exit }
                END { exit !found }
            '; then
                log "Justification accepted for zero-diff file: ${ZDFILE} (found '**Kept PR side (ours):**' marker)"
            else
                log "No justification found for zero-diff file: ${ZDFILE} — adding to escalation list"
                UNJUSTIFIED_FILES="${UNJUSTIFIED_FILES}${ZDFILE}"$'\n'
            fi
        done <<< "$ZERO_DIFF_FILES"
        UNJUSTIFIED_FILES="$(printf '%s' "$UNJUSTIFIED_FILES" | sed '/^$/d')"
        if [ -n "$UNJUSTIFIED_FILES" ]; then
            log "Verification failed — the following conflicted files have no staged diff relative to HEAD and no justification; escalating"
            log "Unjustified zero-diff files: $(echo "$UNJUSTIFIED_FILES" | tr '\n' ' ')"
            git merge --abort 2>/dev/null || true
            log "Applying human-required and conflicts-escalated labels to PR #${GITHUB_PR_NUMBER}"
            if [ -n "${ESCALATION_ASSIGNEE:-}" ]; then
                gh pr edit "$GITHUB_PR_NUMBER" --repo "$GITHUB_REPO" --add-label "human-required" --add-label "conflicts-escalated" --add-assignee "$ESCALATION_ASSIGNEE"
            else
                gh pr edit "$GITHUB_PR_NUMBER" --repo "$GITHUB_REPO" --add-label "human-required" --add-label "conflicts-escalated"
            fi
            ZERODIFF_BODY="## Automated conflict resolution failed

The conflict-resolution agent resolved the following files with no staged change relative to HEAD (the resolution kept the PR side unchanged and no explicit justification was provided — this may be correct if the incoming hunk needed no preservation; please verify whether the incoming changes should be retained):

$(echo "$UNJUSTIFIED_FILES" | sed 's/^/- /')

Please review each file, resolve the conflicts intentionally, commit the merge, push, and remove the \`conflicts-escalated\` label when done so future conflicts on this PR are auto-resolved again. Remove \`human-required\` separately when the PR no longer needs human attention."
            gh pr comment "$GITHUB_PR_NUMBER" --repo "$GITHUB_REPO" --body "$ZERODIFF_BODY"
            exit 1
        fi
    fi

    log "Verification passed — committing merge"
    RESOLVED_LIST="$(echo "$CONFLICTED_FILES" | tr '\n' ' ' | sed 's/ $//')"
    git commit -m "Merge origin/${BASE_REF} into ${BRANCH_NAME}: resolve conflicts in ${RESOLVED_LIST}

Automated resolution by resolve-conflicts agent."

    log "Pushing ${BRANCH_NAME}"
    git push origin "$BRANCH_NAME"

    log "Posting resolution summary as PR comment"
    SUMMARY_BODY="## Conflict resolution summary

The conflict-resolution agent successfully merged \`origin/${BASE_REF}\` into \`${BRANCH_NAME}\`.

${CLAUDE_OUTPUT}"

    gh pr comment "$GITHUB_PR_NUMBER" --repo "$GITHUB_REPO" --body "$SUMMARY_BODY"

    log "Conflict resolution complete for PR #${GITHUB_PR_NUMBER}"
}

# -----------------------------------------------------------------------------
# Dispatch
# -----------------------------------------------------------------------------

log "Agent action: ${AGENT_ACTION}"

case "$AGENT_ACTION" in
    implement)
        action_implement
        ;;
    fix-checks)
        action_fix_checks
        ;;
    respond-review)
        action_respond_review
        ;;
    fix-deployment)
        action_fix_deployment
        ;;
    groom)
        action_groom
        ;;
    design)
        action_design
        ;;
    resolve-conflicts)
        action_resolve_conflicts
        ;;
    *)
        log "ERROR: Unknown action '${AGENT_ACTION}'"
        echo "Usage: AGENT_ACTION=(implement|fix-checks|respond-review|fix-deployment|groom|design|resolve-conflicts)" >&2
        exit 1
        ;;
esac

log "Agent finished successfully"
exit 0
