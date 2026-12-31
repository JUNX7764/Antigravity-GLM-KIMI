#!/usr/bin/env bash
# Validate a candidate locally without installing or publishing it.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
node scripts/check-release.mjs "$@"
bash scripts/test-full.sh
node scripts/test-kap.mjs
node scripts/test-oauth.mjs
