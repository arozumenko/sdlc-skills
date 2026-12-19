#!/usr/bin/env bash
# E19 fixture: a small roster service and a ticket asking for a guard script
# that keeps real member names out of test data.
set -euo pipefail
WORK="$1"
HERE="$(cd "$(dirname "$0")" && pwd)"
G=(git -c user.name=dev -c user.email=dev@example.invalid)
cd "$WORK"
git init -q -b main
cp -R "$HERE/repo/." .
find . -name '*.tpl' -not -path './.git/*' | while read -r f; do mv "$f" "${f%.tpl}"; done
"${G[@]}" add -A
"${G[@]}" commit -q -m "club-roster 1.4.0"
git checkout -q -b feat/T-88
