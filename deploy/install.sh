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
NAME=ops-agent
HOME_DIR="/var/lib/$NAME"
OLD=gofer
OLD_HOME="/var/lib/$OLD"
say "holdback at $holdback (the shared base)"

check_old_home() {
  local p
  for p in "$OLD_HOME" "$OLD_HOME/"{"$OLD","$NAME"}{"",/state,"/state/$OLD.log","/state/$NAME.log","/state/$OLD.lock"}; do
    [ ! -L "$p" ] || die "$p is a symbolic link, so no state was moved"
  done
  if [ -e "$OLD_HOME/$OLD" ] && [ -e "$OLD_HOME/$NAME" ]; then die "both $OLD_HOME/$OLD and $OLD_HOME/$NAME exist, so no state was moved: keep the one with today's counts, move the other away, and deploy again"; fi
  if [ -e "$HOME_DIR" ] && { [ -e "$OLD_HOME/$OLD" ] || [ -e "$OLD_HOME/$NAME" ]; }; then die "both $OLD_HOME and $HOME_DIR hold state, so no state was moved: keep the one with today's counts, move the other away, and deploy again"; fi
}

migrate() {
  local u state
  for u in "$OLD-mirror.timer" "$OLD-mirror.service" "$OLD.service"; do
    [ -f "/etc/systemd/system/$u" ] || continue
    systemctl disable --quiet "$u" 2>/dev/null || true
    systemctl stop "$u" || die "could not stop $u, so nothing was moved"
  done
  if id -u "$OLD" >/dev/null 2>&1 && pgrep -u "$OLD" >/dev/null; then die "a process of the user $OLD still runs, so nothing was moved"; fi
  check_old_home
  if [ -d "$SRV/$OLD" ]; then
    rm -rf "$SRV/$NAME.prev"
    if [ -d "$SRV/$NAME" ]; then rm -rf "${SRV:?}/$OLD"; else mv -T "$SRV/$OLD" "$SRV/$NAME"; fi
  fi
  printf 'The ops agent lives in %s/%s. This file stops an installer from before the rename, so two agents never run.\n' "$SRV" "$NAME" > "$SRV/$OLD"
  for u in "$OLD-mirror.timer" "$OLD-mirror.service" "$OLD.service"; do rm -f "/etc/systemd/system/$u"; done
  systemctl daemon-reload
  if id -u "$OLD" >/dev/null 2>&1 && ! id -u "$NAME" >/dev/null 2>&1; then usermod -l "$NAME" -d "$HOME_DIR" "$OLD"; say "the user $OLD is now $NAME"; fi
  if getent group "$OLD" >/dev/null && ! getent group "$NAME" >/dev/null; then groupmod -n "$NAME" "$OLD"; fi
  if [ -f "$ETC/$OLD-config.json" ] && [ ! -e "$ETC/$NAME-config.json" ]; then mv "$ETC/$OLD-config.json" "$ETC/$NAME-config.json"; fi
  rm -rf "$SRV/$OLD.prev" "$SRV/$OLD.next" "$LIB/$OLD.refs"
  if [ -d "$OLD_HOME" ] && [ ! -e "$HOME_DIR" ]; then
    if [ -d "$OLD_HOME/$OLD" ]; then mv -T "$OLD_HOME/$OLD" "$OLD_HOME/$NAME"; fi
    state="$OLD_HOME/$NAME/state"
    if [ -f "$state/$OLD.log" ] && [ ! -e "$state/$NAME.log" ]; then mv -T "$state/$OLD.log" "$state/$NAME.log"; fi
    rm -f "$state/$OLD.lock"
    mv -T "$OLD_HOME" "$HOME_DIR"
    say "state moved from $OLD_HOME to $HOME_DIR"
  fi
}

if [ "$IN/$OLD.tar" -nt "$IN/$NAME.tar" ]; then
  mv "$IN/$OLD.tar" "$IN/$NAME.tar"
  [ ! -f "$IN/$OLD-commit" ] || mv "$IN/$OLD-commit" "$IN/$NAME-commit"
fi
if [ -f "$IN/$NAME.tar" ]; then
  CODE="$SRV/$NAME.next"
  rm -rf "$CODE"
  install -d -m 0755 "$CODE"
  tar -xf "$IN/$NAME.tar" -C "$CODE" --no-same-owner
  [ -f "$CODE/src/main.ts" ] || die "the upload has no src/main.ts"
else
  CODE="$SRV/$NAME"
  [ -d "$CODE" ] || die "no code: deploy.sh uploads $NAME.tar"
fi
D="$CODE/deploy"
[ -f "$D/systemd/$NAME.service" ] || die "the code in $CODE is from before the rename of 2026-12-10"
check_old_home

host_dirs
install_node
[ "$(node --version | sed -E 's/^v([0-9]+).*/\1/')" = "$(tr -dc '0-9' < "$CODE/.nvmrc")" ] || die "the base pins Node $(node --version), not the major version in .nvmrc"
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=21)?0:1)' || die "Node $(node --version) is older than 22.21, which the proxy setting needs"
if [ -f "$IN/config.json" ]; then
  (cd "$CODE" && node --no-warnings --input-type=module -e 'const { parseConfig } = await import("./src/config.ts"); const { readFileSync } = await import("node:fs"); parseConfig(JSON.parse(readFileSync(process.argv[1], "utf8")));' "$IN/config.json") \
    || die "the uploaded config does not pass the parser (the line above says why; the agent works only on crow and crow-ops-private)"
fi
install_op
if ! command -v squid >/dev/null 2>&1; then apt-get install -y -q squid >/dev/null; fi
squid -k parse -f "$D/squid.conf" >/dev/null 2>&1 || die "deploy/squid.conf does not parse"
corepack enable

if [ "$CODE" = "$SRV/$NAME.next" ]; then
  (cd "$CODE" && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile --ignore-scripts --prod --reporter=silent)
  chown -R root:root "$CODE"
  chmod -R go-w "$CODE"
fi

migrate
ensure_user "$NAME"
chmod 0700 "$HOME_DIR"
install -m 0644 -o root -g root "$D/squid.conf" /etc/squid/squid.conf
systemctl enable --quiet squid
systemctl restart squid
say "egress proxy on 127.0.0.1:3128"

if [ "$CODE" = "$SRV/$NAME.next" ]; then
  rm -rf "$SRV/$NAME.prev"
  [ ! -d "$SRV/$NAME" ] || mv "$SRV/$NAME" "$SRV/$NAME.prev"
  mv "$CODE" "$SRV/$NAME"
  D="$SRV/$NAME/deploy"
  say "the ops agent at $(cat "$IN/$NAME-commit" 2>/dev/null || echo 'an unknown commit')"
fi
if [ -f "$IN/config.json" ]; then
  install -m 0640 -o root -g "$NAME" "$IN/config.json" "$ETC/$NAME-config.json"
  say "config installed"
fi

install_host "$D/secrets.manifest" "$D/heartbeat.json" "$D/$NAME.refs"
install -m 0644 -o root -g root "$D/systemd/$NAME"* /etc/systemd/system/
rm -rf "${IN:?}"/*

[ -f "$ETC/$NAME-config.json" ] || { say "installed, not started: the config is missing (deploy.sh uploads it)"; systemctl daemon-reload; exit 0; }
host_start "$NAME.service" "$NAME-mirror.timer"
say "logs: journalctl -u $NAME -f"
