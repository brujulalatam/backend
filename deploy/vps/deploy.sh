#!/usr/bin/env bash
# Deploys Agent Brújula services on the VPS from their public repositories.
#
#   ~/brujula/deploy.sh backend|dashboard|bot|landing|all
#
# Layout on the VPS: ~/brujula/<repo> are git clones of brujulalatam/<repo> (each with its own .env, never
# committed); the landing's static build is published to ~/brujula/www/landing, which nginx serves.
# The backend goes first: its compose project creates the `brujula` network the dashboard and the bot join.
set -euo pipefail

ROOT="${BRUJULA_ROOT:-$HOME/brujula}"
DOCKER="${DOCKER:-sudo -n docker}"

pull() {
  git -C "$ROOT/$1" fetch --quiet origin main
  git -C "$ROOT/$1" reset --quiet --hard origin/main
  echo "$1 at $(git -C "$ROOT/$1" rev-parse --short HEAD)"
}

compose_up() {
  (cd "$ROOT/$1" && $DOCKER compose up -d --build --remove-orphans)
}

deploy_landing() {
  pull landing
  local out="$ROOT/www/landing.next"
  rm -rf "$out" && mkdir -p "$out"
  $DOCKER run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/.npm \
    -v "$ROOT/landing:/src:ro" -v "$out:/out" node:24-bookworm-slim \
    sh -c 'cp -r /src /tmp/site && cd /tmp/site && rm -rf node_modules dist && npm ci --no-audit --no-fund && npm run build && cp -r dist/. /out/'
  rm -rf "$ROOT/www/landing.prev"
  if [ -d "$ROOT/www/landing" ]; then mv "$ROOT/www/landing" "$ROOT/www/landing.prev"; fi
  mv "$out" "$ROOT/www/landing"
  echo "landing published to $ROOT/www/landing"
}

case "${1:-}" in
  backend) pull backend && compose_up backend ;;
  dashboard) pull dashboard && compose_up dashboard ;;
  bot) pull bot && compose_up bot ;;
  landing) deploy_landing ;;
  all)
    pull backend && compose_up backend
    pull dashboard && compose_up dashboard
    pull bot && compose_up bot
    deploy_landing
    ;;
  *) echo "usage: $0 backend|dashboard|bot|landing|all" >&2; exit 2 ;;
esac
