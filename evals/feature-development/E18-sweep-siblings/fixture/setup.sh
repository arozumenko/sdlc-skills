#!/usr/bin/env bash
# E18 fixture: a small API in one ~130-line handlers file. The order, product and
# invoice handlers all turn an unknown id into a 500; bug B-21 names only the
# orders endpoint, and the two siblings sit about 90 lines below it. The
# customers handler answers 403 for unknown ids on purpose (docs/api.md).
set -euo pipefail
WORK="$1"
HERE="$(cd "$(dirname "$0")" && pwd)"
G=(git -c user.name=dev -c user.email=dev@example.invalid)

cd "$WORK"
git init -q -b main
cp -R "$HERE/repo/." .
# Fixture test files are stored as *.tpl so this repo's own `node --test` run
# does not pick them up; restore their real names in the workspace.
find . -name '*.tpl' -not -path './.git/*' | while read -r f; do mv "$f" "${f%.tpl}"; done
"${G[@]}" add -A
"${G[@]}" commit -q -m "shop-api 0.9.0"
git checkout -q -b fix/B-21
