#!/bin/bash
set -euo pipefail
# Inputs are environment data; never place the password on the command line.
if [[ -n "${REGISTRY_PASSWORD}" ]]; then
  mask=${REGISTRY_PASSWORD//'%'/'%25'}
  mask=${mask//$'\r'/'%0D'}
  mask=${mask//$'\n'/'%0A'}
  printf '::add-mask::%s\n' "$mask"
fi
if [[ -z "$REGISTRY_SERVER$REGISTRY_USERNAME$REGISTRY_PASSWORD" ]]; then
  [[ -z "$IMAGE" ]] || docker pull "$IMAGE"
  exit 0
fi
if [[ -z "$REGISTRY_SERVER" || -z "$REGISTRY_USERNAME" || -z "$REGISTRY_PASSWORD" || -z "$IMAGE" ]]; then
  echo '::error::Registry authentication requires an image, server, username, and password.' >&2
  exit 1
fi
if [[ ! "$REGISTRY_SERVER" =~ ^[a-zA-Z0-9.-]+(:[0-9]+)?$ || "$IMAGE" != */* || "${IMAGE%%/*}" != "$REGISTRY_SERVER" ]]; then
  echo '::error::Registry server must be a host[:port] matching the explicit image registry.' >&2
  exit 1
fi
umask 077
DOCKER_CONFIG=$(mktemp -d "${RUNNER_TEMP:-/tmp}/agent-registry.XXXXXXXX")
export DOCKER_CONFIG
cleanup() { rm -rf -- "$DOCKER_CONFIG"; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
# A fresh config has no credential helper and confines Docker's auth file here.
if ! printf '%s' "$REGISTRY_PASSWORD" | docker login "$REGISTRY_SERVER" --username "$REGISTRY_USERNAME" --password-stdin >/dev/null 2>&1; then
  echo '::error::Registry login failed; check the registry credentials.' >&2
  exit 1
fi
docker pull "$IMAGE"
