#!/usr/bin/env bash
# stage-release.sh — Stage and clean-room verify the open-source TEHarness npm tarball.
#
# Performs:
#   1. Full release gates: `npm run check`, `node scripts/rebrand.mjs --check`,
#      and `bash scripts/release-preflight.sh` (aborts immediately if ANY gate fails).
#   2. `npm pack --pack-destination <out>` -> `toolsenabled-teharness-<version>.tgz`,
#      `SHA256SUMS.txt`, and `RELEASE-MANIFEST.json`.
#   3. Clean-room global install smoke test into an isolated temporary prefix:
#      `teharness --version`, `--help`, `doctor`, `serve --port 0` (`/health`,
#      operator sign-in required on the fresh install (`/api/state` without the
#      operator token is 401), `/api/state` measured-zero check with the token,
#      `/` GUI HTML, `/api/leads`), and `teharness run --url ... "Smoke check"`.
#
# Never pushes to GitHub or npm. Tears down all temporary artifacts on exit.
#
# Usage:
#   bash scripts/stage-release.sh [--out <dir>]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUT_DIR="/tmp/teharness-release-stage"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --out)
      shift
      if [ "$#" -eq 0 ] || [ -z "$1" ]; then
        echo "error: --out requires a directory path" >&2
        exit 2
      fi
      OUT_DIR="$1"
      ;;
    -h|--help)
      echo "Usage: bash scripts/stage-release.sh [--out <dir>]"
      echo "Default --out: /tmp/teharness-release-stage"
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      exit 2
      ;;
  esac
  shift
done

cd "${ROOT_DIR}"

export npm_config_update_notifier=false
export npm_config_audit=false
export npm_config_fund=false
export npm_config_offline=true
export npm_config_logs_max=0

if ! command -v node >/dev/null 2>&1; then
  echo "error: node is not installed or not in PATH" >&2
  exit 1
fi

resolve_npm_bin() {
  local node_real_dir npm_candidate npm_real
  node_real_dir="$(dirname "$(readlink -f "$(command -v node)" 2>/dev/null || command -v node)")"
  if [ -x "${node_real_dir}/npm" ]; then
    printf '%s\n' "${node_real_dir}/npm"
    return 0
  fi
  npm_candidate="$(command -v npm 2>/dev/null || true)"
  if [ -n "${npm_candidate}" ]; then
    npm_real="$(readlink -f "${npm_candidate}" 2>/dev/null || printf '%s' "${npm_candidate}")"
    case "${npm_real}" in
      /usr/*|/opt/*)
        printf '%s\n' "${npm_candidate}"
        return 0
        ;;
      *)
        if [ -x /usr/bin/npm ]; then
          printf '%s\n' "/usr/bin/npm"
          return 0
        fi
        printf '%s\n' "${npm_candidate}"
        return 0
        ;;
    esac
  fi
  if [ -x /usr/bin/npm ]; then
    printf '%s\n' "/usr/bin/npm"
    return 0
  fi
  return 1
}

NPM_BIN="$(resolve_npm_bin || true)"
if [ -z "${NPM_BIN}" ]; then
  echo "error: npm is not installed or not in PATH" >&2
  exit 1
fi

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/teharness-stage-XXXXXXXX")"
TMP_NPM_CACHE="${TMP_ROOT}/npm-cache"
TMP_PREFIX="${TMP_ROOT}/install-prefix"
TMP_STATE="${TMP_ROOT}/state"
TMP_SRV_LOG="${TMP_ROOT}/serve.log"
SERVER_PID=""

cleanup() {
  if [ -n "${SERVER_PID}" ] && kill -0 "${SERVER_PID}" 2>/dev/null; then
    kill -TERM "${SERVER_PID}" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "${SERVER_PID}" 2>/dev/null || break
      sleep 0.2
    done
    if kill -0 "${SERVER_PID}" 2>/dev/null; then
      kill -KILL "${SERVER_PID}" 2>/dev/null || true
    fi
    wait "${SERVER_PID}" 2>/dev/null || true
  fi
  rm -rf "${TMP_ROOT}"
}
trap cleanup EXIT INT TERM

mkdir -p "${TMP_NPM_CACHE}" "${TMP_PREFIX}" "${TMP_STATE}" "${OUT_DIR}"
OUT_DIR="$(cd "${OUT_DIR}" && pwd)"

echo "==> 1. Running pre-pack release gates"
"${NPM_BIN}" run check
node "${ROOT_DIR}/scripts/rebrand.mjs" --check
bash "${ROOT_DIR}/scripts/release-preflight.sh"

echo ""
echo "==> 2. Packing npm release tarball into ${OUT_DIR}"
PACK_JSON="$("${NPM_BIN}" pack --pack-destination "${OUT_DIR}" --json --cache "${TMP_NPM_CACHE}")"

readarray -t PACK_META < <(node --input-type=commonjs - "${PACK_JSON}" <<'NODE_META'
const parsed = JSON.parse(process.argv[2]);
const item = Array.isArray(parsed) ? parsed[0] : parsed;
if (!item || !item.filename) {
  console.error('npm pack did not return tarball metadata');
  process.exit(1);
}
console.log(String(item.name || ''));
console.log(String(item.version || ''));
console.log(String(item.filename));
console.log(String(item.size ?? 0));
console.log(String(item.unpackedSize ?? 0));
console.log(String(Array.isArray(item.files) ? item.files.length : 0));
NODE_META
)

PKG_NAME="${PACK_META[0]}"
PKG_VERSION="${PACK_META[1]}"
TARBALL_NAME="${PACK_META[2]}"
TARBALL_BYTES="${PACK_META[3]}"
UNPACKED_BYTES="${PACK_META[4]}"
FILE_COUNT="${PACK_META[5]}"
TARBALL_PATH="${OUT_DIR}/${TARBALL_NAME}"

if [ ! -s "${TARBALL_PATH}" ]; then
  echo "error: expected tarball not found: ${TARBALL_PATH}" >&2
  exit 1
fi

(cd "${OUT_DIR}" && sha256sum "${TARBALL_NAME}" > SHA256SUMS.txt && sha256sum -c SHA256SUMS.txt)
TARBALL_SHA256="$(awk '{print $1}' "${OUT_DIR}/SHA256SUMS.txt")"

echo "  Tarball: ${TARBALL_PATH} (${TARBALL_BYTES} B, ${FILE_COUNT} files, sha256=${TARBALL_SHA256})"

echo ""
echo "==> 3. Clean-room global install smoke test (${TMP_PREFIX})"
"${NPM_BIN}" install -g --prefix "${TMP_PREFIX}" --cache "${TMP_NPM_CACHE}" "${TARBALL_PATH}"

BIN_TEHARNESS="${TMP_PREFIX}/bin/teharness"
if [ ! -x "${BIN_TEHARNESS}" ]; then
  echo "error: installed CLI binary missing or not executable: ${BIN_TEHARNESS}" >&2
  exit 1
fi

CLEAN_ENV=(
  "HOME=${TMP_STATE}"
  "USERPROFILE=${TMP_STATE}"
  "XDG_CONFIG_HOME=${TMP_STATE}"
  "XDG_STATE_HOME=${TMP_STATE}"
  "NO_PROXY=127.0.0.1,localhost"
  "TEHARNESS_STATE_DIR=${TMP_STATE}"
  "TEHARNESS_NO_LIVE_BRIDGE=1"
  "TEHARNESS_DISABLE_REMOTE_PROBES=1"
  "TECI_LOCAL_URL=http://127.0.0.1:9"
  "TECI_API_URL=http://127.0.0.1:9/api/v1/teci"
)

echo "  [3a] teharness --version & --help"
CLI_VER="$(env "${CLEAN_ENV[@]}" "${BIN_TEHARNESS}" --version | tr -d '\r\n')"
if [ "${CLI_VER}" != "${PKG_VERSION}" ]; then
  echo "error: CLI --version (${CLI_VER}) != package.json version (${PKG_VERSION})" >&2
  exit 1
fi
env "${CLEAN_ENV[@]}" "${BIN_TEHARNESS}" --help >/dev/null
for extra_bin in tesolo toolsenabled instance-manager te-instance-manager; do
  EXTRA_PATH="${TMP_PREFIX}/bin/${extra_bin}"
  if [ ! -x "${EXTRA_PATH}" ]; then
    echo "error: installed bundled CLI missing or not executable: ${EXTRA_PATH}" >&2
    exit 1
  fi
  env "${CLEAN_ENV[@]}" "${EXTRA_PATH}" --help >/dev/null
done
echo "       version=${CLI_VER} OK, --help OK (teharness, tesolo, instance-manager, te-instance-manager)"

echo "  [3b] teharness doctor"
DOCTOR_JSON="$(env "${CLEAN_ENV[@]}" "${BIN_TEHARNESS}" doctor --json)"
node --input-type=commonjs - "${DOCTOR_JSON}" "${PKG_VERSION}" <<'NODE_DOC'
const doc = JSON.parse(process.argv[2]);
if (!doc || typeof doc !== 'object' || !doc.cliSummary) {
  console.error('doctor --json missing expected cliSummary');
  process.exit(1);
}
if (doc.version && doc.version !== process.argv[3]) {
  console.error(`doctor version mismatch: ${doc.version} != ${process.argv[3]}`);
  process.exit(1);
}
console.log(`       doctor OK (node=${doc.node?.version || '?'}, localClis=${doc.cliSummary.installed}/${doc.cliSummary.total})`);
NODE_DOC

echo "  [3c] teharness serve --port 0 + HTTP & one-shot run verification"
env "${CLEAN_ENV[@]}" "${BIN_TEHARNESS}" serve --host 127.0.0.1 --port 0 >"${TMP_SRV_LOG}" 2>&1 &
SERVER_PID="$!"

BOUND_URL=""
for _ in $(seq 1 75); do
  if ! kill -0 "${SERVER_PID}" 2>/dev/null; then
    echo "error: clean-room server exited early:" >&2
    cat "${TMP_SRV_LOG}" >&2 || true
    exit 1
  fi
  if grep -qE 'http://127\.0\.0\.1:[0-9]+' "${TMP_SRV_LOG}" 2>/dev/null; then
    BOUND_URL="$(grep -oE 'http://127\.0\.0\.1:[0-9]+' "${TMP_SRV_LOG}" | head -n 1)"
    break
  fi
  sleep 0.2
done

if [ -z "${BOUND_URL}" ]; then
  echo "error: timed out waiting for clean-room server to bind:" >&2
  cat "${TMP_SRV_LOG}" >&2 || true
  exit 1
fi
echo "       listening at ${BOUND_URL} (pid=${SERVER_PID})"

# A fresh install requires operator sign-in (server/lib/operator-auth.mjs). The hub wrote its token to the
# clean-room state folder (0600); the checks below read it there, never print it, and also prove that a request
# without it is refused.
node --input-type=commonjs - "${BOUND_URL}" "${PKG_VERSION}" "${TMP_STATE}" <<'NODE_HTTP'
(async () => {
  const [baseUrl, expectedVersion, stateDir] = process.argv.slice(2);
  const fs = require('node:fs');
  const path = require('node:path');
  const tokenFile = path.join(stateDir, 'operator-token');
  const st = fs.statSync(tokenFile);
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new Error(`operator-token is readable by other users (mode ${(st.mode & 0o777).toString(8)})`);
  }
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  if (!/^thop_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('operator-token does not hold an operator token');
  const unauth = await fetch(`${baseUrl}/api/state`);
  await unauth.body?.cancel?.();
  if (unauth.status !== 401) {
    throw new Error(`GET /api/state without the operator token returned HTTP ${unauth.status}; a fresh install must require sign-in (401)`);
  }
  const auth = { authorization: `Bearer ${token}` };
  const mustOk = async (pathname) => {
    const res = await fetch(`${baseUrl}${pathname}`, pathname.startsWith('/api/') ? { headers: auth } : {});
    const text = await res.text();
    if (res.status !== 200) {
      throw new Error(`GET ${pathname} returned HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    return text;
  };

  const health = JSON.parse(await mustOk('/health'));
  if (!health.ok || health.version !== expectedVersion) {
    throw new Error(`Unexpected /health payload: ${JSON.stringify(health)}`);
  }

  const state = JSON.parse(await mustOk('/api/state'));
  const m = state?.offloadPolicy?.metrics;
  if (!m || m.measured !== true || m.dollarsSavedToday !== 0 || m.totalContracts !== 0 || m.offloadPct !== 0) {
    throw new Error(`Unexpected initial /api/state metrics: ${JSON.stringify(m)}`);
  }

  const guiHtml = await mustOk('/');
  if (!guiHtml.includes('TEHarness')) {
    throw new Error('GET / HTML missing TEHarness title/marker');
  }

  if (!Array.isArray(state.leads) || state.leads.length === 0) {
    throw new Error('GET /api/state returned empty leads array');
  }
  const firstLeadId = state.leads[0].id;
  const leadRes = JSON.parse(await mustOk(`/api/leads/${encodeURIComponent(firstLeadId)}`));
  if (!leadRes.ok || !leadRes.lead || leadRes.lead.id !== firstLeadId) {
    throw new Error(`Unexpected /api/leads/${firstLeadId} payload: ${JSON.stringify(leadRes)}`);
  }
  const boardRes = JSON.parse(await mustOk('/api/board'));
  if (!boardRes.ok || !Array.isArray(boardRes.entries)) {
    throw new Error(`Unexpected /api/board payload: ${JSON.stringify(boardRes)}`);
  }

  console.log(`       HTTP checks OK (/health=200, /api/state no token=401, /api/state measured=$0.00/0%/0, /=200 ${guiHtml.length}B, /api/leads/${firstLeadId}=200, /api/board=${boardRes.count})`);
})().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
NODE_HTTP

RUN_JSON="$(env "${CLEAN_ENV[@]}" "${BIN_TEHARNESS}" run --url "${BOUND_URL}" --timeout 15 --json "Smoke check")"
node --input-type=commonjs - "${RUN_JSON}" "${BOUND_URL}" "${TMP_STATE}" <<'NODE_RUN'
(async () => {
  const out = JSON.parse(process.argv[2]);
  const baseUrl = process.argv[3];
  const token = require('node:fs').readFileSync(require('node:path').join(process.argv[4], 'operator-token'), 'utf8').trim();
  const replyText = typeof out?.text === 'string' ? out.text : (typeof out?.answer === 'string' ? out.answer : '');
  if (!out || !out.ok || !replyText.trim()) {
    throw new Error(`Unexpected teharness run --json output: ${process.argv[2]}`);
  }
  const st = await (await fetch(`${baseUrl}/api/state`, { headers: { authorization: `Bearer ${token}` } })).json();
  const m = st?.offloadPolicy?.metrics;
  if (!m || m.measured !== true || m.dollarsSavedToday !== 0 || m.totalContracts !== 0) {
    throw new Error(`Preview one-shot run mutated real metrics: ${JSON.stringify(m)}`);
  }
  console.log(`       teharness run OK (lead=${out.leadId}, execMode=${out.execMode}, elapsed=${out.elapsedSec}s, realSaved=$${m.dollarsSavedToday})`);
})().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
NODE_RUN

# Stop the clean-room server cleanly before emitting final manifest.
kill -TERM "${SERVER_PID}" 2>/dev/null || true
wait "${SERVER_PID}" 2>/dev/null || true
SERVER_PID=""

echo ""
echo "==> 4. Writing RELEASE-MANIFEST.json"
node --input-type=commonjs - "${ROOT_DIR}" "${OUT_DIR}" "${PKG_NAME}" "${PKG_VERSION}" "${TARBALL_NAME}" "${TARBALL_BYTES}" "${UNPACKED_BYTES}" "${FILE_COUNT}" "${TARBALL_SHA256}" "${PACK_JSON}" <<'NODE_MANIFEST'
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const [
  rootDir,
  outDir,
  pkgName,
  pkgVersion,
  tarballName,
  tarballBytes,
  unpackedBytes,
  fileCount,
  tarballSha256,
  packJsonRaw,
] = process.argv.slice(2);

let shotsInfo = null;
const shotsManifestPath = path.join(rootDir, 'site-preview', 'assets', 'shots', 'shots-manifest.json');
if (fs.existsSync(shotsManifestPath)) {
  try {
    const sm = JSON.parse(fs.readFileSync(shotsManifestPath, 'utf8'));
    shotsInfo = {
      version: sm.version || null,
      uiBuildId: sm.uiBuildId || null,
      capturedAt: sm.capturedAt || null,
      shotsCount: sm.shots ? Object.keys(sm.shots).length : 0,
    };
  } catch {}
}

let gitStamp = null;
const gitCheck = spawnSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: rootDir, encoding: 'utf8' });
if (gitCheck.status === 0 && gitCheck.stdout.trim()) {
  const branch = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: rootDir, encoding: 'utf8' });
  const status = spawnSync('git', ['status', '--porcelain'], { cwd: rootDir, encoding: 'utf8' });
  gitStamp = {
    commit: gitCheck.stdout.trim(),
    branch: branch.status === 0 ? branch.stdout.trim() : null,
    dirty: Boolean(status.status === 0 && status.stdout.trim()),
  };
}

const packParsed = JSON.parse(packJsonRaw);
const packItem = Array.isArray(packParsed) ? packParsed[0] : packParsed;
const filePaths = (packItem?.files || []).map((f) => f.path).sort();
const treeHash = crypto.createHash('sha256');
for (const rel of filePaths) {
  const abs = path.join(rootDir, rel);
  treeHash.update(rel);
  treeHash.update('\0');
  if (fs.existsSync(abs)) treeHash.update(fs.readFileSync(abs));
  treeHash.update('\0');
}

const manifest = {
  schema: 'teharness.release.stage.v1',
  packageName: pkgName,
  version: pkgVersion,
  tarball: tarballName,
  tarballBytes: Number(tarballBytes),
  unpackedBytes: Number(unpackedBytes),
  fileCount: Number(fileCount),
  sha256: tarballSha256,
  connectorManifest: 'server/vendor/connectors/manifest.json',
  shotsManifest: shotsInfo,
  treeStamp: {
    sha256: treeHash.digest('hex').slice(0, 16),
    git: gitStamp,
  },
  cleanRoomSmoke: {
    passed: true,
    versionMatched: true,
    doctorExitZero: true,
    health200: true,
    stateMeasuredZero: true,
    guiHtml200: true,
    leads200: true,
    oneShotRunExitZero: true,
  },
  stagedAt: new Date().toISOString(),
};

const dest = path.join(outDir, 'RELEASE-MANIFEST.json');
fs.writeFileSync(dest, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(JSON.stringify(manifest));
NODE_MANIFEST

echo ""
echo "RELEASE STAGE COMPLETE: ${TARBALL_PATH}"
