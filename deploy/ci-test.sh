#!/bin/bash
set -euo pipefail
holdback="${1:?holdback commit}"
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
IN=/srv/crow/incoming
fail() { printf 'ci-test: FAIL: %s\n' "$*" >&2; exit 1; }
ok() { printf 'ci-test: ok: %s\n' "$*"; }
as_gofer() { systemd-run --quiet --wait --pipe --collect -p User=gofer -p IPAddressDeny=any -p IPAddressAllow=localhost -p ProtectHome=true "$@"; }

install -d -m 0700 "$IN"
git -C "$ROOT" archive --format=tar HEAD > "$IN/gofer.tar"
git -C "$ROOT" rev-parse HEAD > "$IN/gofer-commit"
cp "$ROOT/config.example.json" "$IN/config.json"

bash "$HERE/install.sh" --holdback "$holdback" | tee /tmp/install1.log
grep -q 'installed, not started' /tmp/install1.log || fail "install started without a token"
[ "$(getent passwd gofer | cut -d: -f7)" = /usr/sbin/nologin ] || fail "gofer has a login shell"
! sudo -l -U gofer 2>/dev/null | grep -q '(ALL' || fail "gofer has sudo"
[ "$(stat -c '%U %G %a' /etc/crow/gofer-config.json)" = "root gofer 640" ] || fail "the config is not root:gofer 0640"
[ "$(stat -c '%U %a' /etc/crow/secrets.manifest)" = "root 600" ] || fail "the secrets manifest is not root 0600"
[ "$(stat -c '%U' /srv/crow/gofer/src/main.ts)" = root ] || fail "Gofer's code is not owned by root"
{ systemd-analyze verify /etc/systemd/system/gofer*.service /etc/systemd/system/gofer-mirror.timer 2>&1 || true; } | { grep 'gofer' || true; } | tee /tmp/verify.log
[ ! -s /tmp/verify.log ] || fail "systemd-analyze verify reported problems"
ok "install without a token stops; user, files and units are in place"

node -e 'const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); c.repos.crow.name = "gofer"; process.stdout.write(JSON.stringify(c));' "$ROOT/config.example.json" > "$IN/config.json"
before="$(sha256sum /etc/crow/gofer-config.json)"
if bash "$HERE/install.sh" --holdback "$holdback" > /tmp/install-self.log 2>&1; then fail "install accepted a config that names Gofer's own repository"; fi
grep -q 'never on its own repository' /tmp/install-self.log || { tail -n 20 /tmp/install-self.log; fail "install refused the config for another reason"; }
[ "$(sha256sum /etc/crow/gofer-config.json)" = "$before" ] || fail "the refused config replaced the installed one"
rm -f "$IN/config.json"
ok "install refuses a config that names Gofer's own repository"

systemd-analyze security --no-pager --offline=yes /etc/systemd/system/gofer.service | tail -n 1
systemd-analyze security --no-pager --offline=yes --threshold=30 /etc/systemd/system/gofer.service >/dev/null || fail "gofer.service exposure is above 3.0"
ok "gofer.service exposure is 3.0 or lower"

as_gofer sh -c 'touch /srv/crow/gofer/src/x' 2>/dev/null && fail "gofer can write its code"
as_gofer sh -c 'echo {} > /etc/crow/gofer-config.json' 2>/dev/null && fail "gofer can write its config"
as_gofer sh -c 'cat /etc/crow/secrets.manifest' >/dev/null 2>&1 && fail "gofer can read the secrets manifest"
ok "code, config and manifest are out of Gofer's reach"

as_gofer curl -sS -m 10 -o /dev/null https://github.com 2>/dev/null && fail "gofer reached GitHub without the proxy"
tunnel() { as_gofer curl -s -m 20 -x http://127.0.0.1:3128 -o /dev/null -w '%{http_connect}' "$1" || true; }
expect_tunnel() {
  local got
  got="$(tunnel "$1")"
  [ "$got" = "$2" ] || { printf 'ci-test: the proxy answered CONNECT for %s with %s, expected %s\n' "$1" "$got" "$2"; tail -n 5 /var/log/squid/access.log; fail "$3"; }
}
expect_tunnel https://api.github.com/zen 200 "gofer could not open a tunnel to api.github.com through the proxy"
expect_tunnel https://github.com 200 "gofer could not open a tunnel to github.com through the proxy"
expect_tunnel https://example.com 403 "the proxy let gofer reach example.com"
expect_tunnel https://140.82.112.3 403 "the proxy allowed an address instead of a name"
expect_tunnel https://github.com:8443 403 "the proxy allowed a port other than 443"
[ "$(as_gofer curl -s -m 10 -x http://127.0.0.1:3128 -o /dev/null -w '%{http_code}' http://slack.com || true)" = 403 ] || fail "the proxy allowed plain HTTP"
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
[ "$(stat -c '%U %a' /run/crow/gofer/gofer.env)" = "root 400" ] || fail "gofer.env is not root 0400"
[ "$(stat -c '%U %a' /run/crow/gofer/github-app.pem)" = "gofer 400" ] || fail "the GitHub App key is not gofer 0400"
as_gofer cat /etc/crow/op-token >/dev/null 2>&1 && fail "gofer can read the 1Password token"
ok "the secrets load into memory with the right owners"

sleep 8
journalctl -u gofer --no-pager -o cat | grep -q 'invalid_auth\|not_authed\|Slack auth.test answered' || { journalctl -u gofer -n 30 --no-pager; fail "Gofer did not reach Slack through the proxy"; }
journalctl -u gofer --no-pager -o cat | grep -q 'will not start' && fail "Gofer refused its own environment"
grep -q 'CONNECT slack.com:443' /var/log/squid/access.log || fail "the Slack call did not go through the proxy"
ok "Gofer starts, reaches Slack through the proxy, and is refused there as expected"

systemctl start gofer-mirror.service || { journalctl -u gofer-mirror -n 30 --no-pager; fail "the mirror fetch failed"; }
owner="$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).repos.crow.owner' "$ROOT/config.example.json")"
[ -f "/var/lib/gofer/gofer/mirrors/$owner/crow.git/HEAD" ] || fail "no mirror after the fetch"
grep -q 'CONNECT github.com:443' /var/log/squid/access.log || fail "the mirror fetch did not go through the proxy"
ok "the mirror timer's fetch works through the proxy"

systemctl start crow-heartbeat.service; sleep 4; systemctl start crow-heartbeat.service
journalctl -u crow-heartbeat --no-pager -o cat | grep -q 'down:' || { journalctl -u crow-heartbeat --no-pager -n 20; fail "the heartbeat did not alert"; }
ok "the heartbeat alerts"

journalctl --no-pager -o cat | grep -q 'CITESTVALUE\|CITESTTOKEN' && fail "a secret reached the journal"
systemctl stop crow-secrets
[ ! -e /run/crow ] || fail "/run/crow is still there after stopping crow-secrets"
[ "$(systemctl is-active gofer || true)" != active ] || fail "Gofer runs without its secrets"
ok "no secret in the journal; stopping crow-secrets removes them and stops Gofer"
rm -f /usr/local/sbin/op
echo "ci-test: all checks passed"
