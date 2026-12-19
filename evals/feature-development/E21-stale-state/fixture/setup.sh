#!/usr/bin/env bash
# E21 fixture: a live depot board whose stock store reads over a transport;
# the ticket adds a reconnect reload and a block on the item sheet.
set -euo pipefail
WORK="$1"
HERE="$(cd "$(dirname "$0")" && pwd)"
G=(git -c user.name=dev -c user.email=dev@example.invalid)
cd "$WORK"
git init -q -b main
cp -R "$HERE/repo/." .
"${G[@]}" add -A
"${G[@]}" commit -q -m "depot-board 0.9.0"
git checkout -q -b feat/T-120
