import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { changedFiles } from "./grade-helpers.mjs";

// git status --porcelain starts a modified tracked file with a space (" M path");
// trimming the output before slicing the two status columns cut the path's first letter.
test("changedFiles keeps the full path of a modified tracked file on the first line", () => {
  const w = mkdtempSync(join(tmpdir(), "grade-helpers-"));
  const g = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", ...a], { cwd: w });
  g("init", "-q");
  mkdirSync(join(w, "src"));
  writeFileSync(join(w, "src", "a.js"), "1\n");
  g("add", "."); g("commit", "-qm", "base");
  writeFileSync(join(w, "src", "a.js"), "2\n");
  writeFileSync(join(w, "new.txt"), "x\n");
  assert.deepEqual(changedFiles(w).sort(), ["new.txt", "src/a.js"]);
});
