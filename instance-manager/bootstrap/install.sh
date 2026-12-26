#!/usr/bin/env bash
# Offline user install from the local package.
set -euo pipefail
if [[ -n "${TEGPU_SOURCE:-}" ]]; then
  here="$TEGPU_SOURCE/bootstrap"
else
  here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
fi
if ! command -v python3 >/dev/null 2>&1; then
  echo "Instance Manager needs Python 3.10 or later." >&2
  exit 1
fi
exec python3 -ISB "$here/install.py" "$@"
