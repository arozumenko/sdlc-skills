// What a run says at its end: `--all` copies this package's skills only, so it
// names the external skills its agents declare that are not installed; and a
// project scout has not mapped gets one line pointing at scout.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

const INIT = new URL("./init.mjs", import.meta.url).pathname;
const NO_NETWORK = new URL("./fixtures/security-testing-e2e/no-network.gitconfig", import.meta.url).pathname;
const init = (cwd, ...a) => {
  const env = { ...process.env, HOME: cwd, SDLC_SKILLS_CACHE_DIR: join(cwd, ".cache"), GIT_CONFIG_GLOBAL: NO_NETWORK };
  const r = spawnSync(process.execPath, [INIT, "init", ...a, "--yes"], { cwd, encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
const project = () => mkdtempSync(join(tmpdir(), "run-end-"));
const put = (cwd, path, text) => { mkdirSync(join(cwd, path, ".."), { recursive: true }); writeFileSync(join(cwd, path), text); };
const NOTICE = /! (.+): the agents in this run declare external skills that are not installed:\n\s+(.+)\n\s+To add them, run init with: (.+)/g;
const notices = (out) => [...out.matchAll(NOTICE)].map(([, host, ids, command]) => ({ host, ids: ids.split(", "), command }));

test("--all names missing external skills per host, with the command that adds them", () => {
  const cwd = project();
  put(cwd, ".claude/skills/tdd/SKILL.md", "---\nname: tdd\ndescription: x\n---\n");
  mkdirSync(join(cwd, ".claude/skills/systematic-debugging"), { recursive: true });
  const out = init(cwd, "--all", "--exclude", "impeccable", "--target", "claude,cursor");
  const found = notices(out);
  assert.deepEqual(found.map((n) => n.host), ["Claude Code", "Cursor"]);
  const [claude, cursor] = found;
  assert.ok(claude.ids.includes("compose-state-and-effects"));
  assert.ok(claude.ids.includes("ui-ux-pro-max"), "declared under skills-on-demand");
  assert.ok(claude.ids.includes("systematic-debugging"), "a folder without SKILL.md is not an installed skill");
  assert.ok(!claude.ids.includes("tdd") && cursor.ids.includes("tdd"), "installed for Claude only");
  assert.ok(!claude.ids.includes("impeccable"), "excluded");
  assert.equal(claude.command, `--skills ${claude.ids.join(",")} --target claude`);
  assert.match(out, /First delete the folders without a SKILL\.md: \.claude\/skills\/systematic-debugging\n/);
});

test("--agents fetches external skills itself, so there is no notice; nor for skills chosen by hand", () => {
  const fetched = init(project(), "--agents", "android-dev", "--target", "claude");
  assert.match(fetched, /compose-state-and-effects \(external fetch failed\)/, "the run tried to fetch it");
  assert.deepEqual(notices(fetched), []);
  assert.deepEqual(notices(init(project(), "--agents", "android-dev", "--skills", "memory", "--target", "claude")), []);
});

test("an install with scout ends with one scout nudge while the project is not mapped", () => {
  const nudges = (out) => (out.match(/Next: ask the scout agent to map this project/g) || []).length;
  const FD = ["--factory", "feature-development"], claude = ["--target", "claude"];
  const cwd = project();
  assert.equal(nudges(init(cwd, ...FD, ...claude)), 1);
  assert.equal(nudges(init(cwd, ...FD, ...claude, "--update")), 1, "still not mapped");
  assert.equal(nudges(init(project(), "--agents", "scout", "--target", "claude,copilot,codex")), 1, "once for several hosts");
  assert.equal(nudges(init(project(), "--agents", "test-automation/scout", "--target", "codex")), 1);
  const mapped = project();
  put(mapped, ".agents/profile.md", "# Profile\n");
  assert.equal(nudges(init(mapped, "--agents", "scout", ...claude)), 0, "mapped");
  assert.equal(nudges(init(project(), ...FD, "--exclude", "scout", ...claude)), 0, "scout excluded");
  assert.equal(nudges(init(project(), "--factory", "manual-qa", ...claude)), 0, "a factory without scout");
  const empty = project();
  mkdirSync(join(empty, ".claude/agents/scout"), { recursive: true });
  assert.equal(nudges(init(empty, "--agents", "scout", ...claude)), 0, "the kept folder holds no scout");
});
