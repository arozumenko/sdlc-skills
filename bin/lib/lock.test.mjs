// .agents/sdlc-skills.lock.json records what this package installed into a
// project: the package version and commit, the targets and factories, and the
// choices a later --update must keep (excluded agents, delivery tracking).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { LOCK_FILE, readLock, writeLock, mergeLock, packageInfo } from "./lock.mjs";

const PKG_ROOT = new URL("../..", import.meta.url).pathname;
const PKG_VERSION = JSON.parse(readFileSync(join(PKG_ROOT, "package.json"), "utf8")).version;
const INIT = new URL("../init.mjs", import.meta.url).pathname;

// No network and no real ~/.cache: external (repo:) skills fail to clone fast,
// against a path that does not exist (same isolation as bin/role-sections.test.mjs).
const NO_NETWORK = new URL("../fixtures/security-testing-e2e/no-network.gitconfig", import.meta.url).pathname;
const isolated = (cwd) => ({ ...process.env, HOME: cwd, SDLC_SKILLS_CACHE_DIR: join(cwd, ".cache"), GIT_CONFIG_GLOBAL: NO_NETWORK });
function project() {
  const cwd = mkdtempSync(join(tmpdir(), "lock-"));
  spawnSync("git", ["init", "-q"], { cwd, env: isolated(cwd) });
  return cwd;
}
const init = (cwd, ...a) => spawnSync(process.execPath, [INIT, "init", ...a, "--yes"], { cwd, encoding: "utf8", env: isolated(cwd) });

test("readLock is null when there is no lock, and when the file is not a v1 lock", () => {
  const cwd = mkdtempSync(join(tmpdir(), "lock-unit-"));
  assert.equal(readLock(cwd), null);
  mkdirSync(join(cwd, ".agents"));
  writeFileSync(join(cwd, LOCK_FILE), "{ not json");
  assert.equal(readLock(cwd), null);
  writeFileSync(join(cwd, LOCK_FILE), JSON.stringify({ v: 2 }));
  assert.equal(readLock(cwd), null);
});

test("writeLock then readLock round-trips, creating .agents/", () => {
  const cwd = mkdtempSync(join(tmpdir(), "lock-unit-"));
  const lock = mergeLock(null, { package: { name: "sdlc-skills", version: "1.2.3", commit: null }, installed_at: "2026-11-30T00:00:00.000Z", targets: ["claude"], factories: ["feature-development"], excluded: ["designer"], delivery_tracking: null });
  writeLock(cwd, lock);
  assert.deepEqual(readLock(cwd), lock);
  assert.deepEqual(Object.keys(lock), ["v", "package", "installed_at", "targets", "factories", "delivery_tracking", "excluded", "roles"]);
  assert.equal(lock.delivery_tracking, "n/a", "no flag and no previous lock: n/a");
  assert.ok(readFileSync(join(cwd, LOCK_FILE), "utf8").endsWith("}\n"));
});

test("mergeLock keeps excluded and delivery_tracking from prev unless this run sets them", () => {
  const prev = { v: 1, package: { name: "sdlc-skills", version: "0.1.0", commit: null }, installed_at: "x", targets: ["claude"], factories: ["feature-development"], delivery_tracking: "off", excluded: ["designer"] };
  const run = { package: { name: "sdlc-skills", version: "0.2.0", commit: "abc" }, installed_at: "y", targets: ["cursor"], factories: [], excluded: null, delivery_tracking: null };
  const kept = mergeLock(prev, run);
  assert.deepEqual(kept.excluded, ["designer"]);
  assert.equal(kept.delivery_tracking, "off");
  assert.deepEqual(kept.targets, ["claude", "cursor"]);
  assert.deepEqual(kept.factories, ["feature-development"]);
  assert.deepEqual(kept.package, run.package);
  assert.equal(kept.installed_at, "y");
  const set = mergeLock(prev, { ...run, excluded: [], delivery_tracking: "off" });
  assert.deepEqual(set.excluded, [], "an explicit empty --exclude clears the list");
});

test("packageInfo reads the version, and the commit only from a git checkout", () => {
  const info = packageInfo(PKG_ROOT);
  assert.equal(info.name, "sdlc-skills");
  assert.equal(info.version, PKG_VERSION);
  assert.ok(info.commit === null || /^[0-9a-f]{40}$/.test(info.commit));
  const notGit = mkdtempSync(join(tmpdir(), "lock-pkg-"));
  writeFileSync(join(notGit, "package.json"), JSON.stringify({ name: "sdlc-skills", version: "9.9.9" }));
  assert.deepEqual(packageInfo(notGit), { name: "sdlc-skills", version: "9.9.9", commit: null });
  const noPkg = mkdtempSync(join(tmpdir(), "lock-pkg-"));
  assert.deepEqual(packageInfo(noPkg), { name: "sdlc-skills", version: null, commit: null }, "an unreadable package.json never fails an install");
});

test("init --factory feature-development --target claude --yes writes a lock with version, factories and targets", () => {
  const cwd = project();
  const r = init(cwd, "--factory", "feature-development", "--agents", "python-dev", "--target", "claude");
  assert.equal(r.status, 0, r.stderr);
  const lock = JSON.parse(readFileSync(join(cwd, LOCK_FILE), "utf8"));
  assert.equal(lock.v, 1);
  assert.equal(lock.package.name, "sdlc-skills");
  assert.equal(lock.package.version, PKG_VERSION);
  assert.ok(lock.package.commit === null || /^[0-9a-f]{40}$/.test(lock.package.commit));
  assert.ok(!Number.isNaN(Date.parse(lock.installed_at)));
  assert.deepEqual(lock.targets, ["claude"]);
  assert.deepEqual(lock.factories, ["feature-development"]);
  assert.deepEqual(lock.excluded, []);
  assert.equal(lock.delivery_tracking, "on", "the factory installs delivery-monitor for Claude, so its hooks are wired");
});

test("init --update keeps excluded and delivery_tracking from the previous lock", () => {
  const cwd = project();
  writeLock(cwd, { v: 1, package: { name: "sdlc-skills", version: "0.0.1", commit: null }, installed_at: "2026-01-01T00:00:00.000Z", targets: ["claude"], factories: ["feature-development"], delivery_tracking: "off", excluded: ["designer"] });
  const r = init(cwd, "--skills", "memory", "--target", "cursor", "--update");
  assert.equal(r.status, 0, r.stderr);
  const lock = readLock(cwd);
  assert.deepEqual(lock.excluded, ["designer"]);
  assert.equal(lock.delivery_tracking, "off");
  assert.deepEqual(lock.targets, ["claude", "cursor"]);
  assert.deepEqual(lock.factories, ["feature-development"]);
  assert.equal(lock.package.version, PKG_VERSION);
  assert.notEqual(lock.installed_at, "2026-01-01T00:00:00.000Z");
  assert.match(r.stdout, /designer/, "the run says which remembered exclusions it applied");
});

test("--no-delivery-tracking records off; a later run without it keeps off", () => {
  const cwd = project();
  assert.equal(init(cwd, "--skills", "memory", "--target", "claude", "--no-delivery-tracking").status, 0);
  assert.equal(readLock(cwd).delivery_tracking, "off");
  assert.equal(init(cwd, "--skills", "memory", "--target", "claude", "--update").status, 0);
  assert.equal(readLock(cwd).delivery_tracking, "off");
  assert.ok(existsSync(join(cwd, ".claude/skills/memory")));
});
