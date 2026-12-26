#!/usr/bin/env bash
# TE_GPU business layer — end-to-end local test.
#
# Phase A: hermetic simulator vendor (no credits burned, always runs)
# Phase B: REAL Colab vendor (only when TEGPU_TEST_COLAB=1; burns a little
#          credit; allocates colab slot 1 or 2 and releases it afterwards)
# Phase C: CLI surface against the sim server
#
# Usage: bash test/e2e_local.sh
set -u
cd "$(dirname "$0")/.."
ROOT=$(pwd)

free_port() {
  python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'
}
SIM_PORT=${SIM_PORT:-$(free_port)}
COLAB_PORT=${COLAB_PORT:-$(free_port)}
TEGPU_TEST_COLAB=${TEGPU_TEST_COLAB:-0}

PASS=0 FAIL=0
ok()   { PASS=$((PASS+1)); echo "  ✔ $1"; }
bad()  { FAIL=$((FAIL+1)); echo "  ✘ $1"; }
step() { echo; echo "── $1 ──"; }

testdir=$(mktemp -d)
SIM_PID=""
COLAB_PID=""
CLEANUP_DONE=0

cleanup() {
  [ "$CLEANUP_DONE" = "1" ] && return
  CLEANUP_DONE=1
  echo
  echo "── cleanup ──"
  if [ -n "${cid:-}" ] && [ -n "$COLAB_PID" ] && kill -0 "$COLAB_PID" 2>/dev/null; then
    if ! curl -fsS -m 120 -X DELETE "http://127.0.0.1:$COLAB_PORT/v1/instances/$cid" >/dev/null; then
      echo "Release unconfirmed for $cid. Retaining server and test state at $testdir." >&2
      return
    fi
  fi
  for pid in $SIM_PID $COLAB_PID; do
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
  rm -rf -- "$testdir"
  # Safety net: the server workers die with the server; colab slots get torn
  # down by the test itself. This hook exists for manual recovery only —
  # inspect `te-instance-manager list` / manager status if a slot is stuck.
}
trap cleanup EXIT

# ---------- helpers ----------
http() { # method url [data]
  local method="$1" url="$2" data="${3-}"
  if [ -n "$data" ]; then
    curl -fsS -m 30 -X "$method" -H "Content-Type: application/json" -d "$data" "$url"
  else
    curl -fsS -m 30 -X "$method" "$url"
  fi
}
http_code() { # method url [data]
  local method="$1" url="$2" data="${3-}"
  if [ -n "$data" ]; then
    curl -s -o /dev/null -w '%{http_code}' -m 30 -X "$method" -H "Content-Type: application/json" -d "$data" "$url"
  else
    curl -s -o /dev/null -w '%{http_code}' -m 30 -X "$method" "$url"
  fi
}

# ---------- Phase A: simulator ----------
step "Phase A — hermetic simulator (port $SIM_PORT)"
python3 - "$ROOT" "$SIM_PORT" "$testdir" <<'PY'
import json, sys
root, port = sys.argv[1], int(sys.argv[2])
cfg = json.load(open(f"{root}/config/business.json"))
cfg["port"] = port
cfg["state_dir"] = sys.argv[3] + "/sim-state"
cfg["vendor"] = "sim"
json.dump(cfg, open(sys.argv[3] + "/sim-config.json", "w"))
PY
TEGPU_VENDOR=sim python3 server/tegpu_server.py --config "$testdir/sim-config.json" \
  > "$testdir/sim-server.log" 2>&1 &
SIM_PID=$!

for i in $(seq 1 30); do
  http "GET" "http://127.0.0.1:$SIM_PORT/health" >/dev/null 2>&1 && break
  sleep 0.5
done

kill -0 "$SIM_PID" 2>/dev/null || { bad "simulator server could not bind"; exit 1; }
code=$(http_code GET "http://127.0.0.1:$SIM_PORT/health")
[ "$code" = "200" ] && ok "health 200" || bad "health $code"

cat=$(http GET "http://127.0.0.1:$SIM_PORT/v1/catalog")
n=$(echo "$cat" | python3 -c 'import json,sys; print(len(json.load(sys.stdin)["gpus"]))' 2>/dev/null || echo 0)
[ "$n" -ge 6 ] && ok "catalog lists $n gpus" || bad "catalog count $n"

retail=$(echo "$cat" | python3 -c 'import json,sys; g=json.load(sys.stdin)["gpus"]; print(g[0].get("retail_usd_hr"))' 2>/dev/null)
[ "$retail" != "None" ] && ok "sim pricing merged into catalog (t4 retail=$retail)" || bad "no retail price in catalog"

# max_instances is 2 in config: create two, third must 409
r1=$(http POST "http://127.0.0.1:$SIM_PORT/v1/instances" '{"gpu_id":"t4"}')
id1=$(echo "$r1" | python3 -c 'import json,sys; print(json.load(sys.stdin)["instance"]["id"])' 2>/dev/null)
[ -n "$id1" ] && ok "created $id1 (202)" || bad "create failed: $r1"
r2=$(http POST "http://127.0.0.1:$SIM_PORT/v1/instances" '{"gpu_id":"l4"}')
id2=$(echo "$r2" | python3 -c 'import json,sys; print(json.load(sys.stdin)["instance"]["id"])' 2>/dev/null)
[ -n "$id2" ] && ok "created $id2 (202)" || bad "create failed: $r2"

code=$(http_code POST "http://127.0.0.1:$SIM_PORT/v1/instances" '{"gpu_id":"a100"}')
[ "$code" = "409" ] && ok "instance limit enforced (409)" || bad "limit not enforced ($code)"

# wait for both running
for i in $(seq 1 20); do
  s1=$(http GET "http://127.0.0.1:$SIM_PORT/v1/instances/$id1" | python3 -c 'import json,sys; print(json.load(sys.stdin)["instance"]["status"])' 2>/dev/null)
  [ "$s1" = "running" ] && break
  sleep 0.5
done
[ "$s1" = "running" ] && ok "sim instance reached running" || bad "sim instance status=$s1"

ep=$(http GET "http://127.0.0.1:$SIM_PORT/v1/instances/$id1" | python3 -c 'import json,sys; print(json.load(sys.stdin)["instance"]["endpoint_url"])' 2>/dev/null)
[[ "$ep" == http://127.0.0.1:*/v1 ]] && ok "endpoint url shaped correctly ($ep)" || bad "bad endpoint $ep"

code=$(http_code GET "http://127.0.0.1:$SIM_PORT/v1/instances/nope")
[ "$code" = "404" ] && ok "unknown instance 404" || bad "404 check $code"

d1=$(http_code DELETE "http://127.0.0.1:$SIM_PORT/v1/instances/$id1")
[ "$d1" = "200" ] && ok "delete $id1 -> 200" || bad "delete $d1"
st=$(http GET "http://127.0.0.1:$SIM_PORT/v1/instances/$id1" | python3 -c 'import json,sys; print(json.load(sys.stdin)["instance"]["status"])' 2>/dev/null)
[ "$st" = "terminated" ] && ok "instance state terminated" || bad "post-delete status $st"

d2=$(http_code DELETE "http://127.0.0.1:$SIM_PORT/v1/instances/$id2")
[ "$d2" = "200" ] && ok "delete $id2 -> 200" || bad "delete $d2"

# ---------- Phase C: CLI against sim ----------
step "Phase C — CLI surface (sim)"
export TEGPU_CONFIG="$testdir/sim-config.json"
cli() { python3 cli/te-instance-manager "$@"; }
out=$(cli catalog --json 2>&1) && echo "$out" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert len(d["gpus"])>=6' 2>/dev/null \
  && ok "cli catalog --json" || bad "cli catalog: $(echo "$out" | head -3)"
out=$(cli list --json 2>&1) && ok "cli list --json" || bad "cli list: $(echo "$out" | head -3)"
out=$(cli doctor 2>&1) && ok "cli doctor" || bad "cli doctor: $(echo "$out" | tail -3)"
created=$(node bin/te-instance-manager.js --json create t4 --wait 10)
sim_id=$(python3 -c 'import json,sys; print(json.load(sys.stdin)["instance"]["id"])' <<< "$created")
if [ -n "$sim_id" ]; then
  ok "npm CLI create returned ready JSON"
  cli delete "$sim_id" --json | python3 -c 'import json,sys; assert json.load(sys.stdin)["status"] == "terminated"' \
    && ok "CLI delete returned confirmed JSON" || bad "CLI delete JSON"
else
  bad "CLI create JSON"
fi
unset TEGPU_CONFIG

# ---------- Phase B: real colab ----------
if [ "$TEGPU_TEST_COLAB" != "1" ]; then
  step "Phase B — real Colab skipped (set TEGPU_TEST_COLAB=1 to opt in)"
else
  step "Phase B — REAL Colab (port $COLAB_PORT; burns a little credit; slot 1 or 2 only)"
  python3 - "$ROOT" "$COLAB_PORT" "$testdir" <<'PY'
import json, sys
root = __import__("os").path.abspath(__import__("sys").argv[1])
cfg = json.load(open(f"{root}/config/business.json"))
cfg["port"] = int(sys.argv[2])
cfg["retry_on_503"] = False
profile = __import__("os").environ.get("TEGPU_TEST_COLAB_PROFILE")
if profile:
    cfg["colab_profile"] = profile
cfg["state_dir"] = sys.argv[3] + "/colab-state"
json.dump(cfg, open(sys.argv[3] + "/colab-config.json", "w"))
PY
  python3 server/tegpu_server.py --config "$testdir/colab-config.json" \
    > "$testdir/colab-server.log" 2>&1 &
  COLAB_PID=$!

  for i in $(seq 1 40); do
    http "GET" "http://127.0.0.1:$COLAB_PORT/health" >/dev/null 2>&1 && break
    sleep 0.5
  done
  kill -0 "$COLAB_PID" 2>/dev/null || { bad "Colab test server could not bind"; exit 1; }
  code=$(http_code GET "http://127.0.0.1:$COLAB_PORT/health")
  [ "$code" = "200" ] && ok "real-colab server health 200" || bad "health $code ($(tail -2 "$testdir/colab-server.log"))"

  pr=$(http GET "http://127.0.0.1:$COLAB_PORT/v1/pricing")
  ntargets=$(echo "$pr" | python3 -c 'import json,sys; d=json.load(sys.stdin); t=(d.get("targets") or {}); print(len(t))' 2>/dev/null || echo 0)
  [ "$ntargets" -ge 4 ] && ok "live pricing returned $ntargets targets" || bad "pricing targets $ntargets"

  cat=$(http GET "http://127.0.0.1:$COLAB_PORT/v1/catalog")
  if printf '%s\n' "$cat" | python3 -c 'import json,sys; g={x["id"]:x for x in json.load(sys.stdin)["gpus"]}; assert g["t4"].get("retail_usd_hr") is None'; then
    ok "Colab catalog does not invent a USD rate"
  else
    bad "Colab rate must come from the live CU meter"
  fi

  step "Phase B.1 — real provision (t4, waits for model boot; up to ~20min)"
  r=$(http POST "http://127.0.0.1:$COLAB_PORT/v1/instances" '{"gpu_id":"t4"}')
  cid=$(echo "$r" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("instance",{}).get("id",""))' 2>/dev/null)
  if [ -z "$cid" ]; then bad "create failed: $r"; else
    ok "created $cid (202, provisioning)"
    status="provisioning"
    for i in $(seq 1 260); do  # ~21.5 min max
      sleep 5
      rec=$(http GET "http://127.0.0.1:$COLAB_PORT/v1/instances/$cid" 2>/dev/null)
      status=$(echo "$rec" | python3 -c 'import json,sys; print(json.load(sys.stdin)["instance"]["status"])' 2>/dev/null || echo "?")
      case "$status" in running|error|release_failed|stopped|terminated) break ;; esac
      if [ $((i % 12)) -eq 0 ]; then echo "    ...still $status (${i}x5s)"; fi
    done
    if [ "$status" = "running" ]; then
      ok "REAL Colab instance running"
      cep=$(echo "$rec" | python3 -c 'import json,sys; print(json.load(sys.stdin)["instance"]["endpoint_url"])' 2>/dev/null)
      echo "    endpoint: $cep"
      # Probe the actual served model API through the tunnel (warning-level checks)
      models=$(curl -fsS -m 20 "$cep/models" 2>/dev/null | python3 -c 'import json,sys; d=json.load(sys.stdin); print(",".join(m.get("id","?") for m in d.get("data",[])[:3]))' 2>/dev/null || echo "")
      if [ -n "$models" ]; then
        ok "tunnel serves /v1/models: $models"
        m0=$(echo "$models" | cut -d, -f1)
        chat=""; raw=""
        for attempt in 1 2 3; do  # first inference after boot can be cold/slow
          raw=$(curl -fsS -m 120 "$cep/chat/completions" -H "X-TE-Effort: off" -H "Content-Type: application/json" \
            -d "{\"model\":\"$m0\",\"messages\":[{\"role\":\"user\",\"content\":\"Say OK.\"}],\"reasoning_effort\":\"none\",\"max_tokens\":64}" 2>/dev/null || true)
          chat=$(echo "$raw" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["choices"][0]["message"]["content"].strip()[:40])' 2>/dev/null || true)
          [ -n "$chat" ] && break
          echo "    chat probe attempt $attempt failed: $(echo "$raw" | head -c 200)"
          sleep 5
        done
        if [ -n "$chat" ]; then ok "chat completion works: \"$chat\""; else bad "chat completion probe failed (last: ${raw:0:200})"; fi
      else
        bad "/v1/models probe failed through tunnel"
      fi
      step "Phase B.2 — real teardown"
      d=$(http_code DELETE "http://127.0.0.1:$COLAB_PORT/v1/instances/$cid")
      [ "$d" = "200" ] && ok "delete -> 200" || bad "delete $d"
      sleep 3
      st=$(http GET "http://127.0.0.1:$COLAB_PORT/v1/instances/$cid" | python3 -c 'import json,sys; print(json.load(sys.stdin)["instance"]["status"])' 2>/dev/null)
      [ "$st" = "terminated" ] && ok "instance terminated in state store" || bad "status $st"
    else
      bad "real provision ended status=$status ($(echo "$rec" | python3 -c 'import json,sys; print(json.load(sys.stdin)["instance"].get("error"))' 2>/dev/null))"
    fi
  fi
fi

echo
echo "════════════════════════════════════"
echo " PASS=$PASS FAIL=$FAIL"
[ "$FAIL" = "0" ] && echo " ALL TESTS PASSED" || echo " SOME TESTS FAILED"
exit $((FAIL > 0 ? 1 : 0))
