#!/bin/bash
set -euo pipefail
expected=$(cat "${ACTION_PATH}/contract-version")
[[ "$expected" =~ ^[0-9]+$ ]] || { echo '::error::Invalid trusted image contract version.' >&2; exit 1; }
case "$IMAGE_KIND" in developer|reviewer) ;; *) echo '::error::Invalid expected image kind.' >&2; exit 1;; esac
version=$(docker image inspect --format '{{ index .Config.Labels "org.agentic-workflow.contract-version" }}' "$EFFECTIVE_IMAGE")
kind=$(docker image inspect --format '{{ index .Config.Labels "org.agentic-workflow.image-kind" }}' "$EFFECTIVE_IMAGE")
if [[ "$version" != "$expected" || "$kind" != "$IMAGE_KIND" ]]; then
  echo '::error::Image contract metadata is missing or mismatched. Use or rebuild an image matching the workflow contract and image kind.' >&2
  exit 1
fi
