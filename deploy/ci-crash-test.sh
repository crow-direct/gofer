#!/bin/bash
set -euo pipefail
[ "${CI:-}" = true ] || [ "${GITHUB_ACTIONS:-}" = true ] || [ "${1:-}" = --disposable-machine ] || { echo "ci-crash-test: runs only on a disposable CI machine" >&2; exit 1; }
HERE="$(cd "$(dirname "$0")" && pwd)"
BASE="$(mktemp -d /tmp/ops-agent-crash.XXXXXX)"
fail() { printf 'ci-crash-test: FAIL: %s\n' "$*" >&2; exit 1; }

setup() {
  T="$(mktemp -d "$BASE/t.XXXXXX")"
  mkdir -p "$T/units" "$T/var/gofer/gofer/state" "$T/srv/gofer/src" "$T/srv/gofer.prev" "$T/etc" "$T/lib" "$T/user" "$T/group"
  touch "$T/units/gofer.service" "$T/units/gofer-mirror.service" "$T/units/gofer-mirror.timer" "$T/user/gofer" "$T/group/gofer" "$T/lib/gofer.refs"
  echo '{"count":3}' > "$T/var/gofer/gofer/state/purchases.json"
  echo log > "$T/var/gofer/gofer/state/gofer.log"
  echo 1 > "$T/var/gofer/gofer/state/gofer.lock"
  echo config > "$T/etc/gofer-config.json"
  sed -n '/^check_old_home() {/,/^}/p; /^migrate() {/,/^}/p' "$HERE/install.sh" | sed "s#/etc/systemd/system#$T/units#g" > "$T/migrate.sh"
}

cat > "$BASE/once.sh" <<'EOF'
set -euo pipefail
SRV=$T/srv ETC=$T/etc LIB=$T/lib NAME=ops-agent OLD=gofer HOME_DIR=$T/var/ops-agent OLD_HOME=$T/var/gofer
die() { echo "die: $*"; exit 1; }
say() { :; }
systemctl() { :; }
pgrep() { return 1; }
id() { [ -e "$T/user/$2" ]; }
getent() { [ -e "$T/group/$2" ]; }
usermod() { mv "$T/user/$5" "$T/user/$2"; }
groupmod() { mv "$T/group/$3" "$T/group/$2"; }
. "$T/migrate.sh"
n=0
if [ "$CRASH" -gt 0 ]; then set -T; trap 'n=$((n+1)); if [ $n -ge "$CRASH" ]; then exit 99; fi' DEBUG; fi
migrate
trap - DEBUG
EOF
once() { T="$T" CRASH="$1" bash "$BASE/once.sh" > "$T/out" 2>&1; }

good() {
  [ "$(cat "$T/var/ops-agent/ops-agent/state/purchases.json")" = '{"count":3}' ] && [ -f "$T/var/ops-agent/ops-agent/state/ops-agent.log" ] &&
    [ ! -e "$T/var/ops-agent/ops-agent/state/gofer.lock" ] && [ ! -e "$T/var/gofer" ] && [ -f "$T/etc/ops-agent-config.json" ] &&
    [ -f "$T/srv/gofer" ] && [ -d "$T/srv/ops-agent/src" ] && [ -e "$T/user/ops-agent" ] && [ -e "$T/group/ops-agent" ] && [ -z "$(ls "$T/units")" ]
}

i=1
while :; do
  setup
  rc=0; once "$i" || rc=$?
  if [ "$rc" = 0 ]; then good || fail "an uninterrupted run left the wrong layout"; break; fi
  [ "$rc" = 99 ] || { cat "$T/out"; fail "step $i ended with $rc"; }
  if [ ! -e "$T/var/gofer/gofer/state/purchases.json" ] || [ ! -e "$T/user/gofer" ]; then
    [ -f "$T/srv/gofer" ] || fail "at step $i the user or the state has moved and the guard file is missing"
  fi
  once 0 || { cat "$T/out"; fail "a second run after step $i failed"; }
  good || { find "$T"; fail "a second run after step $i left the wrong layout"; }
  i=$((i + 1))
done
[ "$i" -gt 50 ] || fail "only $((i - 1)) crash points were tried"
echo "ci-crash-test: ok: a second run recovers from each of $((i - 1)) crash points with the counts kept, and the guard file is always there before the user or the state moves"
