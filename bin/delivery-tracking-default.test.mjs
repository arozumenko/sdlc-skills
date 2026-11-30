// Delivery tracking is on by default: a Claude install whose skills include
// delivery-monitor wires that skill's hooks (SubagentStop, Stop, PreToolUse)
// through the installed copy of its install-hooks.mjs, and records the state in
// .agents/sdlc-skills.lock.json. --no-delivery-tracking switches it off, and the
// lock keeps it off on every later --update.
//
// Offline and fast: every external skill is passed to --exclude, so no install
// fetches anything (the hook step does not depend on them), and git may use
// file:// only, so a missed external fails instead of reaching the network.
// The tests run concurrently, each in its own project.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseLinkedWorktreeMain } from "./init.mjs";

const run = promisify(execFile);
const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const INIT = join(root, "bin", "init.mjs");
const NOTICE = "delivery tracking: on (writes cost and step records to .agents/telemetry/delivery; init --no-delivery-tracking to switch off)";
const EXTERNALS = JSON.parse(readFileSync(join(root, "skills.json"), "utf8")).skills.filter((e) => e.repo).map((e) => e.id).join(",");

const sandbox = mkdtempSync(join(tmpdir(), "dm-default-"));
const config = join(sandbox, "gitconfig");
writeFileSync(config, "");
const { CLAUDE_PROJECT_DIR, NODE_TEST_CONTEXT, ...base } = process.env;
const env = {
  ...base,
  GIT_CONFIG_GLOBAL: config,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ALLOW_PROTOCOL: "file",
  SDLC_SKILLS_CACHE_DIR: join(sandbox, "cache"),
};
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A new consumer project: a git repository root, as a real project is. */
function project() {
  const dir = mkdtempSync(join(sandbox, "project-"));
  git(dir, "init", "-q");
  return dir;
}

/** bin/init.mjs for Claude in `cwd`, externals excluded; resolves to its stdout. */
const init = async (cwd, ...args) =>
  (await run("node", [INIT, "init", "--target", "claude", "--yes", "--exclude", EXTERNALS, ...args], { cwd, env, encoding: "utf8" })).stdout;

const settings = (cwd) => {
  const file = join(cwd, ".claude", "settings.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
};
const lock = (cwd) => JSON.parse(readFileSync(join(cwd, ".agents", "sdlc-skills.lock.json"), "utf8"));

/** The delivery-monitor command of each hook event, or undefined when that event has none. */
function deliveryHooks(cwd) {
  const hooks = settings(cwd).hooks || {};
  const out = {};
  for (const event of ["SubagentStop", "Stop", "PreToolUse"]) {
    const entry = (hooks[event] || []).find((e) => e && e._delivery);
    out[event] = entry && entry.hooks[0].command;
  }
  return out;
}

function assertWired(cwd) {
  const h = deliveryHooks(cwd);
  assert.match(h.SubagentStop || "", /\.claude\/skills\/delivery-monitor\/hooks\/dispatch-hook\.mjs" --stop$/);
  assert.match(h.Stop || "", /\.claude\/skills\/delivery-monitor\/hooks\/dispatch-hook\.mjs" --session-stop$/);
  assert.match(h.PreToolUse || "", /\.claude\/skills\/delivery-monitor\/hooks\/budget-hook\.mjs"$/);
}

function assertNone(cwd) {
  assert.deepEqual(deliveryHooks(cwd), { SubagentStop: undefined, Stop: undefined, PreToolUse: undefined });
}

describe("delivery tracking default", { concurrency: true }, () => {
  test("fresh init of feature-development wires SubagentStop, PreToolUse and Stop delivery hooks and prints the tracking notice", async () => {
    const cwd = project();
    const out = await init(cwd, "--factory", "feature-development");
    assertWired(cwd);
    assert.ok(out.includes(NOTICE), `the notice is printed:\n${out}`);
    assert.equal(lock(cwd).delivery_tracking, "on");
  });

  test("--no-delivery-tracking wires none; lock says off", async () => {
    const cwd = project();
    const out = await init(cwd, "--factory", "feature-development", "--no-delivery-tracking");
    assertNone(cwd);
    assert.ok(!out.includes(NOTICE));
    assert.equal(lock(cwd).delivery_tracking, "off");
  });

  test("on → off: init --update --no-delivery-tracking removes the three hooks; a later plain --update keeps them off", async () => {
    const cwd = project();
    await init(cwd, "--factory", "feature-development");
    assertWired(cwd);

    await init(cwd, "--factory", "feature-development", "--update", "--no-delivery-tracking");
    assertNone(cwd);
    assert.equal(lock(cwd).delivery_tracking, "off");

    const out = await init(cwd, "--factory", "feature-development", "--update");
    assertNone(cwd);
    assert.ok(!out.includes(NOTICE));
    assert.equal(lock(cwd).delivery_tracking, "off");
  });

  test("init --update with lock delivery_tracking off removes hooks that were wired back by hand", async () => {
    const cwd = project();
    await init(cwd, "--factory", "feature-development", "--no-delivery-tracking");
    await run("node", [join(cwd, ".claude/skills/delivery-monitor/scripts/install-hooks.mjs"), "--no-submodule", "--repo", cwd], { cwd, env });
    assertWired(cwd);
    await init(cwd, "--factory", "feature-development", "--update");
    assertNone(cwd);
    assert.equal(lock(cwd).delivery_tracking, "off");
  });

  test("an unreadable lock after an off install: warns, leaves the hooks absent and the lock bytes unchanged", async () => {
    for (const bad of ["{not json", JSON.stringify({ v: 99, delivery_tracking: "off", excluded: [] })]) {
      const cwd = project();
      await init(cwd, "--factory", "feature-development", "--no-delivery-tracking");
      const file = join(cwd, ".agents", "sdlc-skills.lock.json");
      writeFileSync(file, bad);
      const r = await run("node", [INIT, "init", "--target", "claude", "--yes", "--exclude", EXTERNALS, "--factory", "feature-development", "--update"], { cwd, env, encoding: "utf8" });
      assertNone(cwd);
      assert.equal(readFileSync(file, "utf8"), bad, "the lock is not overwritten");
      assert.ok(!r.stdout.includes(NOTICE));
      assert.match(r.stderr, /\.agents\/sdlc-skills\.lock\.json cannot be read.*remembered exclusions and delivery-tracking choice were not applied/s);
      assert.match(r.stderr, /repair or delete it/);
    }
  });

  test("an unreadable lock after an on install leaves the wired hooks in place", async () => {
    const cwd = project();
    await init(cwd, "--factory", "feature-development");
    writeFileSync(join(cwd, ".agents", "sdlc-skills.lock.json"), "{not json");
    await init(cwd, "--factory", "feature-development", "--update");
    assertWired(cwd);
  });

  test("a factory without delivery-monitor wires none; lock says n/a", async () => {
    const cwd = project();
    const out = await init(cwd, "--factory", "product-management");
    assert.ok(!existsSync(join(cwd, ".claude", "skills", "delivery-monitor")));
    assertNone(cwd);
    assert.ok(!out.includes(NOTICE));
    assert.equal(lock(cwd).delivery_tracking, "n/a");
  });

  test("existing settings.json keys survive", async () => {
    const cwd = project();
    const foreign = { matcher: "Bash", hooks: [{ type: "command", command: "echo mine" }] };
    mkdirSync(join(cwd, ".claude"), { recursive: true });
    writeFileSync(
      join(cwd, ".claude", "settings.json"),
      JSON.stringify({ model: "team-choice", permissions: { allow: ["Bash(npm test)"] }, hooks: { PreToolUse: [foreign] } }, null, 2) + "\n"
    );

    await init(cwd, "--factory", "feature-development");
    assertWired(cwd);
    let s = settings(cwd);
    assert.equal(s.model, "team-choice");
    assert.deepEqual(s.permissions, { allow: ["Bash(npm test)"] });
    assert.deepEqual(s.hooks.PreToolUse[0], foreign);

    await init(cwd, "--factory", "feature-development", "--update", "--no-delivery-tracking");
    assertNone(cwd);
    s = settings(cwd);
    assert.equal(s.model, "team-choice");
    assert.deepEqual(s.permissions, { allow: ["Bash(npm test)"] });
    assert.deepEqual(s.hooks.PreToolUse[0], foreign);
  });

  test("a refused hook install warns and the install still completes", async () => {
    // A project folder inside another repository: install-hooks.mjs refuses a --repo that is not a repository root.
    const cwd = join(project(), "sub");
    mkdirSync(cwd);
    const out = await init(cwd, "--factory", "feature-development");
    assertNone(cwd);
    assert.ok(!out.includes(NOTICE));
    assert.match(out, /delivery tracking: not wired/);
    assert.ok(existsSync(join(cwd, ".agents", "sdlc-skills.lock.json")), "the install ran to the end");
  });

  /** A repository with one commit and a linked worktree; returns both paths. */
  function linked() {
    const main = project();
    writeFileSync(join(main, "README.md"), "x\n");
    git(main, "add", ".");
    git(main, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "one");
    const wt = join(mkdtempSync(join(sandbox, "wt-")), "wt");
    git(main, "worktree", "add", "-q", "-b", "wt-branch", wt);
    return { main, wt };
  }

  test("init in a linked worktree leaves the main checkout's settings.json untouched and prints the wire-it-there notice; lock says on", async () => {
    const { main, wt } = linked();
    const seeded = '{"permissions":{"allow":[]}}\n';
    mkdirSync(join(main, ".claude"), { recursive: true });
    writeFileSync(join(main, ".claude", "settings.json"), seeded);
    const out = await init(wt, "--factory", "feature-development");
    assert.equal(readFileSync(join(main, ".claude", "settings.json"), "utf8"), seeded);
    assertNone(wt);
    assert.ok(!out.includes(NOTICE));
    assert.ok(out.includes("delivery tracking: on, not wired from this linked worktree (init never writes another checkout's settings); once this install reaches "));
    assert.match(out, /wire it there \(from .+\): node \.claude\/skills\/delivery-monitor\/scripts\/install-hooks\.mjs --no-submodule/);
    assert.equal(lock(wt).delivery_tracking, "on");
  });

  test("--no-delivery-tracking in a linked worktree leaves a wired main checkout's hooks in place and prints the remove-there notice; lock says off", async () => {
    const { main, wt } = linked();
    const seeded = JSON.stringify({ hooks: { Stop: [{ _delivery: true, hooks: [{ type: "command", command: "echo x" }] }] } }) + "\n";
    mkdirSync(join(main, ".claude"), { recursive: true });
    writeFileSync(join(main, ".claude", "settings.json"), seeded);
    const out = await init(wt, "--factory", "feature-development", "--no-delivery-tracking");
    assert.equal(readFileSync(join(main, ".claude", "settings.json"), "utf8"), seeded);
    assert.match(out, /delivery tracking: off, hooks in .+ not changed from this linked worktree; to remove them there \(from .+\): node \.claude\/skills\/delivery-monitor\/scripts\/install-hooks\.mjs --remove/);
    assert.equal(lock(wt).delivery_tracking, "off");
  });

  test("linked worktree detection: relative output, a plain repo and a bare or custom git dir are not linked worktrees", () => {
    assert.equal(parseLinkedWorktreeMain("/r/.git/worktrees/w\n/r/.git\n"), "/r");
    assert.equal(parseLinkedWorktreeMain("/r/.git\n/r/.git\n"), null);
    assert.equal(parseLinkedWorktreeMain("--path-format=absolute\n--path-format=absolute\n"), null);
    assert.equal(parseLinkedWorktreeMain(".git\n.git\n"), null);
    assert.equal(parseLinkedWorktreeMain("/r.git/worktrees/w\n/r.git\n"), null);
    assert.equal(parseLinkedWorktreeMain(""), null);
  });
});
