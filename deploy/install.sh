#!/bin/bash
set -euo pipefail
umask 022

HOLDBACK_REPO=https://github.com/crow-direct/crow

holdback=""
while [ $# -gt 0 ]; do
  case "$1" in
    --holdback) holdback="${2:-}"; shift 2 ;;
    *) printf 'install: unknown option %s\n' "$1" >&2; exit 1 ;;
  esac
done
[[ "$holdback" =~ ^[0-9a-f]{40}$ ]] || { echo "install: --holdback takes a full commit hash" >&2; exit 1; }
[ "$(id -u)" = 0 ] || { echo "install: run as root (sudo)" >&2; exit 1; }

install -d -m 0755 /srv/crow
if [ ! -d /srv/crow/holdback/.git ]; then git clone --quiet --filter=blob:none "$HOLDBACK_REPO" /srv/crow/holdback; fi
git -C /srv/crow/holdback remote set-url origin "$HOLDBACK_REPO"
git -C /srv/crow/holdback fetch --quiet origin
git -C /srv/crow/holdback checkout --quiet --force --detach "$holdback"
[ "$(git -C /srv/crow/holdback rev-parse HEAD)" = "$holdback" ] || { echo "install: holdback is not at $holdback" >&2; exit 1; }
# shellcheck source=/dev/null
. /srv/crow/holdback/infra/host/base.sh
IN="$SRV/incoming"
say "holdback at $holdback (the shared base)"

[ -f "$IN/gofer.tar" ] || [ -d "$SRV/gofer" ] || die "no Gofer code: deploy.sh uploads gofer.tar"
if [ -f "$IN/gofer.tar" ]; then
  rm -rf "$SRV/gofer.next"
  install -d -m 0755 "$SRV/gofer.next"
  tar -xf "$IN/gofer.tar" -C "$SRV/gofer.next" --no-same-owner
  [ -f "$SRV/gofer.next/src/main.ts" ] || die "the Gofer upload has no src/main.ts"
  D="$SRV/gofer.next/deploy"
else
  D="$SRV/gofer/deploy"
fi

host_dirs
ensure_user gofer
chmod 0700 /var/lib/gofer
install_node
[ "$(node --version | sed -E 's/^v([0-9]+).*/\1/')" = "$(tr -dc '0-9' < "${D%/deploy}/.nvmrc")" ] || die "the base pins Node $(node --version), not the major version in .nvmrc"
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=21)?0:1)' || die "Node $(node --version) is older than 22.21, which the proxy setting needs"
install_op
if ! command -v squid >/dev/null 2>&1; then apt-get install -y -q squid >/dev/null; fi
install -m 0644 -o root -g root "$D/squid.conf" /etc/squid/squid.conf
squid -k parse -f /etc/squid/squid.conf >/dev/null 2>&1 || die "deploy/squid.conf does not parse"
systemctl enable --quiet squid
systemctl restart squid
say "egress proxy on 127.0.0.1:3128"
corepack enable

if [ -f "$IN/gofer.tar" ]; then
  (cd "$SRV/gofer.next" && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile --ignore-scripts --prod --reporter=silent)
  chown -R root:root "$SRV/gofer.next"
  chmod -R go-w "$SRV/gofer.next"
  rm -rf "$SRV/gofer.prev"
  [ ! -d "$SRV/gofer" ] || mv "$SRV/gofer" "$SRV/gofer.prev"
  mv "$SRV/gofer.next" "$SRV/gofer"
  D="$SRV/gofer/deploy"
  say "Gofer at $(cat "$IN/gofer-commit" 2>/dev/null || echo 'an unknown commit')"
fi

if [ -f "$IN/config.json" ]; then
  (cd "$SRV/gofer" && node --no-warnings --input-type=module -e 'const { parseConfig } = await import("./src/config.ts"); const { readFileSync } = await import("node:fs"); parseConfig(JSON.parse(readFileSync(process.argv[1], "utf8")));' "$IN/config.json") \
    || die "the uploaded config does not pass Gofer's parser (the line above says why; Gofer works only on crow and crow-ops-private)"
  install -m 0640 -o root -g gofer "$IN/config.json" "$ETC/gofer-config.json"
  say "config installed"
fi

install_host "$D/secrets.manifest" "$D/heartbeat.json" "$D/gofer.refs"
install -m 0644 -o root -g root "$D"/systemd/gofer* /etc/systemd/system/
rm -rf "${IN:?}"/*

[ -f "$ETC/gofer-config.json" ] || { say "installed, not started: the config is missing (deploy.sh uploads it)"; systemctl daemon-reload; exit 0; }
host_start gofer.service gofer-mirror.timer
say "logs: journalctl -u gofer -f"
