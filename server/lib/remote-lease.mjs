export const REMOTE_HEARTBEAT_MS = 5_000;
export const REMOTE_LEASE_MS = 30_000;
// Live SSH sessions use a 90 s lease (1.5x OpenSSH ServerAlive 15s x 4 = 60s) so transient
// hub disk-I/O stalls or network route switches do not falsely kill healthy remote CLIs.
export const REMOTE_LIVE_LEASE_MS = 90_000;
export const REMOTE_HEARTBEAT = 'TEHARNESS_HEARTBEAT';
const TOKEN = /^[a-f0-9]{32}$/;
const BOOT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function validRemoteLease(value) {
  return Boolean(value && TOKEN.test(value.token) && Number.isSafeInteger(value.pid) && value.pid > 1
    && /^\d+$/.test(value.startTime) && BOOT_ID.test(value.bootId)
    && typeof value.command === 'string' && /^\/[^\r\n\t\0]+$/.test(value.command));
}

export function parseRemoteLease(line, token) {
  if (!line.startsWith('TEHARNESS_REMOTE_ID=')) return null;
  const [presented, pid, startTime, bootId, command, extra] = line.slice('TEHARNESS_REMOTE_ID='.length).split('\t');
  const value = { token: presented, pid: /^\d+$/.test(pid || '') ? Number(pid) : 0, startTime, bootId, command };
  return extra === undefined && presented === token && validRemoteLease(value) ? value : null;
}

// Bash controls its own verified, separate session. The stdin reader appends
// payload lines to a regular spool file and refreshes the heartbeat timestamp
// without ever blocking on the CLI's FIFO; a dedicated feeder drains the spool
// into the FIFO, and the watchdog stays independent of both.
export const REMOTE_LEASE_WRAPPER = `
set -u
owner=$$
token=$1
shift
line=$(cat "/proc/$owner/stat") || exit 125
read -r -a fields <<< "${'${line##*) }'}"
[[ ${'${fields[2]:-}'} == "$owner" && ${'${fields[3]:-}'} == "$owner" && ${'${fields[19]:-}'} =~ ^[0-9]+$ ]] || exit 125
boot=$(cat /proc/sys/kernel/random/boot_id) || exit 125
exe=$(readlink "/proc/$owner/exe") || exit 125
dir=$(mktemp -d "${'${TMPDIR:-/tmp}'}/teharness-lease.XXXXXXXX") || exit 125
fifo=$dir/input
stamp=$dir/heartbeat
spool=$dir/spool
eof_flag=$dir/eof
owner_tag="$owner:${'${fields[19]}'}:$boot"
if ! mkfifo "$fifo" || ! touch "$stamp" || ! : > "$spool" || ! printf '%s\\t%s\\t%s\\n' "$owner" "${'${fields[19]}'}" "$boot" > "$dir/owner"; then
  rm -rf -- "$dir" 2>/dev/null || :
  exit 125
fi
kill_detached() {
  local ef dp st
  local -a sf matches
  matches=(/proc/[0-9]*/environ)
  [[ -e "${'${matches[0]:-}'}" ]] || return 0
  while IFS= read -r ef; do
    [[ -n "$ef" ]] || continue
    dp=${'${ef#/proc/}'}
    dp=${'${dp%/environ}'}
    [[ "$dp" == "$owner" || "$dp" == "$$" ]] && continue
    st=$(cat "/proc/$dp/stat" 2>/dev/null || true)
    read -r -a sf <<< "${'${st##*) }'}"
    [[ "${'${sf[0]:-}'}" == Z || "${'${sf[2]:-}'}" == "$owner" || "${'${sf[3]:-}'}" == "$owner" ]] && continue
    kill -KILL "$dp" 2>/dev/null || :
  done < <(grep -l -z -F -x -- "TEHARNESS_LEASE_OWNER=$owner_tag" "${'${matches[@]}'}" 2>/dev/null || :)
}
shutdown() {
  kill_detached
  rm -rf -- "$dir" 2>/dev/null || :
  kill -KILL -- "-$owner"
}
trap shutdown EXIT HUP TERM INT
# sshd can close its stderr pipe before stdin reaches EOF. Keep SIGPIPE from
# a diagnostic write inside the subshell so the caller always runs cleanup.
report() ( printf "$@" >&2 )
report 'TEHARNESS_REMOTE_PID=%s\\n' "$owner" || exit 125
report 'TEHARNESS_REMOTE_ID=%s\\t%s\\t%s\\t%s\\t%s\\n' "$token" "$owner" "${'${fields[19]}'}" "$boot" "$exe" || exit 125
exec 3<&0
# Dedicated FIFO feeder: if the CLI stops reading stdin (>64 KB pipe buffer),
# only this feeder blocks on >"$fifo" while the stdin reader keeps touching $stamp.
(
  exec 4>"$fifo" 5<"$spool"
  while :; do
    if IFS= read -r payload <&5; then
      printf '%s\\n' "$payload" >&4 || break
    elif [[ -e "$eof_flag" || ! -d "$dir" ]]; then
      break
    else
      command sleep 0.02
    fi
  done
) </dev/null 3<&- &
feeder=$!
(
  while IFS= read -r line <&3; do
    touch "$stamp" || break
    if [[ "$line" != 'TEHARNESS_HEARTBEAT' ]]; then
      printf '%s\\n' "$line" >> "$spool" || break
      if [[ "${'${TEHARNESS_REMOTE_SINGLE_LINE_STDIN:-0}'}" == 1 ]]; then
        : > "$eof_flag" 2>/dev/null || :
      fi
    fi
  done
  : > "$eof_flag" 2>/dev/null || :
  for ((i=0; i<25; i++)); do
    kill -0 "$feeder" 2>/dev/null || break
    command sleep 0.02
  done
  report 'TEHARNESS_REMOTE_LEASE_EXPIRED=%s\\n' "$token"
  shutdown
) </dev/null &
(
  lease_sec=\${TEHARNESS_REMOTE_LEASE_SEC:-${REMOTE_LEASE_MS / 1000}}
  [[ "$lease_sec" =~ ^[1-9][0-9]*$ ]] || lease_sec=${REMOTE_LEASE_MS / 1000}
  while sleep 1; do
    last=$(stat -c %Y "$stamp") || break
    now=$(date +%s) || break
    ((now < last || now - last < lease_sec)) || break
  done
  report 'TEHARNESS_REMOTE_LEASE_EXPIRED=%s\\n' "$token"
  shutdown
) </dev/null 3<&- &
TEHARNESS_LEASE_OWNER="$owner_tag" "$@" <"$fifo" 3<&- &
cli=$!
wait "$cli"
rc=$?
report 'TEHARNESS_REMOTE_EXIT=%s\\t%s\\n' "$token" "$rc"
shutdown
`;

export const REMOTE_STOP_SCRIPT = `
p=$1
expectedStart=$2
expectedBoot=$3
expectedExe=$4
boot=$(cat /proc/sys/kernel/random/boot_id) || { echo teharness-stop=unverified; exit; }
if [[ ! "$boot" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]]; then echo teharness-stop=unverified; exit; fi
if [[ "$boot" != "$expectedBoot" ]]; then echo teharness-stop=clean; exit; fi
owner_tag="$p:$expectedStart:$expectedBoot"
owner_record=$(printf '%s\\t%s\\t%s' "$p" "$expectedStart" "$expectedBoot")
find_detached() {
  local ef dp st
  local -a sf matches
  matches=(/proc/[0-9]*/environ)
  [[ -e "${'${matches[0]:-}'}" ]] || return 0
  while IFS= read -r ef; do
    [[ -n "$ef" ]] || continue
    dp=${'${ef#/proc/}'}
    dp=${'${dp%/environ}'}
    [[ "$dp" == "$$" || "$dp" == "$p" ]] && continue
    st=$(cat "/proc/$dp/stat" 2>/dev/null || true)
    read -r -a sf <<< "${'${st##*) }'}"
    [[ "${'${sf[0]:-}'}" == Z ]] && continue
    printf '%s\\n' "$dp"
  done < <(grep -l -z -F -x -- "TEHARNESS_LEASE_OWNER=$owner_tag" "${'${matches[@]}'}" 2>/dev/null || :)
}
cleanup_lease_dirs() {
  local d rec
  for d in "${'${TMPDIR:-/tmp}'}"/teharness-lease.*; do
    [[ -d "$d" && -f "$d/owner" ]] || continue
    rec=$(cat "$d/owner" 2>/dev/null || true)
    if [[ "$rec" == "$owner_record" ]]; then
      rm -rf -- "$d" 2>/dev/null || :
    fi
  done
}
group_state() {
  local listing
  listing=$(ps -eo pgid=,sid=,stat=) || return 2
  awk -v p="$p" '
    NF != 3 || $1 !~ /^[0-9]+$/ || $2 !~ /^[0-9]+$/ { invalid=1 }
    $2 == p && $3 !~ /^Z/ { found=1 }
    END { exit (invalid || NR == 0 ? 2 : !found) }' <<< "$listing"
  local rc=$?
  if ((rc == 1)); then
    local detached
    detached=$(find_detached)
    if [[ -n "$detached" ]]; then return 0; fi
  fi
  return $rc
}
if [[ -e "/proc/$p" ]]; then
  line=$(cat "/proc/$p/stat") || { echo teharness-stop=unverified; exit; }
  read -r -a fields <<< "${'${line##*) }'}"
  if [[ ! ${'${fields[19]:-}'} =~ ^[0-9]+$ ]]; then echo teharness-stop=unverified; exit; fi
  if [[ "${'${fields[19]:-}'}" != "$expectedStart" ]]; then echo teharness-stop=not-ours; exit; fi
  if [[ "${'${fields[0]:-}'}" != Z ]]; then
    exe=$(readlink "/proc/$p/exe") || { echo teharness-stop=unverified; exit; }
    if [[ "$exe" != "$expectedExe" || "${'${fields[2]:-}'}" != "$p" || "${'${fields[3]:-}'}" != "$p" ]]; then
      echo teharness-stop=not-ours
      exit
    fi
    kill -KILL -- "-$p" 2>/dev/null || :
  fi
fi
for dp in $(find_detached); do
  kill -KILL "$dp" 2>/dev/null || :
done
cleanup_lease_dirs
for ((i=0; i<20; i++)); do
  group_state
  rc=$?
  if ((rc == 1)); then cleanup_lease_dirs; echo teharness-stop=clean; exit; fi
  if ((rc != 0)); then echo teharness-stop=unverified; exit; fi
  for dp in $(find_detached); do
    kill -KILL "$dp" 2>/dev/null || :
  done
  sleep 0.1
done
echo teharness-stop=left
`;
