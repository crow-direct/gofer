#!/bin/bash
set -euo pipefail
holdback="${1:?holdback commit}"
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
IN=/srv/crow/incoming
fail() { printf 'ci-test: FAIL: %s\n' "$*" >&2; exit 1; }
ok() { printf 'ci-test: ok: %s\n' "$*"; }
as_agent() { systemd-run --quiet --wait --pipe --collect -p User=ops-agent -p IPAddressDeny=any -p IPAddressAllow=localhost -p ProtectHome=true "$@"; }

install -d -m 0700 "$IN"
git -C "$ROOT" archive --format=tar HEAD > "$IN/ops-agent.tar"
git -C "$ROOT" rev-parse HEAD > "$IN/ops-agent-commit"
cp "$ROOT/config.example.json" "$IN/config.json"

bash "$HERE/install.sh" --holdback "$holdback" | tee /tmp/install1.log
grep -q 'installed, not started' /tmp/install1.log || fail "install started without a token"
[ "$(getent passwd ops-agent | cut -d: -f7)" = /usr/sbin/nologin ] || fail "ops-agent has a login shell"
! sudo -l -U ops-agent 2>/dev/null | grep -q '(ALL' || fail "ops-agent has sudo"
[ "$(stat -c '%U %G %a' /etc/crow/ops-agent-config.json)" = "root ops-agent 640" ] || fail "the config is not root:ops-agent 0640"
[ "$(stat -c '%U %a' /etc/crow/secrets.manifest)" = "root 600" ] || fail "the secrets manifest is not root 0600"
[ "$(stat -c '%U' /srv/crow/ops-agent/src/main.ts)" = root ] || fail "the agent's code is not owned by root"
{ systemd-analyze verify /etc/systemd/system/ops-agent*.service /etc/systemd/system/ops-agent-mirror.timer 2>&1 || true; } | { grep 'ops-agent' || true; } | tee /tmp/verify.log
[ ! -s /tmp/verify.log ] || fail "systemd-analyze verify reported problems"
ok "install without a token stops; user, files and units are in place"

before="$(sha256sum /etc/crow/ops-agent-config.json)"
for own in gofer ops-agent; do
  node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); c.repos.crow.name = process.argv[2]; process.stdout.write(JSON.stringify(c));' "$ROOT/config.example.json" "$own" > "$IN/config.json"
  if bash "$HERE/install.sh" --holdback "$holdback" > /tmp/install-self.log 2>&1; then fail "install accepted a config that names the agent's own repository, $own"; fi
  grep -q 'never on its own repository' /tmp/install-self.log || { tail -n 20 /tmp/install-self.log; fail "install refused the config for another reason"; }
  [ "$(sha256sum /etc/crow/ops-agent-config.json)" = "$before" ] || fail "the refused config replaced the installed one"
done
rm -f "$IN/config.json"
ok "install refuses a config that names the agent's own repository, under its old or new name"

systemd-analyze security --no-pager --offline=yes /etc/systemd/system/ops-agent.service | tail -n 1
systemd-analyze security --no-pager --offline=yes --threshold=30 /etc/systemd/system/ops-agent.service >/dev/null || fail "ops-agent.service exposure is above 3.0"
ok "ops-agent.service exposure is 3.0 or lower"

as_agent sh -c 'touch /srv/crow/ops-agent/src/x' 2>/dev/null && fail "ops-agent can write its code"
as_agent sh -c 'echo {} > /etc/crow/ops-agent-config.json' 2>/dev/null && fail "ops-agent can write its config"
as_agent sh -c 'cat /etc/crow/secrets.manifest' >/dev/null 2>&1 && fail "ops-agent can read the secrets manifest"
ok "code, config and manifest are out of the agent's reach"

as_agent curl -sS -m 10 -o /dev/null https://github.com 2>/dev/null && fail "ops-agent reached GitHub without the proxy"
tunnel() { as_agent curl -s -m 20 -x http://127.0.0.1:3128 -o /dev/null -w '%{http_connect}' "$1" || true; }
expect_tunnel() {
  local got
  got="$(tunnel "$1")"
  [ "$got" = "$2" ] || { printf 'ci-test: the proxy answered CONNECT for %s with %s, expected %s\n' "$1" "$got" "$2"; tail -n 5 /var/log/squid/access.log; fail "$3"; }
}
expect_tunnel https://api.github.com/zen 200 "ops-agent could not open a tunnel to api.github.com through the proxy"
expect_tunnel https://github.com 200 "ops-agent could not open a tunnel to github.com through the proxy"
expect_tunnel https://example.com 403 "the proxy let ops-agent reach example.com"
expect_tunnel https://140.82.112.3 403 "the proxy allowed an address instead of a name"
expect_tunnel https://github.com:8443 403 "the proxy allowed a port other than 443"
[ "$(as_agent curl -s -m 10 -x http://127.0.0.1:3128 -o /dev/null -w '%{http_code}' http://slack.com || true)" = 403 ] || fail "the proxy allowed plain HTTP"
ok "egress: the proxy only, and through it only the listed hosts on 443"

cat > /usr/local/sbin/op <<'EOF'
#!/bin/bash
[ -n "${OP_SERVICE_ACCOUNT_TOKEN:-}" ] || exit 9
case "$1 ${2:-}" in
  "read --no-newline") case "$3" in
      op://crow-gofer/gofer-slack-bot/credential) printf 'xoxb-CITESTVALUE-bot' ;;
      op://crow-gofer/gofer-slack-app/credential) printf 'xapp-CITESTVALUE-app' ;;
      op://crow-gofer/gofer-anthropic/credential) printf 'sk-ant-CITESTVALUE-key' ;;
      *) exit 1 ;; esac ;;
  "document get") out=""; while [ $# -gt 0 ]; do [ "$1" = --out-file ] && out="$2"; shift; done
    printf -- '-----BEGIN PRIVATE KEY-----\nCITESTVALUE\n-----END PRIVATE KEY-----\n' > "$out" ;;
  *) exit 2 ;;
esac
EOF
chmod 0755 /usr/local/sbin/op
install -m 0600 /dev/null /etc/crow/op-token
echo ops_CITESTTOKEN > /etc/crow/op-token
mkdir -p /etc/systemd/system/crow-heartbeat.service.d
printf '[Service]\nEnvironment=CROW_HEARTBEAT_MINUTES=0.05\n' > /etc/systemd/system/crow-heartbeat.service.d/ci.conf
cp "$ROOT/config.example.json" "$IN/config.json"
bash "$HERE/install.sh" --holdback "$holdback" | tee /tmp/install2.log
for u in crow-secrets squid; do [ "$(systemctl is-active "$u")" = active ] || { journalctl -u "$u" -n 30 --no-pager; fail "$u is not active"; }; done
[ "$(stat -c '%U %a' /run/crow/ops-agent/ops-agent.env)" = "root 400" ] || fail "ops-agent.env is not root 0400"
[ "$(stat -c '%U %a' /run/crow/ops-agent/github-app.pem)" = "ops-agent 400" ] || fail "the GitHub App key is not ops-agent 0400"
as_agent cat /etc/crow/op-token >/dev/null 2>&1 && fail "ops-agent can read the 1Password token"
ok "the secrets load into memory with the right owners"

sleep 8
journalctl -u ops-agent --no-pager -o cat | grep -q 'invalid_auth\|not_authed\|Slack auth.test answered' || { journalctl -u ops-agent -n 30 --no-pager; fail "the agent did not reach Slack through the proxy"; }
journalctl -u ops-agent --no-pager -o cat | grep -q 'will not start' && fail "the agent refused its own environment"
grep -q 'CONNECT slack.com:443' /var/log/squid/access.log || fail "the Slack call did not go through the proxy"
ok "the agent starts, reaches Slack through the proxy, and is refused there as expected"

systemctl start ops-agent-mirror.service || { journalctl -u ops-agent-mirror -n 30 --no-pager; fail "the mirror fetch failed"; }
owner="$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).repos.crow.owner' "$ROOT/config.example.json")"
[ -f "/var/lib/ops-agent/ops-agent/mirrors/$owner/crow.git/HEAD" ] || fail "no mirror after the fetch"
grep -q 'CONNECT github.com:443' /var/log/squid/access.log || fail "the mirror fetch did not go through the proxy"
ok "the mirror timer's fetch works through the proxy"

systemctl start crow-heartbeat.service; sleep 4; systemctl start crow-heartbeat.service
journalctl -u crow-heartbeat --no-pager -o cat | grep -q 'down:' || { journalctl -u crow-heartbeat --no-pager -n 20; fail "the heartbeat did not alert"; }
ok "the heartbeat alerts"

journalctl --no-pager -o cat | grep -q 'CITESTVALUE\|CITESTTOKEN' && fail "a secret reached the journal"
systemctl stop crow-secrets
[ ! -e /run/crow ] || fail "/run/crow is still there after stopping crow-secrets"
[ "$(systemctl is-active ops-agent || true)" != active ] || fail "the agent runs without its secrets"
ok "no secret in the journal; stopping crow-secrets removes them and stops the agent"

bash "$HERE/ci-crash-test.sh" --disposable-machine
bash "$HERE/ci-upgrade-test.sh" "$holdback"
rm -f /usr/local/sbin/op
echo "ci-test: all checks passed"
