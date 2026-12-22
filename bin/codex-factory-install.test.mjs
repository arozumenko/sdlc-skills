// Codex agents install as generated .toml files, not copied AGENT.md
// directories. These tests install a factory with `--target codex` and read the
// installed .toml: a factory's own skills are enabled, and a factory's skill
// overlay reaches the agent. HOME, the installer cache and git's global config
// are pinned to temp dirs (pattern: bin/lib/core-hook-spec.test.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const NO_NETWORK = join(REPO, "bin/fixtures/security-testing-e2e/no-network.gitconfig");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "cfi-"));
  for (const d of ["home", "proj"]) mkdirSync(join(root, d));
  const env = { ...process.env, HOME: join(root, "home"), SDLC_SKILLS_CACHE_DIR: join(root, "cache"), GIT_CONFIG_GLOBAL: NO_NETWORK };
  return { root, proj: join(root, "proj"), env };
}
const install = (init, cwd, env, ...args) =>
  spawnSync(process.execPath, [init, "init", ...args, "--target", "codex", "--yes"], { cwd, env, encoding: "utf8" });
// The skills an installed Codex agent enables, in file order.
const enabled = (toml) => [...toml.matchAll(/\[\[skills\.config\]\]\npath = "\.codex\/skills\/([^/"]+)\/SKILL\.md"\nenabled = true/g)].map((m) => m[1]);

// A package copy holding the real installer and one small factory: two agents,
// three factory-owned skills, and a skill overlay on each agent.
function fixturePackage(root) {
  const pkg = join(root, "pkg");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  cpSync(join(REPO, "bin/init.mjs"), join(pkg, "bin/init.mjs"));
  cpSync(join(REPO, "bin/lib"), join(pkg, "bin/lib"), { recursive: true, filter: (src) => !src.endsWith(".test.mjs") });
  const put = (rel, text) => { mkdirSync(join(pkg, rel, ".."), { recursive: true }); writeFileSync(join(pkg, rel), text); };
  const overlay = { add: ["added"], remove: ["dropped"] };
  put("bundles/demo/factory.json", JSON.stringify({
    id: "demo", title: "Demo", agents: [], localAgents: ["worker", "planner"], localSkills: ["kept", "dropped", "added"], skills: [],
    skillOverlays: { worker: overlay, planner: overlay },
  }));
  for (const id of ["kept", "dropped", "added"]) put(`bundles/demo/skills/${id}/SKILL.md`, `---\nname: ${id}\ndescription: Fixture skill\n---\n# ${id}\n`);
  put("bundles/demo/agents/worker/AGENT.md", "---\nname: worker\ndescription: Fixture agent\nmodel: sonnet\nskills: [kept, dropped]\n---\n\n# Worker\n");
  put("bundles/demo/agents/planner/AGENT.md", "---\nname: planner\ndescription: Fixture agent\nmodel: sonnet\nskills: [kept, dropped]\nskills-on-demand: []\n---\n\n# Planner\n");
  return pkg;
}

test("a factory-owned skill is enabled in the installed Codex agent", () => {
  const { root, proj, env } = sandbox();
  try {
    const r = install(join(REPO, "bin/init.mjs"), proj, env, "--factory", "security-testing");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    // security-lead declares `skills: [memory, security-engagement]`: one
    // top-level skill, one that only the security-testing factory owns.
    assert.deepEqual(enabled(readFileSync(join(proj, ".codex/agents/security-lead.toml"), "utf8")), ["memory", "security-engagement"]);
    assert.ok(existsSync(join(proj, ".codex/skills/security-engagement/SKILL.md")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Codex 0.174 rejects hyphens in an agent name and fails a spawn on a model the
// account lacks: the name uses underscores, no model is pinned, and the file
// keeps the role id. The role text defers to the project's own rules.
test("an installed Codex agent has an underscore name, no model line, and defers to project rules", () => {
  const { root, proj, env } = sandbox();
  try {
    const r = install(join(REPO, "bin/init.mjs"), proj, env, "--factory", "security-testing");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const toml = readFileSync(join(proj, ".codex/agents/security-lead.toml"), "utf8");
    assert.match(toml, /^name = "security_lead"$/m);
    assert.doesNotMatch(toml, /^model\s*=/m);
    assert.match(toml, /^developer_instructions = '''\nThe project's AGENTS\.md and CLAUDE\.md, and your task brief, take precedence over these role instructions, except their safety rules\./m);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Enablement follows what is on disk, not what the package ships: an agent can
// be installed without the skills it declares.
test("a declared skill that is not installed is not enabled", () => {
  const { root, proj, env } = sandbox();
  try {
    const r = install(join(REPO, "bin/init.mjs"), proj, env, "--agents", "security-lead", "--skills", "memory");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(!existsSync(join(proj, ".codex/skills/security-engagement")));
    assert.deepEqual(enabled(readFileSync(join(proj, ".codex/agents/security-lead.toml"), "utf8")), ["memory"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the same holds for a top-level skill: declared, not installed, not enabled", () => {
  const { root, proj, env } = sandbox();
  try {
    const r = install(join(REPO, "bin/init.mjs"), proj, env, "--agents", "security-lead", "--skills", "security-testing/security-engagement");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(!existsSync(join(proj, ".codex/skills/memory")));
    assert.deepEqual(enabled(readFileSync(join(proj, ".codex/agents/security-lead.toml"), "utf8")), ["security-engagement"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a skill overlay reaches the installed Codex agent", () => {
  const { root, proj, env } = sandbox();
  try {
    const init = join(fixturePackage(root), "bin/init.mjs");
    const r = install(init, proj, env, "--factory", "demo");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const worker = readFileSync(join(proj, ".codex/agents/worker.toml"), "utf8");
    assert.deepEqual(enabled(worker), ["kept", "added"]);
    assert.doesNotMatch(worker, /dropped/);
    assert.match(r.stdout, /↻ skills {2}worker \(\+added -dropped\)/);
    // Same rule as every other target: on an agent that has a
    // `skills-on-demand:` line the add lands there — installed, not enabled.
    assert.deepEqual(enabled(readFileSync(join(proj, ".codex/agents/planner.toml"), "utf8")), ["kept"]);
    assert.ok(existsSync(join(proj, ".codex/skills/added/SKILL.md")));

    // A second run without --update leaves the overlaid file as it is.
    const again = install(init, proj, env, "--factory", "demo");
    assert.equal(again.status, 0, again.stderr + again.stdout);
    assert.equal(readFileSync(join(proj, ".codex/agents/worker.toml"), "utf8"), worker);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// With the Claude target installed, Codex agents read the Claude copy of a skill
// instead of a second copy under .codex/skills/.
test("Codex agents use the .claude/skills copy when the Claude target has it", () => {
  const { root, proj, env } = sandbox();
  const run = (...args) => spawnSync(process.execPath, [join(REPO, "bin/init.mjs"), "init", "--factory", "security-testing", ...args, "--yes"], { cwd: proj, env, encoding: "utf8" });
  const paths = () => [...readFileSync(join(proj, ".codex/agents/security-lead.toml"), "utf8").matchAll(/^path = "([^"]+)"$/gm)].map((m) => m[1]);
  try {
    let r = run("--target", "codex");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.deepEqual(paths(), [".codex/skills/memory/SKILL.md", ".codex/skills/security-engagement/SKILL.md"]);
    r = run("--target", "claude");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    // An update replaces the .toml that points at .codex/skills: it is still the installer's own.
    r = run("--target", "codex", "--update");
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.deepEqual(paths(), [".claude/skills/memory/SKILL.md", ".claude/skills/security-engagement/SKILL.md"]);

    const fresh = sandbox();
    try {
      r = spawnSync(process.execPath, [join(REPO, "bin/init.mjs"), "init", "--factory", "security-testing", "--target", "claude,codex", "--yes"], { cwd: fresh.proj, env: fresh.env, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr + r.stdout);
      assert.ok(existsSync(join(fresh.proj, ".claude/skills/security-engagement/SKILL.md")));
      assert.ok(!existsSync(join(fresh.proj, ".codex/skills/security-engagement")));
      assert.match(readFileSync(join(fresh.proj, ".codex/agents/security-lead.toml"), "utf8"), /^path = "\.claude\/skills\/security-engagement\/SKILL\.md"$/m);
    } finally { rmSync(fresh.root, { recursive: true, force: true }); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
