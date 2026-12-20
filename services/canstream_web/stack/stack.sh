#!/usr/bin/env bash
# The real-stack test environment (docker-compose.yml): `up` builds and starts it from scratch
# and seeds the synthetic drives; `down` removes it, volumes included.
set -euo pipefail
cd "$(dirname "$0")"
case "${1:-}" in
  up)
    docker compose down -v --remove-orphans >/dev/null 2>&1 || true
    docker compose up -d --build --wait db oidc
    docker compose up -d --build
    # the registry answers 401 to an unsigned call once it has migrated and started
    for _ in $(seq 60); do
      [ "$(curl -s -o /dev/null -w '%{http_code}' http://localhost:8088/api/app/me || true)" = 401 ] && break
      sleep 2
    done
    docker compose exec -T -e PYTHONPATH=/app registry python /stack/seed/seed.py
    ;;
  down)
    docker compose down -v --remove-orphans
    ;;
  *)
    echo "usage: $0 up|down" >&2
    exit 2
    ;;
esac
