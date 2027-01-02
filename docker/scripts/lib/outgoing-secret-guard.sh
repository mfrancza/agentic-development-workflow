#!/bin/bash
set -euo pipefail

# Fail-closed check that Git pushes do not publish an injected secret
# (docs/design/custom-agent-context.md, Decision 3).
#
# Requires secret-redaction.sh (after secret_redaction_init) and
# model-push-guard.sh to be sourced. Without injected secrets this is a no-op.
#
# The check runs in a pre-push hook so that it sees the ref updates Git is about
# to send, whatever refspecs or configuration produced them. Hooks can be
# bypassed: this stops accidental leaks and is not a containment boundary.

_OUTGOING_GUARD_MODULE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/outgoing-secret-guard.mjs"

# with_outgoing_secret_guard <base-sha> <command> [args...]
#
# Runs a command, either a push or a model session, and scans every push it
# makes. Once a push is blocked, later ones are refused and this function fails
# even if the command succeeds, so callers must not continue with publication.
#
# <base-sha> is a commit known to be on origin, captured before the model ran.
# It is the baseline for new remote refs; pass "" where none may be created.
with_outgoing_secret_guard() {
    local base="$1" active
    shift
    active="$(printf '%s' "${_SECRET_SNAPSHOT:-}" | (cd / && node "$_OUTGOING_GUARD_MODULE" active))" || {
        echo 'ERROR: Cannot determine whether injected secrets are present' >&2
        return 1
    }
    if [[ "$active" == true ]]; then
        _outgoing_guard_run "$base" "$@"
    else
        "$@"
    fi
}

_outgoing_guard_run() (
    base="$1"
    shift
    checkout="$(git rev-parse --show-toplevel)" || exit 1
    node="$(command -v node)" || exit 1
    dir="$(mktemp -d /tmp/outgoing-secret-guard.XXXXXXXXXX)" || exit 1
    trap 'rm -rf -- "$dir"' EXIT

    # The scanner runs until its stdin closes. Bash marks the coprocess pipes
    # close-on-exec, so no process started by the model can hold them open.
    coproc OUTGOING_GUARD { cd / && exec "$node" "$_OUTGOING_GUARD_MODULE" serve "$dir" "$checkout" "$base"; }
    scanner_pid="$OUTGOING_GUARD_PID" scanner_out="${OUTGOING_GUARD[0]}" scanner_in="${OUTGOING_GUARD[1]}"
    printf '%s\0' "$_SECRET_SNAPSHOT" >&"$scanner_in" || exit 1
    if ! read -r line <&"$scanner_out" || [[ "$line" != ready ]]; then
        echo 'ERROR: Outgoing secret guard did not start' >&2
        exit 1
    fi

    hook="$(printf 'GUARD=(%q %q check %q)\nFAILED=%q\n' "$node" "$_OUTGOING_GUARD_MODULE" "$dir" "$dir/failed"
        cat <<'HOOK'
updates="$(cat; printf x)"
updates="${updates%x}"
if ! { printf '%s\n' "$2"; printf '%s' "$updates"; } | "${GUARD[@]}"; then
    : > "$FAILED"
    echo "This run has failed. Do not retry, rewrite history to get past this check, or bypass it; stop and report the message above." >&2
    exit 1
fi
if [[ -n "$ORIGINAL_PRE_PUSH" && -x "$ORIGINAL_PRE_PUSH" ]]; then
    printf '%s' "$updates" | "$ORIGINAL_PRE_PUSH" "$@"
fi
HOOK
    )" || exit 1

    status=0
    with_pre_push_hook "$hook" _outgoing_guard_command "$checkout" "$dir" "$@" || status=$?

    exec {scanner_in}>&-
    verdict=0
    wait "$scanner_pid" || verdict=$?
    if (( verdict == 0 )); then
        exit "$status"
    fi
    echo 'ERROR: Outgoing secret guard blocked publication; failing the run' >&2
    if (( verdict == 3 )); then
        _outgoing_guard_escalate "$(cat "$dir/findings")" >&2
    fi
    exit 1
)

# Run the command, then confirm that the hook was still in force at the end.
_outgoing_guard_command() {
    local checkout="$1" dir="$2" status=0 hooks
    shift 2
    "$@" || status=$?
    if ! hooks="$(git -C "$checkout" rev-parse --path-format=absolute --git-path hooks)" \
        || [[ ! -x "$hooks/pre-push" ]] || ! grep -qF -- "$dir/failed" "$hooks/pre-push"; then
        echo 'ERROR: The outgoing secret guard hook was replaced during the run (for example by a hook installer that sets core.hooksPath); pushes may not have been scanned' >&2
        return 1
    fi
    return "$status"
}

# Ask a human to recover. Best effort: the run fails whether or not this works.
_outgoing_guard_escalate() {
    local findings="$1" number="${GITHUB_PR_NUMBER:-${GITHUB_ISSUE_NUMBER:-}}" label
    local -a labels=(human-required)
    [[ -n "$number" && -n "${GITHUB_REPO:-}" ]] || return 0
    # Otherwise the next push to main would start the same resolution again.
    [[ "${AGENT_ACTION:-}" == resolve-conflicts ]] && labels+=(conflicts-escalated)
    for label in "${labels[@]}"; do
        gh api -X POST "repos/${GITHUB_REPO}/issues/${number}/labels" -f "labels[]=${label}" > /dev/null \
            || echo "WARNING: failed to apply ${label} to #${number}"
    done
    gh api -X POST "repos/${GITHUB_REPO}/issues/${number}/comments" -f body="## Publication blocked: outgoing commits contain an injected secret

The agent's local commits contained the value of an injected secret, so the push was stopped and the run failed. Locations, by variable name and local object ID:

$(printf '%s\n' "$findings" | sed 's/^/- /')

To recover, re-run the action from the current remote branch; the blocked commits were not pushed. If you reuse the local commits, first remove the value from every unpublished commit, not only the latest one. If this run left a draft PR, close it before re-running: a re-run promotes an existing draft as it is. Remove \`human-required\`$([[ ${#labels[@]} -gt 1 ]] && printf ' and `conflicts-escalated`') when done." > /dev/null \
        || echo "WARNING: failed to comment on #${number}"
}
