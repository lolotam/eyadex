#!/bin/sh
# Host-side CI checks for an image that packages the invoice PDF toolchain (apps/api and apps/worker).
# Usage: sh docker/tests/pdf-image-checks.sh <dockerfile> <image> <in-image-check>
# The in-image check runs from docker/tests mounted read-only at /check, with no network, no capabilities and
# a read-only root filesystem, so it can only pass on a self-contained image.
set -eu

if [ "$#" -ne 3 ]; then
  echo "usage: $0 <dockerfile> <image> <in-image-check>" >&2
  exit 2
fi

dockerfile=$1
image=$2
check=$3
repo=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
log="${RUNNER_TEMP:-/tmp}/$(basename "$(dirname "$dockerfile")")-unsupported-arch.log"

# The toolchain is amd64-only: another architecture must be refused by name, never by an unrelated failure
# (a network error, a missing base image). The whole build output is kept so a red run says why.
if docker build --network=none --target pdf-tools --build-arg TARGETARCH=arm64 \
  -f "$repo/$dockerfile" "$repo" >"$log" 2>&1; then
  echo "expected the arm64 build of $dockerfile to be rejected" >&2
  cat "$log" >&2
  exit 1
fi
# The match must be the guard's own output line. BuildKit also echoes the RUN command and prints the
# Dockerfile lines around the failing step, so an unanchored search finds the sentinel even when the guard
# passed and the build failed later for an unrelated reason.
if ! grep -Eq '(^|[[:space:]])invoice_pdf_unsupported_architecture$' "$log"; then
  echo "the arm64 build of $dockerfile failed without invoice_pdf_unsupported_architecture" >&2
  cat "$log" >&2
  exit 1
fi

docker run --rm --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges \
  --mount "type=bind,source=$repo/docker/tests,target=/check,readonly" \
  "$image" /usr/local/bin/node --conditions=eyadex-runtime "/check/$check"
