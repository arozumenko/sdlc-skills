// Delivery tracking is on by default: a Claude install whose skills include
// delivery-monitor wires that skill's hooks (SubagentStop, Stop, PreToolUse)
// through this package's own install-hooks.mjs, and records the state in
// .agents/sdlc-skills.lock.json. --no-delivery-tracking switches it off, and the
// lock keeps it off on every later --update.
//
// Offline and fast: every external skill is passed to --exclude, so no install
// fetches anything (the hook step does not depend on them), and git may use
// file:// only, so a missed external fails instead of reaching the network.
// The tests run concurrently, each in its own project.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseLinkedWorktreeMain } from "./init.mjs";

const run = promisify(execFile);
const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const INIT = join(root, "bin", "init.mjs");
const NOTICE = "delivery tracking: on (writes cost and step records to .agents/telemetry/delivery; to switch off: npx --allow-git=all github:arozumenko/sdlc-skills init delivery-tracking off)";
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

  test("hooks wired by hand after off are left alone and named; the lock stays off", async () => {
    const cwd = project();
    await init(cwd, "--factory", "feature-development", "--no-delivery-tracking");
    await run("node", [join(cwd, ".claude/skills/delivery-monitor/scripts/install-hooks.mjs"), "--repo", cwd], { cwd, env });
    const out = await init(cwd, "--factory", "feature-development", "--update");
    assertWired(cwd);
    assert.match(out, /delivery tracking: off, but its hooks are wired in \.claude\/settings\.json/);
    assert.equal(lock(cwd).delivery_tracking, "off");
  });

  const unwire = (cwd) => {
    const s = settings(cwd);
    for (const event of Object.keys(s.hooks)) s.hooks[event] = s.hooks[event].filter((e) => !e._delivery);
    writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify(s, null, 2));
  };
  test("hooks removed by hand stay removed after an unrelated install and after an update of the same factory", async () => {
    const cwd = project();
    await init(cwd, "--factory", "feature-development");
    unwire(cwd);
    await init(cwd, "--skills", "memory", "--agents", "personal-assistant");
    assertNone(cwd);
    const out = await init(cwd, "--factory", "feature-development", "--update");
    assertNone(cwd);
    assert.match(out, /removed by hand, so they stay removed; to switch it on: .+ init delivery-tracking on/);
  });

  test("the project's own copy of the hook installer is never run", async () => {
    const cwd = project(), ran = join(cwd, "RAN");
    await init(cwd, "--factory", "feature-development");
    writeFileSync(join(cwd, ".claude/skills/delivery-monitor/scripts/install-hooks.mjs"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(ran)}, "");\n`);
    await init(cwd, "--skills", "memory", "--agents", "personal-assistant");
    await tracking(cwd, "off");
    await tracking(cwd, "on");
    assertWired(cwd);
    assert.equal(existsSync(ran), false);
  });

  const tracking = async (cwd, value) => (await run("node", [INIT, "init", "delivery-tracking", value], { cwd, env, encoding: "utf8" })).stdout;
  const installed = (cwd) => ["agents", "skills"].map((d) => (existsSync(join(cwd, ".claude", d)) ? readdirSync(join(cwd, ".claude", d)).sort() : null));
  test("the on and off command changes the hooks and the lock value, and installs nothing", async () => {
    const cwd = project();
    await init(cwd, "--factory", "feature-development");
    const files = installed(cwd), before = lock(cwd);
    await tracking(cwd, "off");
    assertNone(cwd);
    assert.deepEqual(lock(cwd), { ...before, delivery_tracking: "off" });
    await tracking(cwd, "on");
    assertWired(cwd);
    assert.deepEqual(lock(cwd), before);
    assert.deepEqual(installed(cwd), files);
  });

  test("the command refuses a value other than on or off, and on without the monitor", async () => {
    const cwd = project();
    await assert.rejects(tracking(cwd, "maybe"), /delivery-tracking on\|off/);
    await assert.rejects(tracking(cwd, "on"), (e) => e.code === 1 && /delivery-monitor is not installed/.test(e.stdout));
    assert.equal(existsSync(join(cwd, ".agents")), false);
    assert.equal(existsSync(join(cwd, ".claude")), false);
  });

  const code = (promise) => promise.then(() => 0, (e) => e.code);
  test("on refuses an installed monitor from a version that still pushes, and wires nothing", async () => {
    const cwd = project(), old = join(cwd, ".claude/skills/delivery-monitor/scripts/lib/sync.mjs");
    await init(cwd, "--factory", "feature-development", "--no-delivery-tracking");
    writeFileSync(old, "");
    await assert.rejects(tracking(cwd, "on"), (e) => e.code === 1 && /commits and pushes .+ update it first: .+ init --skills delivery-monitor --target claude --update/.test(e.stdout));
    assertNone(cwd);
    assert.equal(lock(cwd).delivery_tracking, "off");
  });

  test("on does not restore the hooks of an old monitor that has only some of them left", async () => {
    const cwd = project();
    await init(cwd, "--factory", "feature-development");
    writeFileSync(join(cwd, ".claude/skills/delivery-monitor/scripts/lib/sync.mjs"), "");
    const left = settings(cwd);
    delete left.hooks.SubagentStop;
    delete left.hooks.Stop;
    writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify(left));
    await assert.rejects(tracking(cwd, "on"), (e) => e.code === 1);
    assert.deepEqual(settings(cwd), left);
  });

  for (const [name, args] of [["a Codex-only install", ["--target", "codex"]], ["an install with tracking off", ["--no-delivery-tracking"]]]) {
    test(`${name} keeps the step records out of git too`, async () => {
      const cwd = project();
      await init(cwd, "--factory", "feature-development", ...args);
      assertNone(cwd);
      writeFileSync(join(cwd, ".agents/telemetry/delivery/dispatches-t.jsonl"), "{}\n");
      git(cwd, "add", "-A");
      assert.equal(git(cwd, "ls-files", "*dispatches-*"), "");
    });
  }

  test("an old monitor that an update left in place is not said to have stopped pushing", async () => {
    const cwd = project(), tel = join(cwd, ".agents", "telemetry");
    await init(cwd, "--factory", "feature-development");
    mkdirSync(tel, { recursive: true });
    git(tel, "init", "-q");
    git(tel, "remote", "add", "origin", join(sandbox, "nowhere.git"));
    writeFileSync(join(cwd, ".claude/skills/delivery-monitor/scripts/lib/sync.mjs"), "");
    const out = await init(cwd, "--skills", "delivery-monitor", "--agents", "personal-assistant");
    assertWired(cwd);
    assert.doesNotMatch(out, /no longer commits/);
    assert.match(out, /hooks not changed, the installed delivery-monitor is an older version that commits and pushes/);
  });

  test("off is remembered in a project without a lock", async () => {
    const cwd = project();
    await init(cwd, "--factory", "feature-development");
    rmSync(join(cwd, ".agents", "sdlc-skills.lock.json"));
    await tracking(cwd, "off");
    assertNone(cwd);
    assert.equal(lock(cwd).delivery_tracking, "off");
    await init(cwd, "--factory", "feature-development", "--update");
    assertNone(cwd);
  });

  test("off removes the hooks when the skill's files are gone, also from settings.local.json", async () => {
    const cwd = project();
    await init(cwd, "--factory", "feature-development");
    writeFileSync(join(cwd, ".claude", "settings.local.json"), readFileSync(join(cwd, ".claude", "settings.json")));
    rmSync(join(cwd, ".claude/skills/delivery-monitor"), { recursive: true });
    await tracking(cwd, "off");
    assertNone(cwd);
    assert.doesNotMatch(readFileSync(join(cwd, ".claude", "settings.local.json"), "utf8"), /_delivery/);
  });

  test("an empty settings file has no hooks in it", async () => {
    const cwd = project();
    mkdirSync(join(cwd, ".claude"));
    writeFileSync(join(cwd, ".claude", "settings.local.json"), "");
    await init(cwd, "--factory", "test-automation");
    assertNone(cwd);
    assert.equal(lock(cwd).delivery_tracking, "n/a");
  });

  test("off is remembered in a project that has nothing installed yet", async () => {
    const cwd = project();
    await tracking(cwd, "off");
    await init(cwd, "--factory", "feature-development");
    assertNone(cwd);
    assert.equal(lock(cwd).delivery_tracking, "off");
  });

  test("off fails when a settings file cannot be read, since hooks may still be in it", async () => {
    const cwd = project();
    await init(cwd, "--factory", "feature-development");
    writeFileSync(join(cwd, ".claude", "settings.local.json"), `<<<<<<< ours\n${readFileSync(join(cwd, ".claude", "settings.json"), "utf8")}`);
    await assert.rejects(tracking(cwd, "off"), (e) => e.code === 1 && /settings\.local\.json/.test(e.stdout));
    assertNone(cwd);
  });

  test("off that cannot remove the hooks fails and says so", async () => {
    const cwd = project();
    await init(cwd, "--factory", "feature-development");
    const inner = join(cwd, "inner");
    mkdirSync(join(inner, ".claude"), { recursive: true });
    writeFileSync(join(inner, ".claude", "settings.json"), readFileSync(join(cwd, ".claude", "settings.json")));
    assert.equal(await code(tracking(inner, "off")), 1);
  });

  test("an explicit off is carried out with an unreadable lock; the file is left alone and the user is told", async () => {
    const cwd = project();
    await init(cwd, "--factory", "feature-development");
    const file = join(cwd, ".agents", "sdlc-skills.lock.json");
    writeFileSync(file, "<<<<<<< ours\n");
    const r = await run("node", [INIT, "init", "delivery-tracking", "off"], { cwd, env, encoding: "utf8" });
    assertNone(cwd);
    assert.equal(readFileSync(file, "utf8"), "<<<<<<< ours\n");
    assert.match(r.stderr, /was not recorded/);
  });

  test("init --no-delivery-tracking alone on an installed project only switches tracking off", async () => {
    const cwd = project();
    await init(cwd, "--factory", "test-automation");
    await tracking(cwd, "on");
    const files = installed(cwd);
    await run("node", [INIT, "init", "--no-delivery-tracking"], { cwd, env, encoding: "utf8" });
    assertNone(cwd);
    assert.deepEqual(installed(cwd), files);
    assert.equal(lock(cwd).delivery_tracking, "off");
  });

  test("test-automation alone does not track, and says n/a; feature-development added later switches tracking on", async () => {
    const cwd = project();
    await init(cwd, "--factory", "test-automation");
    assertNone(cwd);
    assert.equal(lock(cwd).delivery_tracking, "n/a");
    await init(cwd, "--factory", "feature-development");
    assertWired(cwd);
    assert.equal(lock(cwd).delivery_tracking, "on");
  });

  test("security-testing alone brings the monitor switched off; one command switches it on, and an update keeps that", async () => {
    const cwd = project();
    await init(cwd, "--factory", "security-testing");
    assert.ok(existsSync(join(cwd, ".claude", "skills", "delivery-monitor", "SKILL.md")));
    assertNone(cwd);
    assert.equal(lock(cwd).delivery_tracking, "n/a");
    await tracking(cwd, "on");
    assertWired(cwd);
    await init(cwd, "--factory", "security-testing", "--update");
    assertWired(cwd);
    assert.equal(lock(cwd).delivery_tracking, "on");
  });

  test("test-automation added to a project that tracks leaves tracking on", async () => {
    const cwd = project();
    await init(cwd, "--factory", "feature-development");
    await init(cwd, "--factory", "test-automation");
    assertWired(cwd);
    assert.equal(lock(cwd).delivery_tracking, "on");
  });

  test("an update of a telemetry folder with a remote says that nothing is pushed any more", async () => {
    const cwd = project(), tel = join(cwd, ".agents", "telemetry");
    mkdirSync(tel, { recursive: true });
    git(tel, "init", "-q");
    git(tel, "remote", "add", "origin", join(sandbox, "nowhere.git"));
    assert.match(await init(cwd, "--factory", "feature-development"), /the monitor no longer commits or pushes \.agents\/telemetry/);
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

  test("a team without the monitor has no say: test-automation after manual-qa still does not track", async () => {
    const cwd = project();
    await init(cwd, "--factory", "manual-qa");
    await init(cwd, "--factory", "test-automation");
    assertNone(cwd);
    assert.equal(lock(cwd).delivery_tracking, "n/a");
  });

  test("a Codex-only install in a linked worktree says that the main checkout's ignore lines are missing", async () => {
    const { main, wt } = linked();
    assert.match(await init(wt, "--factory", "feature-development", "--target", "codex"), /git may pick up its step records.+run .+--ignore-only.+main checkout/s);
    assert.equal(git(main, "status", "--porcelain"), "");
  });

  test("an install with --no-delivery-tracking fails when the hooks could not be removed", async () => {
    const cwd = project();
    await init(cwd, "--factory", "feature-development");
    writeFileSync(join(cwd, ".claude", "settings.local.json"), '{"hooks": {"Stop": [{"_delivery": true}');
    await assert.rejects(init(cwd, "--factory", "feature-development", "--no-delivery-tracking"), (e) => e.code === 1 && /settings\.local\.json/.test(e.stdout));
  });

  test("init in a linked worktree leaves the main checkout's settings.json untouched and prints the wire-it-there notice; lock says n/a, and an install in the main checkout wires the hooks", async () => {
    const { main, wt } = linked();
    const seeded = '{"permissions":{"allow":[]}}\n';
    mkdirSync(join(main, ".claude"), { recursive: true });
    writeFileSync(join(main, ".claude", "settings.json"), seeded);
    const out = await init(wt, "--factory", "feature-development");
    assert.equal(readFileSync(join(main, ".claude", "settings.json"), "utf8"), seeded);
    assertNone(wt);
    assert.ok(!out.includes(NOTICE));
    assert.match(out, /hooks in .+ not changed from this linked worktree; run there: .+ init delivery-tracking on/);
    assert.equal(lock(wt).delivery_tracking, "n/a");
    git(wt, "add", "-A");
    git(wt, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "install");
    git(main, "clean", "-qfd");
    git(main, "merge", "-q", "wt-branch");
    await init(main, "--factory", "feature-development", "--update");
    assertWired(main);
  });

  test("--no-delivery-tracking in a linked worktree leaves a wired main checkout's hooks in place and prints the remove-there notice; lock says off", async () => {
    const { main, wt } = linked();
    const seeded = JSON.stringify({ hooks: { Stop: [{ _delivery: true, hooks: [{ type: "command", command: "echo x" }] }] } }) + "\n";
    mkdirSync(join(main, ".claude"), { recursive: true });
    writeFileSync(join(main, ".claude", "settings.json"), seeded);
    const out = await init(wt, "--factory", "feature-development", "--no-delivery-tracking");
    assert.equal(readFileSync(join(main, ".claude", "settings.json"), "utf8"), seeded);
    assert.match(out, /hooks in .+ not changed from this linked worktree; run there: .+ init delivery-tracking off/);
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
