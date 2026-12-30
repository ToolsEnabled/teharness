#!/usr/bin/env bash
# rollout-site.sh — Regenerate current-build website screenshots, verify
# shots-manifest.json freshness, and run release-preflight.sh.
#
# Usage:
#   bash scripts/rollout-site.sh [--also <dir>]... [--skip-preflight]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SHOTS_DIR="${ROOT_DIR}/site-preview/assets/shots"

ALSO_ARGS=()
SKIP_PREFLIGHT=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --also)
      shift
      if [ "$#" -eq 0 ]; then
        echo "error: --also requires a directory argument" >&2
        exit 2
      fi
      ALSO_ARGS+=("--also" "$1")
      ;;
    --skip-preflight)
      SKIP_PREFLIGHT=1
      ;;
    -h|--help)
      echo "Usage: bash scripts/rollout-site.sh [--also <dir>]... [--skip-preflight]"
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      exit 2
      ;;
  esac
  shift
done

echo "==> 1. Capturing fresh website screenshots from current TEHarness build"
node "${ROOT_DIR}/scripts/refresh-site-shots.mjs" --out "${SHOTS_DIR}" "${ALSO_ARGS[@]}"

echo "==> 2. Verifying shots-manifest.json and PNG integrity"
node "${ROOT_DIR}/scripts/refresh-site-shots.mjs" --check-only --out "${SHOTS_DIR}"

if [ "${SKIP_PREFLIGHT}" -eq 0 ]; then
  echo "==> 3. Running open-source release preflight"
  bash "${ROOT_DIR}/scripts/release-preflight.sh"
fi

echo "SITE ROLLOUT READY: ${SHOTS_DIR}"
