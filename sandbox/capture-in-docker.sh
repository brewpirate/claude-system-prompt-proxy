#!/usr/bin/env bash
# Run a capture inside a container — hard isolation on top of the tool's own scratch-HOME isolation.
#
# WHY: a version sweep npm-installs many historical CLI builds; each install and run gets arbitrary-code
# rights. In here they get a throwaway filesystem instead of the host. Only three things cross the
# boundary: this repo (for captures/ and .versions/), the credentials file, and outbound HTTPS.
#
# Usage: sandbox/capture-in-docker.sh --cli-version 2.1.223 -m claude-opus-5
# Note: the default --installed selection captures the `claude` on PATH, which does not exist in the
# container — always pass a version selector (--cli-version, --latest, or --stride).
set -euo pipefail
cd "$(dirname "$0")/.."

IMAGE=system-prompt-proxy-sandbox
docker build -q -t "$IMAGE" sandbox >/dev/null

# rw mount: an OAuth refresh inside the container must reach the real file, or the next real session
# would be left holding a rotated-out token. The tool only writes it back if the content changed.
CRED_MOUNT=()
# CREDENTIALS="$HOME/.claude/.credentials.json"
CREDENTIALS="$HOME/.claude-alt/.credentials.json"
if [[ -f "$CREDENTIALS" ]]; then
  CRED_MOUNT=(-v "$CREDENTIALS":/home/capture/.claude/.credentials.json)
fi

exec docker run --rm --init \
  --cap-drop=ALL --security-opt no-new-privileges \
  -u "$(id -u):$(id -g)" \
  -e HOME=/home/capture \
  ${ANTHROPIC_API_KEY:+-e ANTHROPIC_API_KEY} \
  -v "$PWD":/work \
  "${CRED_MOUNT[@]}" \
  -w /work \
  "$IMAGE" bun run src/index.ts "$@"
