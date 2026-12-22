// The install record says which factory and version each installed role came from, per host. A copy the run left alone keeps its entry.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const run = promisify(execFile), root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const EXTERNALS = JSON.parse(readFileSync(join(root, "skills.json"), "utf8")).skills.filter((e) => e.repo).map((e) => e.id).join(",");
const { CLAUDE_PROJECT_DIR, NODE_TEST_CONTEXT, ...base } = process.env;
const sandbox = mkdtempSync(join(tmpdir(), "roles-lock-")), env = { ...base, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file", SDLC_SKILLS_CACHE_DIR: join(sandbox, "cache") };
const project = () => { const d = mkdtempSync(join(sandbox, "p-")); execFileSync("git", ["init", "-q"], { cwd: d, env }); return d; };
const init = (cwd, ...args) => run("node", [join(root, "bin/init.mjs"), "init", "--yes", "--exclude", EXTERNALS, ...args], { cwd, env, encoding: "utf8" });
const file = (cwd) => join(cwd, ".agents/sdlc-skills.lock.json"), lock = (cwd) => JSON.parse(readFileSync(file(cwd), "utf8"));
const from = (factory, v = version) => ({ factory, version: v });

describe("roles in the install record", { concurrency: true }, () => {
  test("every role of a factory is recorded for each host it was installed on", async () => {
    const cwd = project(); await init(cwd, "--factory", "feature-development", "--target", "claude,codex");
    const { roles } = lock(cwd);
    assert.deepEqual(Object.keys(roles).sort(), ["claude", "codex"]);
    assert.deepEqual(roles.claude["tech-lead"], from("feature-development")); assert.deepEqual(roles.codex["tech-lead"], from("feature-development"));
    for (const name of Object.keys(roles.claude)) assert.ok(existsSync(join(cwd, ".claude/agents", name)), name);
  });
  test("a copy that stays because another factory has the same id keeps its entry; an update takes it over", async () => {
    const cwd = project(); await init(cwd, "--factory", "feature-development", "--target", "claude"); await init(cwd, "--factory", "test-automation", "--target", "claude");
    assert.deepEqual(lock(cwd).roles.claude.scout, from("feature-development")); assert.deepEqual(lock(cwd).roles.claude["test-automation-lead"], from("test-automation"));
    await init(cwd, "--factory", "test-automation", "--target", "claude", "--update"); assert.deepEqual(lock(cwd).roles.claude.scout, from("test-automation"));
  });
  test("an update records the new version, but not for a role it left alone because of local changes", async () => {
    const cwd = project(); await init(cwd, "--factory", "feature-development", "--target", "claude");
    const old = lock(cwd); for (const r of Object.values(old.roles.claude)) r.version = "0.0.1"; writeFileSync(file(cwd), JSON.stringify(old));
    appendFileSync(join(cwd, ".claude/agents/tech-lead/AGENT.md"), "\nours\n");
    execFileSync("git", ["add", "-A"], { cwd, env }); execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@x", "commit", "-qm", "one"], { cwd, env }); appendFileSync(join(cwd, ".claude/agents/tech-lead/AGENT.md"), "more\n");
    await init(cwd, "--factory", "feature-development", "--target", "claude", "--update").catch(() => {});
    const { claude } = lock(cwd).roles; assert.deepEqual(claude["tech-lead"], from("feature-development", "0.0.1")); assert.deepEqual(claude["project-manager"], from("feature-development"));
  });
  test("a single agent is recorded under the factory it came from; one that belongs to no factory is not", async () => {
    const cwd = project(); await init(cwd, "--agents", "test-automation/scout,personal-assistant", "--target", "claude");
    assert.deepEqual(lock(cwd).roles, { claude: { scout: from("test-automation") } });
  });
});
