// --exclude <ids> installs a factory without some of its agents. The list is
// remembered in .agents/sdlc-skills.lock.json, so a later --update does not
// bring an excluded agent back. Exclusion skips; it never deletes what an
// earlier install put on disk.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { parseArgs } from "./init.mjs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

const INIT = new URL("./init.mjs", import.meta.url).pathname;
const FD = new URL("../bundles/feature-development/", import.meta.url).pathname;

// No network and no real ~/.cache (same isolation as bin/role-sections.test.mjs):
// an external skill the run tries to fetch fails fast and prints
// "<id> (external fetch failed)", so stdout shows which externals were wanted.
const NO_NETWORK = new URL("./fixtures/security-testing-e2e/no-network.gitconfig", import.meta.url).pathname;
const isolated = (cwd) => ({ ...process.env, HOME: cwd, SDLC_SKILLS_CACHE_DIR: join(cwd, ".cache"), GIT_CONFIG_GLOBAL: NO_NETWORK });
const init = (cwd, ...a) => spawnSync(process.execPath, [INIT, "init", ...a, "--target", "claude", "--yes"], { cwd, encoding: "utf8", env: isolated(cwd) });

const FD_AGENTS = JSON.parse(readFileSync(join(FD, "factory.json"), "utf8")).localAgents.slice().sort();
// Skills only designer declares (skills: + skills-on-demand:) in feature-development.
const DESIGNER_ONLY_LOCAL = ["screen-specs", "user-flow-maps", "visual-testing"];
const DESIGNER_ONLY_EXTERNAL = ["design-taste-frontend", "impeccable", "ui-ux-pro-max"];

let cwd;
let first;
let update;
before(() => {
  cwd = mkdtempSync(join(tmpdir(), "exclude-"));
  spawnSync("git", ["init", "-q"], { cwd, env: isolated(cwd) });
  writeFileSync(join(cwd, "CLAUDE.md"), "# CLAUDE\n");
  first = init(cwd, "--factory", "feature-development", "--exclude", "designer");
  update = init(cwd, "--factory", "feature-development", "--update");
});

test("--exclude designer installs every other feature-development agent and not designer; a later --update does not bring it back", () => {
  assert.equal(first.status, 0, first.stderr);
  assert.equal(update.status, 0, update.stderr);
  const installed = readdirSync(join(cwd, ".claude/agents")).sort();
  assert.deepEqual(installed, FD_AGENTS.filter((a) => a !== "designer"));
  assert.doesNotMatch(first.stdout, /agent\s+designer/);
  assert.doesNotMatch(update.stdout, /agent\s+designer/);
  // The install is uncommitted: the update meets the installer's own output,
  // overlaid agents included, and replaces it without calling it a local change.
  assert.doesNotMatch(update.stdout, /kept:|NOT updated/);
  const lock = JSON.parse(readFileSync(join(cwd, ".agents/sdlc-skills.lock.json"), "utf8"));
  assert.deepEqual(lock.excluded, ["designer"]);
  assert.ok(!existsSync(join(cwd, ".agents/memory/designer")), "no briefing seeded for an excluded role");
});

test("--exclude designer skips every skill no remaining agent declares", () => {
  for (const s of DESIGNER_ONLY_LOCAL) assert.ok(!existsSync(join(cwd, ".claude/skills", s)), `${s} not installed`);
  for (const out of [first.stdout, update.stdout]) {
    for (const s of DESIGNER_ONLY_EXTERNAL) assert.doesNotMatch(out, new RegExp(`skill\\s+${s}\\b`), `${s} not fetched`);
    assert.match(out, /skill\s+brainstorming\b/, "brainstorming stays: other agents declare it");
  }
  assert.ok(existsSync(join(cwd, ".claude/skills/memory")), "memory stays: other agents declare it");
  assert.ok(existsSync(join(cwd, ".claude/skills/code-review")), "other factory-local skills still install");
});

test("--exclude designer leaves the role out of config-defaults.sh and the factory's CLAUDE.md block", () => {
  const defaults = readFileSync(join(cwd, ".claude/hooks/sdlc-skills/config-defaults.sh"), "utf8");
  assert.doesNotMatch(defaults, /_DESIGNER:=/);
  assert.match(defaults, /_TECH_LEAD:=/);
  const claude = readFileSync(join(cwd, "CLAUDE.md"), "utf8");
  const block = claude.slice(claude.indexOf("<!-- FACTORY:feature-development START -->"), claude.indexOf("<!-- FACTORY:feature-development END -->"));
  assert.ok(block.length > 0, "the factory block was spliced");
  assert.doesNotMatch(block, /designer/i);
});

// --exclude rewrites a remembered list, so a slip must not reach the lock: a
// trailing --exclude would clear it, and `--exclude --update` would save
// "--update" as an id and drop the update. Both are usage errors; the lock and
// the project stay as they were. `--exclude ""` still clears on purpose.
for (const argv of [["--exclude"], ["--exclude", "--update"]]) {
  test(`init ${argv.join(" ")} is a usage error and leaves the lock alone`, () => {
    const dir = mkdtempSync(join(tmpdir(), "exclude-usage-"));
    mkdirSync(join(dir, ".agents"));
    const lockFile = join(dir, ".agents/sdlc-skills.lock.json");
    const lock = `${JSON.stringify({ v: 1, excluded: ["designer"] })}\n`;
    writeFileSync(lockFile, lock);
    const r = spawnSync(process.execPath, [INIT, "init", "--factory", "feature-development", "--target", "claude", "--yes", ...argv], { cwd: dir, encoding: "utf8", env: isolated(dir) });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /--exclude needs a value/);
    assert.equal(readFileSync(lockFile, "utf8"), lock, "the remembered list is unchanged");
    assert.ok(!existsSync(join(dir, ".claude")), "nothing was installed");
  });
}

test("parseArgs: --exclude takes the next token as its value, and an empty string clears", () => {
  assert.deepEqual(parseArgs(["init", "--exclude", "designer,ba", "--update"]).exclude, ["designer", "ba"]);
  assert.deepEqual(parseArgs(["init", "--exclude", ""]).exclude, []);
  const trailing = parseArgs(["init", "--update", "--exclude"]);
  assert.equal(trailing.exclude, null);
  assert.ok(trailing.usageErrors.length === 1);
  const flag = parseArgs(["init", "--exclude", "--update"]);
  assert.equal(flag.update, true, "--update is still read as a flag");
  assert.equal(flag.exclude, null);
  assert.ok(flag.usageErrors.length === 1);
});
