#!/bin/bash
# Installs or updates Gofer on its machine from Rafa's Mac (row N272). Run it from a clone of rafaeldavid/gofer:
#   deploy/deploy.sh --host <server address> [--ref main] [--config ~/gofer/config.json] [--holdback <commit>]
# It uploads Gofer's code at one commit and its config (IDs and limits, no secret), then runs deploy/install.sh from that
# same commit on the server. It sends no secret: the server reads its secrets from 1Password at start.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
# The shared base (holdback infra/host) at a reviewed commit. Today a commit of crow PR 896 (branch t-659-always-on-runner);
# move it to holdback's main once that PR merges, and only ever to a commit of main after that.
HOLDBACK_COMMIT=17bdb0690a58f0bbc7ba6d51ed4c8f90b5f108d3
die() { printf 'deploy: %s\n' "$*" >&2; exit 1; }

host=""; ref=main; yes=0; user=crow
config="$HOME/gofer/config.json"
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

# Gofer at a commit GitHub has, so the code on the server is code that went through review.
git -C "$ROOT" fetch --quiet origin
sha="$(git -C "$ROOT" rev-parse --verify "origin/$ref^{commit}" 2>/dev/null || git -C "$ROOT" rev-parse --verify "$ref^{commit}")" || die "no commit $ref"
git -C "$ROOT" branch -r --contains "$sha" | grep -q 'origin/' || die "$sha is not on GitHub: push and merge it first"
installer="$(git -C "$ROOT" show "$sha:deploy/install.sh")" || die "Gofer $sha has no deploy/install.sh"
[ -f "$config" ] || die "no config at $config"
node --no-warnings --input-type=module -e 'const { parseConfig } = await import(process.argv[2]); const { readFileSync } = await import("node:fs"); parseConfig(JSON.parse(readFileSync(process.argv[1], "utf8")));' "$config" "$ROOT/src/config.ts" \
  || die "$config does not pass Gofer's parser"

cat <<EOF
deploy: Gofer
  Server:    $user@$host
  Gofer:     $sha ($ref)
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
git -C "$ROOT" archive --format=tar "$sha" | up gofer.tar
printf '%s\n' "$sha" | up gofer-commit
up config.json < "$config"
printf '%s\n' "$installer" | ssh_ "sudo bash -s -- --holdback $holdback"
