#!/bin/bash
set -euo pipefail
holdback="${1:?holdback commit}"
BEFORE_RENAME=7dd43eb361ee74a9a283aef75df63842b8b4f4a7
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
IN=/srv/crow/incoming
OLD_STATE=/var/lib/gofer/gofer/state
STATE=/var/lib/ops-agent/ops-agent/state
fail() { printf 'ci-upgrade-test: FAIL: %s\n' "$*" >&2; exit 1; }
ok() { printf 'ci-upgrade-test: ok: %s\n' "$*"; }
new_code() { git -C "$ROOT" archive --format=tar HEAD > "$IN/$1.tar"; git -C "$ROOT" rev-parse HEAD > "$IN/$1-commit"; }
old_code() { git -C "$ROOT" archive --format=tar "$BEFORE_RENAME" > "$IN/gofer.tar"; printf '%s\n' "$BEFORE_RENAME" > "$IN/gofer-commit"; }
old_file() { git -C "$ROOT" show "$BEFORE_RENAME:$1"; }

systemctl disable --quiet ops-agent.service ops-agent-mirror.timer
systemctl stop ops-agent-mirror.timer ops-agent-mirror.service ops-agent.service crow-secrets.service crow-heartbeat.timer
rm -rf /etc/systemd/system/ops-agent* /srv/crow/ops-agent* /srv/crow/gofer /etc/crow/ops-agent-config.json /usr/local/lib/crow/ops-agent.refs "${IN:?}"/*
userdel -r ops-agent 2>/dev/null || true
systemctl daemon-reload
! id -u ops-agent >/dev/null 2>&1 && [ ! -e /var/lib/ops-agent ] || fail "the machine still has the new layout"

git -C "$ROOT" fetch --quiet --depth 1 origin "$BEFORE_RENAME"
old_code
old_file config.example.json > "$IN/config.json"
old_file deploy/install.sh > /tmp/old-install.sh
bash /tmp/old-install.sh --holdback "$holdback" > /tmp/old-install.log || { tail -n 20 /tmp/old-install.log; fail "the installer from before the rename failed"; }
for ((i = 0; i < 30; i++)); do [ ! -d "$OLD_STATE" ] || break; sleep 1; done
[ -d "$OLD_STATE" ] || fail "the old agent made no state folder"

cat > /usr/local/lib/ci-old-agent.sh <<'EOS'
#!/bin/bash
S=/var/lib/gofer/gofer/state
echo $$ > "$S/gofer.lock"
trap 'sleep 3; date +%s%6N > "$S/old-stopped"; exit 0' TERM
while :; do sleep 0.2; done
EOS
chmod 0755 /usr/local/lib/ci-old-agent.sh
mkdir -p /etc/systemd/system/gofer.service.d
printf '[Service]\nExecStart=\nExecStart=/usr/local/lib/ci-old-agent.sh\n' > /etc/systemd/system/gofer.service.d/ci.conf
systemctl daemon-reload
systemctl restart gofer.service
day="$(date -u +%F)"
echo '{"n":41}' > "$OLD_STATE/counter.json"
echo "{\"day\":\"$day\",\"count\":3,\"tasks\":{\"ops-000041\":1}}" > "$OLD_STATE/purchases.json"
echo "{\"day\":\"$day\",\"count\":2}" > "$OLD_STATE/asks.json"
echo "{\"task\":\"ops-000041\",\"end\":\"${day}T00:00:01.000Z\",\"costMicroUsd\":1230000}" > "$OLD_STATE/usage.jsonl"
echo '[{"id":"ops-000041","channel":"C0REPLACEME","thread":"1764669600.000100"}]' > "$OLD_STATE/open.json"
echo '{"event":"gofer.started"}' > "$OLD_STATE/gofer.log"
install -d -o gofer -g gofer -m 0700 /var/lib/gofer/gofer/work/ops-000040
chown -R gofer:gofer "$OLD_STATE"
kept() { (cd "$1" && sha256sum counter.json purchases.json asks.json usage.jsonl open.json); }
kept "$OLD_STATE" > /tmp/state.sums
sleep 2
old_pid="$(systemctl show -p MainPID --value gofer.service)"
[ "$(systemctl is-active gofer.service)" = active ] && [ "$old_pid" -gt 1 ] || fail "the stand-in for the old agent does not run"
ok "the old layout is installed, with a running agent and a day's state"

old_uid="$(id -u gofer)"

refused() {
  if bash "$HERE/install.sh" --holdback "$holdback" > /tmp/upgrade-refused.log 2>&1; then fail "the upgrade accepted $2"; fi
  grep -q "$1" /tmp/upgrade-refused.log || { tail -n 20 /tmp/upgrade-refused.log; fail "the upgrade stopped for another reason than $2"; }
  [ "$(systemctl show -p MainPID --value gofer.service)" = "$old_pid" ] || fail "the upgrade stopped the old agent over $2"
  [ -d /srv/crow/gofer ] && [ ! -e /var/lib/ops-agent ] || fail "the upgrade moved something over $2"
}
linked() {
  if [ -e "$1" ]; then mv "$1" "$1.aside"; fi
  ln -s "$2" "$1"
  refused "$1 is a symbolic link" "a symbolic link at $1"
  unlink "$1"
  if [ -e "$1.aside" ]; then mv "$1.aside" "$1"; fi
}
new_code gofer
old_file config.example.json | sed 's/"name": "crow"/"name": "gofer"/' > "$IN/config.json"
refused 'never on its own repository' "a config that names the agent's own repository"
old_file config.example.json > "$IN/config.json"
mkdir -p /var/lib/gofer/ops-agent/state
refused "both /var/lib/gofer/gofer and /var/lib/gofer/ops-agent exist" "two state folders"
rmdir /var/lib/gofer/ops-agent/state /var/lib/gofer/ops-agent
mkdir /tmp/outside
echo keep > /tmp/outside/gofer.log
echo keep > /tmp/outside/gofer.lock
linked "$OLD_STATE" /tmp/outside
linked "$OLD_STATE/gofer.log" /tmp/outside/gofer.log
linked "$OLD_STATE/ops-agent.log" /tmp/outside/new.log
linked "$OLD_STATE/gofer.lock" /tmp/outside/gofer.lock
linked /var/lib/gofer/ops-agent /tmp/outside
[ "$(ls /tmp/outside)" = "$(printf 'gofer.lock\ngofer.log')" ] || fail "the upgrade followed a symbolic link"
old_code
refused 'from before the rename' "code from before the rename"
kept "$OLD_STATE" | diff - /tmp/state.sums || fail "a refused upgrade touched the state"
ok "refused before anything stops: the agent's own repository, two state folders, symbolic links, and old code"

interrupted() {
  new_code gofer
  if bash "$HERE/install.sh" --holdback "$holdback" > /tmp/interrupted.log 2>&1; then fail "the upgrade was not interrupted at $1"; fi
  [ -f /tmp/interrupted-at ] || { tail -n 20 /tmp/interrupted.log; fail "the upgrade stopped before $1"; }
  rm /tmp/interrupted-at
  [ -f /srv/crow/gofer ] || fail "no guard file after an interruption at $1"
  kept "$OLD_STATE_NOW" | diff - /tmp/state.sums || fail "an interruption at $1 changed the state"
}
since="$(date +%s)"
printf '#!/bin/bash\ntouch /tmp/interrupted-at\nkill -9 "$PPID"\n' > /usr/local/sbin/groupmod
chmod 0755 /usr/local/sbin/groupmod
OLD_STATE_NOW="$OLD_STATE" interrupted "the group's rename"
rm /usr/local/sbin/groupmod
printf '#!/bin/bash\nif [ "$*" = "-T /var/lib/gofer /var/lib/ops-agent" ]; then touch /tmp/interrupted-at; kill -9 "$PPID"; exit 1; fi\nexec /usr/bin/mv "$@"\n' > /usr/local/sbin/mv
chmod 0755 /usr/local/sbin/mv
OLD_STATE_NOW=/var/lib/gofer/ops-agent/state interrupted "the state's move"
rm /usr/local/sbin/mv
old_code
if bash /tmp/old-install.sh --holdback "$holdback" > /tmp/old-between.log 2>&1; then fail "an installer from before the rename ran to its end after an interrupted upgrade"; fi
[ ! -e /etc/systemd/system/gofer.service ] || fail "an installer from before the rename brought the old agent back after an interrupted upgrade"
ok "an upgrade killed twice keeps the state, and an old installer cannot start a second agent in between"

new_code gofer
bash "$HERE/install.sh" --holdback "$holdback" | tee /tmp/upgrade.log
[ ! -e "/proc/$old_pid" ] || fail "the old agent still runs"
[ "$(systemctl is-active gofer.service || true)" != active ] || fail "gofer.service is active after the upgrade"
for x in /etc/systemd/system/gofer.service /etc/systemd/system/gofer-mirror.service /etc/systemd/system/gofer-mirror.timer /var/lib/gofer /etc/crow/gofer-config.json /usr/local/lib/crow/gofer.refs /run/crow/gofer; do [ ! -e "$x" ] || fail "$x is still there"; done
[ -z "$(systemctl list-unit-files --no-legend 'gofer*')" ] || fail "a gofer unit is still installed"
[ "$(id -u ops-agent)" = "$old_uid" ] && [ "$(id -gn ops-agent)" = ops-agent ] && ! pgrep -u gofer >/dev/null || fail "the old user was not renamed, or still runs something"
kept "$STATE" | diff - /tmp/state.sums || fail "the upgrade changed the state"
[ "$(stat -c '%U %G' "$STATE/purchases.json")" = "ops-agent ops-agent" ] || fail "the state is not the agent's"
[ -d /var/lib/ops-agent/ops-agent/work/ops-000040 ] && [ -f "$STATE/ops-agent.log" ] && [ ! -e "$STATE/gofer.lock" ] || fail "the work folder, the log or the lock is not as expected"
[ "$(stat -c '%U %G %a' /etc/crow/ops-agent-config.json)" = "root ops-agent 640" ] || fail "the config is not root:ops-agent 0640"
[ "$(stat -c '%U %a' /run/crow/ops-agent/ops-agent.env)" = "root 400" ] || fail "the secrets did not load for the new layout"
ok "a third run finishes the upgrade: it moves the state, the config and the user, and loads the secrets again"

read_state='const { State } = await import("/srv/crow/ops-agent/src/log.ts"); const s = new State(process.argv[1], () => Date.parse(process.argv[2] + "T12:00:00Z")); const p = s.purchases("ops-000041"); console.log(p.task, p.day, s.asksToday(), s.spentTodayMicro(), s.openTasks()[0].thread);'
got="$(systemd-run --quiet --wait --pipe --collect -p User=ops-agent -p WorkingDirectory=/srv/crow/ops-agent /usr/local/bin/node --no-warnings --input-type=module -e "$read_state" "$STATE" "$day")"
[ "$got" = "1 3 2 1230000 1764669600.000100" ] || fail "the new agent reads other counts: $got"
ok "the new agent reads the same purchases, asks, cost and open thread"

sleep 8
first="$(journalctl -u ops-agent --since "@$since" --no-pager -o json --output-fields=MESSAGE | jq -rs '.[0].__REALTIME_TIMESTAMP')"
stopped="$(cat "$STATE/old-stopped")"
[ "$first" -gt "$stopped" ] || fail "the new agent started at $first, before the old one ended at $stopped"
journalctl -u ops-agent --since "@$since" --no-pager -o cat | grep 'invalid_auth\|not_authed' >/dev/null || { journalctl -u ops-agent -n 30 --no-pager; fail "the upgraded agent did not reach Slack"; }
ok "the new agent starts only after the old one has ended, and reaches Slack"

old_code
old_file config.example.json > "$IN/config.json"
if bash /tmp/old-install.sh --holdback "$holdback" > /tmp/old-after.log 2>&1; then fail "an installer from before the rename ran to its end"; fi
[ ! -e /etc/systemd/system/gofer.service ] && [ "$(systemctl is-active gofer.service || true)" != active ] || fail "an installer from before the rename brought the old agent back"
[ "$(systemctl is-enabled ops-agent.service)" = enabled ] || fail "an installer from before the rename turned the new agent off"
ok "an installer from before the rename cannot start a second agent"

new_code ops-agent
bash "$HERE/install.sh" --holdback "$holdback" > /tmp/again.log || { tail -n 20 /tmp/again.log; fail "a second deploy failed"; }
grep -q "the ops agent at $(git -C "$ROOT" rev-parse HEAD)" /tmp/again.log || fail "the second deploy installed another commit"
kept "$STATE" | diff - /tmp/state.sums || fail "a second deploy changed the state"
ok "a second deploy keeps the state"
[ "$(journalctl --no-pager -o cat | grep -c 'CITESTVALUE\|CITESTTOKEN' || true)" = 0 ] || fail "a secret reached the journal"
echo "ci-upgrade-test: all checks passed"
