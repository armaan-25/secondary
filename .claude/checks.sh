#!/usr/bin/env bash
# The gate for every change. Exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")/.."

case "$(node -v)" in v24.*) ;; *) echo "Node 24 required, found $(node -v)"; exit 1 ;; esac

# Unix socket paths are limited to about 104 bytes, so tests need a short temp directory.
TMPDIR="$(mktemp -d /tmp/sec.XXXXXX)"; export TMPDIR
trap 'rm -rf "$TMPDIR"' EXIT

echo "== names"; node --test scripts/*.test.mjs >/dev/null; node scripts/name-check.mjs; node scripts/privacy-scan.mjs
echo "== types"; pnpm -r --if-present run typecheck
echo "== build"; pnpm --filter @secondary/cli run build >/dev/null
echo "== tests"; pnpm -r --if-present run test
echo "== built CLI"; node scripts/smoke-cli.mjs
