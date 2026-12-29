#!/usr/bin/env bash
set -euo pipefail
export HTTP_PORT="${HTTP_PORT:-8787}"
export UDP_PORT="${UDP_PORT:-8788}"
export HOST="${HOST:-::}"
echo "Starting MM3 ds-wan-net server (HTTP:${HTTP_PORT} UDP:${UDP_PORT} HOST:${HOST})..."
exec node src/index.js
