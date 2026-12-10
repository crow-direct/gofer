#!/bin/bash
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
HOLDBACK_COMMIT=c261852c5bd9b3eeb3fa0a0e515d0fca1fc2eb47
die() { printf 'deploy: %s\n' "$*" >&2; exit 1; }

host=""; ref=main; yes=0; user=crow
config="$HOME/ops-agent/config.json"
[ -f "$config" ] || [ ! -f "$HOME/gofer/config.json" ] || config="$HOME/gofer/config.json"
holdback="$HOLDBACK_COMMIT"
while [ $# -gt 0 ]; do
  case "$1" in
    --host) host="${2:-}"; shift 2 ;;
    --ref) ref="${2:-}"; shift 2 ;;
    --config) config="${2:-}"; shift 2 ;;
    --holdback) holdback="${2:-}"; shift 2 ;;
    --user) user="${2:-}"; shift 2 ;;
    --yes) yes=1; shift ;;
    *) die "unknown option $1" ;;
  esac
done
[ -n "$host" ] || die "usage: deploy/deploy.sh --host <server address> [--ref main] [--config <path>]"
[[ "$holdback" =~ ^[0-9a-f]{40}$ ]] || die "the holdback commit must be a full hash"

git -C "$ROOT" fetch --quiet origin
sha="$(git -C "$ROOT" rev-parse --verify "origin/$ref^{commit}" 2>/dev/null || git -C "$ROOT" rev-parse --verify "$ref^{commit}")" || die "no commit $ref"
git -C "$ROOT" branch -r --contains "$sha" | grep -q 'origin/' || die "$sha is not on GitHub: push and merge it first"
installer="$(git -C "$ROOT" show "$sha:deploy/install.sh")" || die "$sha has no deploy/install.sh"
git -C "$ROOT" cat-file -e "$sha:deploy/systemd/ops-agent.service" 2>/dev/null || die "$sha is from before the rename of 2026-12-10: its installer would start a second agent beside the live one"
[ -f "$config" ] || die "no config at $config"
name="$(node --no-warnings --input-type=module -e 'const { parseConfig } = await import(process.argv[2]); const { readFileSync } = await import("node:fs"); process.stdout.write(parseConfig(JSON.parse(readFileSync(process.argv[1], "utf8"))).name);' "$config" "$ROOT/src/config.ts")" \
  || die "$config does not pass the parser"

cat <<EOF
deploy: the ops agent, as $name
  Server:    $user@$host
  Commit:    $sha ($ref)
  Base:      holdback $holdback (infra/host)
  Config:    $config (IDs and limits; no secret)
EOF
if [ "$yes" = 0 ]; then
  [ -t 0 ] || die "standard input is not a terminal: read the lines above, then pass --yes"
  read -r -p "Type yes to install this on the server: " answer
  [ "$answer" = yes ] || die "stopped: the answer was not yes"
fi

ssh_() { ssh -o BatchMode=yes "$user@$host" "$@"; }
up() { ssh_ "sudo sh -c 'umask 077; cat > /srv/crow/incoming/$1'"; }
ssh_ 'sudo install -d -m 0700 -o root -g root /srv/crow/incoming'
git -C "$ROOT" archive --format=tar "$sha" | up ops-agent.tar
printf '%s\n' "$sha" | up ops-agent-commit
up config.json < "$config"
printf '%s\n' "$installer" | ssh_ "sudo bash -s -- --holdback $holdback"
