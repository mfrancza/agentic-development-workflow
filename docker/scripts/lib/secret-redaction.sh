#!/bin/bash
set -euo pipefail

# Shell interface to secret-redaction.mjs (see that file for the contract and
# for why docker/reviewer/lib/ holds an identical copy).
#
# The snapshot lives in an unexported shell variable and reaches node on stdin,
# so later changes to the environment cannot affect it and no value is ever
# written to disk or passed in argv. Commands run from / because the model may
# have deleted the working directory, which makes node fail to start.

_SECRET_REDACTION_MODULE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/secret-redaction.mjs"

# Snapshot the tracked secret values. Call before running setup or a model.
secret_redaction_init() {
    _SECRET_SNAPSHOT="$(cd / && node "$_SECRET_REDACTION_MODULE" snapshot)" || return 1
    export -n _SECRET_SNAPSHOT
}

# Filter stdin to stdout. Fails, rather than passing text through unredacted,
# when no snapshot was taken.
redact_secrets() {
    { printf '%s\0' "${_SECRET_SNAPSHOT:-}"; cat; } \
        | (cd / && node "$_SECRET_REDACTION_MODULE" filter)
}

# Redact <logs-dir> in place and harvest CLI transcripts into it. On failure the
# directory is emptied. Call only after every writer has been closed.
secret_redaction_finalize() {
    printf '%s\0' "${_SECRET_SNAPSHOT:-}" \
        | (cd / && node "$_SECRET_REDACTION_MODULE" finalize "$1")
}
