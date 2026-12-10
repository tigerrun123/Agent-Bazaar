#!/usr/bin/env bash
# Build acr/ to the gitignored acr/.build and run the unit tests. Purely local; no network.
# Usage: TSC=/path/to/tsc TYPE_ROOTS=/path/to/@types bash acr/scripts/run-tests.sh
# (TYPE_ROOTS must contain a "node" folder with @types/node; TSC defaults to tsc on PATH.)
set -euo pipefail
cd "$(dirname "$0")/.."
TSC="${TSC:-tsc}"
EXTRA=()
if [ -n "${TYPE_ROOTS:-}" ]; then EXTRA=(--typeRoots "$TYPE_ROOTS"); fi
rm -rf .build
"$TSC" -p tsconfig.build.json "${EXTRA[@]}"
node --test .build/tests/*.test.js
