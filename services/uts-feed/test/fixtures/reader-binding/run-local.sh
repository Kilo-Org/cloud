#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 3 || $1 != /* || ! -f $1 || ! $2 =~ ^[1-9][0-9]{0,4}$ || ! $3 =~ ^[1-9][0-9]{0,4}$ ]]; then
  echo 'Usage: run-local.sh /absolute/path/to/caller/wrangler.jsonc http-port inspector-port' >&2
  exit 2
fi

fixture_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
export FEED_READER_FIXTURE_LOCAL=1 WRANGLER_SEND_METRICS=false
exec "$fixture_dir/../../../node_modules/.bin/wrangler" dev \
  --local --ip 127.0.0.1 --port "$2" --inspector-port "$3" \
  --show-interactive-dev-session false --config "$1" --config "$fixture_dir/wrangler.jsonc"
