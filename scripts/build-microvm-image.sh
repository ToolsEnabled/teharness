#!/usr/bin/env bash
# Forwarding wrapper to the packaged MicroVM guest image builder under server/vendor/microvm/.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec bash "${SCRIPT_DIR}/../server/vendor/microvm/build-microvm-image.sh" "$@"
