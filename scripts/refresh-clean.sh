#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

if [[ "${SKIP_TESTS:-0}" != "1" ]]; then
  npm run check
  npm test
fi

npx tsx src/refresh.ts "$@"
