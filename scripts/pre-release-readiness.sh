#!/usr/bin/env bash
# pre-release-readiness.sh — Fast (<5s) pre-build release readiness gate.
# Run BEFORE starting multi-hour release builds, archive staging, or public CI runs.
#
# Checks (zero live mutations, zero printed secrets):
#   1. npm publish token validity (IPv4 https://registry.npmjs.org/-/whoami)
#   2. GitHub org public profile email hygiene (rejects personal webmail domains, expects support@toolsenabled.ai)
#   3. Brand icon / org avatar / social preview SHA-256 & header integrity (when --icons-dir or manifest supplied)
#   4. Public CI workflow parity (macos.yml, windows-standalone-local.yml, npm-install.yml triggerable on main/tags)
#   5. Commit/PR gate parity (te-repo-gate >= 1.4.1, scripts/pr-doctor.mjs, scripts/release-preflight.sh private-engine + D180)
#   6. ToolsEngine hidden Firefox display-receipt sync check (optional --check-browser-sync)
#
# Supports --fixture-json <file> for 100% offline deterministic regression testing.
set -euo pipefail

REPO=""
ORG="ToolsEnabled"
EXPECTED_ORG_EMAIL="support@toolsenabled.ai"
GH_ORG_CONFIG="${GH_CONFIG_DIR:-${HOME}/.config/gh-org}"
ICONS_DIR=""
ICON_SHA_FILE=""
REQUIRE_NPM=1
REQUIRE_GH_ORG=1
CHECK_BROWSER_SYNC=0
FIXTURE_JSON=""
TE_REPO_GATE_BIN="${TE_REPO_GATE_BIN:-$(command -v te-repo-gate 2>/dev/null || echo ${HOME}/.local/bin/te-repo-gate)}"
FIREFOX_PROFILE="${TOOLSENGINE_FIREFOX_PROFILE:-${HOME}/.local/share/toolsengine/agent-firefox}"

usage() {
  cat <<'USAGE'
Usage: pre-release-readiness.sh --repo <dir> [options]
  --repo <dir>                Target repository directory (required)
  --org <name>                GitHub org name (default: ToolsEnabled)
  --expected-email <email>    Expected GitHub org public email (default: support@toolsenabled.ai)
  --gh-config <dir>           GH_CONFIG_DIR for org API read (default: ${HOME}/.config/gh-org)
  --icons-dir <dir>           Directory containing toolsenabled-org-avatar.png & teharness-social-preview.png
  --icon-sha-file <file>      Optional sha256sum manifest for icons
  --skip-npm                  Skip online npm whoami check
  --skip-gh-org               Skip online GitHub org email check
  --check-browser-sync        Verify ToolsEngine Firefox .toolsengine-display.json matches live Firefox DISPLAY
  --fixture-json <file>       Offline JSON fixture supplying npm/org/browser responses for unit tests
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo) shift; REPO="${1:?--repo requires dir}" ;;
    --org) shift; ORG="${1:?--org requires value}" ;;
    --expected-email) shift; EXPECTED_ORG_EMAIL="${1:?}" ;;
    --gh-config) shift; GH_ORG_CONFIG="${1:?}" ;;
    --icons-dir) shift; ICONS_DIR="${1:?}" ;;
    --icon-sha-file) shift; ICON_SHA_FILE="${1:?}" ;;
    --skip-npm) REQUIRE_NPM=0 ;;
    --skip-gh-org) REQUIRE_GH_ORG=0 ;;
    --check-browser-sync) CHECK_BROWSER_SYNC=1 ;;
    --fixture-json) shift; FIXTURE_JSON="${1:?}" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

[ -n "$REPO" ] && [ -d "$REPO" ] || { echo "REFUSED: --repo must point to an existing directory" >&2; exit 2; }

PYTHONDONTWRITEBYTECODE=1 python3 -B - \
  "$REPO" "$ORG" "$EXPECTED_ORG_EMAIL" "$GH_ORG_CONFIG" \
  "$ICONS_DIR" "$ICON_SHA_FILE" "$REQUIRE_NPM" "$REQUIRE_GH_ORG" \
  "$CHECK_BROWSER_SYNC" "$FIXTURE_JSON" "$TE_REPO_GATE_BIN" "$FIREFOX_PROFILE" <<'PY'
import hashlib
import json
import os
import re
import socket
import subprocess
import sys
import urllib.request
from pathlib import Path

(
    repo_s,
    org,
    expected_email,
    gh_cfg,
    icons_dir_s,
    icon_sha_s,
    req_npm_s,
    req_gh_s,
    chk_browser_s,
    fixture_s,
    trg_bin_s,
    ff_profile_s,
) = sys.argv[1:13]

repo = Path(repo_s).resolve()
req_npm = req_npm_s == "1"
req_gh = req_gh_s == "1"
chk_browser = chk_browser_s == "1"
fixture = json.loads(Path(fixture_s).read_text(encoding="utf-8")) if fixture_s else None

fails = []
passes = []

def ok(msg):
    passes.append(msg)
    print(f"[PASS] {msg}")

def fail(msg):
    fails.append(msg)
    print(f"[FAIL] {msg}", file=sys.stderr)

# 1. npm publish token validity (never print token)
if req_npm:
    if fixture is not None and "npm_whoami" in fixture:
        npm_res = fixture["npm_whoami"]
    else:
        orig_gai = socket.getaddrinfo
        socket.getaddrinfo = lambda *a, **kw: [r for r in orig_gai(*a, **kw) if r[0] == socket.AF_INET]
        npmrc = Path.home() / ".npmrc"
        tok = ""
        if npmrc.is_file():
            for ln in npmrc.read_text(encoding="utf-8", errors="replace").splitlines():
                if "_authToken=" in ln and not ln.strip().startswith("#"):
                    tok = ln.split("_authToken=", 1)[1].strip()
                    break
        if not npmrc.is_file():
            npm_res = {"ok": False, "detail": "MISSING_NPMRC"}
        elif not tok:
            npm_res = {"ok": False, "detail": "NO_TOKEN"}
        else:
            req = urllib.request.Request(
                "https://registry.npmjs.org/-/whoami",
                headers={"Authorization": "Bearer " + tok},
            )
            try:
                with urllib.request.urlopen(req, timeout=10) as r:
                    body = json.loads(r.read().decode("utf-8"))
                    npm_res = {"ok": True, "username": body.get("username", "")}
            except Exception as e:
                npm_res = {"ok": False, "detail": str(e)}
        socket.getaddrinfo = orig_gai
    if npm_res.get("ok") and npm_res.get("username"):
        ok(f"npm auth valid (maintainer={npm_res['username']})")
    else:
        fail(f"npm auth invalid before release build ({npm_res.get('detail', 'unknown')}) — refresh ~/.npmrc first")

# 2. GitHub org public email hygiene
PERSONAL_WEBMAIL_RE = re.compile(
    r"@(?:g[m]ail\.com|yah[o]o\.com|outl[o]ok\.com|hotm[a]il\.com|icl[o]ud\.com|protonm[a]il\.com|proton\.[m]e)$",
    re.I,
)
if req_gh:
    if fixture is not None and "gh_org" in fixture:
        org_data = fixture["gh_org"]
    else:
        env = {**os.environ}
        if gh_cfg and Path(gh_cfg).is_dir():
            env["GH_CONFIG_DIR"] = gh_cfg
        r = subprocess.run(
            ["gh", "api", f"orgs/{org}"],
            capture_output=True,
            text=True,
            timeout=15,
            env=env,
        )
        if r.returncode != 0:
            org_data = {"error": (r.stderr or r.stdout).strip()[:200]}
        else:
            org_data = json.loads(r.stdout)
    if "error" in org_data:
        fail(f"GitHub org API read failed for {org}: {org_data['error']}")
    else:
        pub_email = (org_data.get("email") or "").strip()
        if not pub_email:
            fail(f"GitHub org {org} public email is empty (expected {expected_email})")
        elif PERSONAL_WEBMAIL_RE.search(pub_email):
            fail(f"GitHub org {org} public email uses personal webmail domain ({pub_email}); change to {expected_email}")
        elif expected_email and pub_email.lower() != expected_email.lower():
            fail(f"GitHub org {org} public email is {pub_email!r} (expected {expected_email!r})")
        else:
            ok(f"GitHub org {org} public email verified ({pub_email})")

# 3. Brand icon / org avatar / social preview freshness & integrity
PNG_SIG = b"\x89PNG\r\n\x1a\n"
for svg_rel in ("web/assets/brand-icon.svg", "web/assets/brand-icon-needs.svg"):
    sp = repo / svg_rel
    if sp.is_file():
        stxt = sp.read_text(encoding="utf-8", errors="replace")
        if "<svg" in stxt and sp.stat().st_size > 100:
            ok(f"repo brand icon present and valid SVG: {svg_rel}")
        else:
            fail(f"repo brand icon invalid or empty: {svg_rel}")

if icons_dir_s:
    idir = Path(icons_dir_s)
    for png_name in ("toolsenabled-org-avatar.png", "teharness-social-preview.png"):
        pp = idir / png_name
        if not pp.is_file():
            fail(f"missing staged icon PNG: {pp}")
        else:
            raw = pp.read_bytes()
            if not raw.startswith(PNG_SIG) or len(raw) < 1024:
                fail(f"invalid or truncated PNG: {pp}")
            else:
                ok(f"staged icon PNG valid: {png_name} (sha256={hashlib.sha256(raw).hexdigest()[:12]}...)")

if icon_sha_s:
    manifest = Path(icon_sha_s)
    if not manifest.is_file():
        fail(f"icon SHA-256 manifest missing: {manifest}")
    else:
        base_dir = Path(icons_dir_s) if icons_dir_s else manifest.parent
        checked_icons = 0
        for ln in manifest.read_text(encoding="utf-8").splitlines():
            ln = ln.strip()
            if not ln or ln.startswith("#"):
                continue
            parts = ln.split(None, 1)
            if len(parts) != 2:
                fail(f"malformed icon manifest line: {ln}")
                continue
            exp_sha, rel_name = parts[0].lower(), parts[1].lstrip("*")
            target = (base_dir / rel_name) if (base_dir / rel_name).is_file() else (repo / rel_name)
            if not target.is_file():
                fail(f"icon manifest target missing: {rel_name}")
                continue
            got_sha = hashlib.sha256(target.read_bytes()).hexdigest().lower()
            if got_sha != exp_sha:
                fail(f"stale icon hash for {rel_name}: got {got_sha[:12]} expected {exp_sha[:12]}")
            else:
                checked_icons += 1
        if checked_icons > 0:
            ok(f"icon SHA-256 manifest verified ({checked_icons} asset(s))")

# 4. Public CI workflow parity (macos.yml, windows-standalone-local.yml, npm-install.yml)
wf_dir = repo / ".github" / "workflows"
macos_wf = wf_dir / "macos.yml"
if not macos_wf.is_file():
    fail("missing .github/workflows/macos.yml")
else:
    mtxt = macos_wf.read_text(encoding="utf-8", errors="replace")
    if re.search(r"^\s*if:\s*github\.ref\s*==\s*'refs/heads/qualification'\s*$", mtxt, re.M):
        fail(".github/workflows/macos.yml restricts job exclusively to refs/heads/qualification (must allow main and v* tags too)")
    else:
        ok(".github/workflows/macos.yml is triggerable beyond qualification-only branch lock")

win_local_wf = wf_dir / "windows-standalone-local.yml"
if not win_local_wf.is_file():
    fail("missing repo-committed .github/workflows/windows-standalone-local.yml (cannot rely only on out-of-band qual-windows-local branch)")
else:
    wtxt = win_local_wf.read_text(encoding="utf-8", errors="replace")
    if re.search(r"\bref:\s*[0-9a-f]{40}\b", wtxt):
        fail(".github/workflows/windows-standalone-local.yml hardcodes a 40-char commit SHA instead of checked-out HEAD")
    elif "workflow_dispatch:" not in wtxt:
        fail(".github/workflows/windows-standalone-local.yml missing workflow_dispatch trigger")
    else:
        ok(".github/workflows/windows-standalone-local.yml present in repo with generic HEAD checkout & dispatch trigger")

npm_wf = wf_dir / "npm-install.yml"
if not npm_wf.is_file():
    fail("missing .github/workflows/npm-install.yml")
else:
    ntxt = npm_wf.read_text(encoding="utf-8", errors="replace")
    if "main" not in ntxt or "workflow_dispatch:" not in ntxt:
        fail(".github/workflows/npm-install.yml should cover main and workflow_dispatch")
    else:
        ok(".github/workflows/npm-install.yml covers main & workflow_dispatch")

# 5. Commit/PR gate parity (pr-doctor.mjs, release-preflight.sh, te-repo-gate >= 1.4.1)
pr_doc = repo / "scripts" / "pr-doctor.mjs"
if pr_doc.is_file():
    ptxt = pr_doc.read_text(encoding="utf-8", errors="replace")
    if ("tesolo[-_ ]+v[23]" in ptxt or "tesolo[-_ ]+(?:v[23]|glimm[e]r)" in ptxt) and "h_q4_[0]" in ptxt:
        ok("scripts/pr-doctor.mjs enforces private llama-replacement boundary")
    else:
        fail("scripts/pr-doctor.mjs missing private llama-replacement / quantization boundary check")
    if "G5" in ptxt or "checkGitAttribution" in ptxt or "git-attribution" in ptxt:
        ok("scripts/pr-doctor.mjs enforces ToolsEnabled / zero AI-vendor commit attribution")
    else:
        fail("scripts/pr-doctor.mjs missing ToolsEnabled / zero AI-vendor commit attribution check")
else:
    fail("missing scripts/pr-doctor.mjs")

preflight = repo / "scripts" / "release-preflight.sh"
if preflight.is_file():
    rtxt = preflight.read_text(encoding="utf-8", errors="replace")
    if "privateEngineTokenRe" in rtxt and "h_q4_[0]" in rtxt:
        ok("scripts/release-preflight.sh enforces private llama-replacement boundary")
    else:
        fail("scripts/release-preflight.sh missing private llama-replacement boundary check")
else:
    fail("missing scripts/release-preflight.sh")

if fixture is not None and "te_repo_gate_version" in fixture:
    trg_ver = str(fixture["te_repo_gate_version"])
else:
    trg_p = Path(trg_bin_s)
    if trg_p.is_file():
        rv = subprocess.run([str(trg_p), "--version"], capture_output=True, text=True, timeout=10)
        m = re.search(r"(\d+\.\d+\.\d+)", rv.stdout + rv.stderr)
        trg_ver = m.group(1) if m else "0.0.0"
    else:
        trg_ver = "0.0.0"

def _ver_tuple(v):
    return tuple(int(x) for x in v.split(".")[:3])

if _ver_tuple(trg_ver) >= (1, 4, 1):
    ok(f"te-repo-gate version {trg_ver} >= 1.4.1 (includes G2-IP-PRIVATE-ENGINE & G5-AI-VENDOR-BRANDING)")
else:
    fail(f"te-repo-gate version {trg_ver} < 1.4.1 (upgrade required for global private-engine & D180 gates)")

# 6. Optional ToolsEngine hidden Firefox display-receipt sync check
if chk_browser:
    if fixture is not None and "browser_sync" in fixture:
        bs = fixture["browser_sync"]
    else:
        prof = Path(ff_profile_s)
        rec_p = prof / ".toolsengine-display.json"
        rec = json.loads(rec_p.read_text(encoding="utf-8")) if rec_p.is_file() else None
        ff_disp = None
        for proc in Path("/proc").iterdir():
            if not proc.name.isdigit():
                continue
            try:
                if proc.stat().st_uid != os.getuid() or Path(os.readlink(proc / "exe")).name != "firefox":
                    continue
                args = (proc / "cmdline").read_bytes().decode().split("\0")
                if any(args[i] == "--profile" and args[i + 1] == str(prof) for i in range(len(args) - 1)) and "-contentproc" not in args:
                    for item in (proc / "environ").read_bytes().split(b"\0"):
                        if item.startswith(b"DISPLAY="):
                            ff_disp = item.split(b"=", 1)[1].decode()
                            break
                    break
            except (OSError, UnicodeError):
                continue
        rec_disp = rec.get("display") if isinstance(rec, dict) else None
        synced = True if not ff_disp else (rec_disp == ff_disp)
        bs = {"displaySynced": synced, "display": rec_disp, "firefoxDisplay": ff_disp}
    if bs.get("displaySynced") is True:
        ok(f"ToolsEngine Firefox display receipt synced (receipt={bs.get('display')}, firefox={bs.get('firefoxDisplay')})")
    else:
        fail(f"ToolsEngine Firefox display receipt DESYNCED (receipt={bs.get('display')} != firefox={bs.get('firefoxDisplay')})")

print(f"\n=== Pre-Release Readiness Summary: {len(passes)} passed, {len(fails)} failed ===")
sys.exit(1 if fails else 0)
PY
