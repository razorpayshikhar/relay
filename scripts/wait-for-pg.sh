#!/usr/bin/env bash
set -euo pipefail
for i in $(seq 1 30); do
  if docker compose exec -T db pg_isready -U relay -d relay >/dev/null 2>&1; then
    echo "postgres ready"
    exit 0
  fi
  sleep 1
done
echo "postgres did not become ready in time" >&2
exit 1
