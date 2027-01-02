#!/bin/bash
set -euo pipefail

# Shell interface to extra-env.mjs (see that file for the contract and for why
# docker/reviewer/lib/ holds an identical copy).

_EXTRA_ENV_MODULE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/extra-env.mjs"

# Validate the injected-name manifests, unset variables whose value was omitted
# (the image may define a default), and prepare the prompt section that
# run_agent appends. Call before anything else uses the environment.
extra_env_init() {
    local omitted name
    omitted="$(cd / && node "$_EXTRA_ENV_MODULE" omitted)" || return 1
    for name in $omitted; do
        unset "$name"
    done
    _EXTRA_ENV_CONTEXT="$(cd / && node "$_EXTRA_ENV_MODULE" context)" || return 1
    export -n _EXTRA_ENV_CONTEXT
}
