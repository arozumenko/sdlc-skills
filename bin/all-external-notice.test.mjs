// `--all` copies this package's skills only. The run names the external skills
// the installed agents declare that are not on disk.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

const INIT = new URL("./init.mjs", import.meta.url).pathname;
const NO_NETWORK = new URL("./fixtures/security-testing-e2e/no-network.gitconfig", import.meta.url).pathname;
const init = (cwd, ...a) => {
  const env = { ...process.env, HOME: cwd, SDLC_SKILLS_CACHE_DIR: join(cwd, ".cache"), GIT_CONFIG_GLOBAL: NO_NETWORK };
  const r = spawnSync(process.execPath, [INIT, "init", ...a, "--target", "claude", "--yes"], { cwd, encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
const named = (out) => /did not fetch:\n\s+(.+)/.exec(out)?.[1].split(", ") ?? [];
const project = () => mkdtempSync(join(tmpdir(), "all-external-"));

test("--all names missing external skills, leaving out installed and excluded ones", () => {
  const cwd = project();
  mkdirSync(join(cwd, ".claude/skills/tdd"), { recursive: true });
  const out = init(cwd, "--all", "--exclude", "impeccable");
  const ids = named(out);
  assert.ok(ids.includes("compose-state-and-effects") && ids.includes("kotlin-concurrency-and-flow"), out.slice(-800));
  assert.ok(!ids.includes("tdd"), "on disk already");
  assert.ok(!ids.includes("impeccable"), "excluded");
  assert.ok(out.includes(`--skills ${ids.join(",")} --target claude`));
});

test("no notice when the run fetches externals itself or the skills were chosen by hand", () => {
  assert.deepEqual(named(init(project(), "--agents", "android-dev")), []);
  assert.deepEqual(named(init(project(), "--agents", "android-dev", "--skills", "memory")), []);
});
