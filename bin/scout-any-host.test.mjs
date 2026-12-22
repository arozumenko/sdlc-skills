// Scout is the step every team starts with, on every host: the guide its body
// names must be on disk where agents are single files (Copilot, Codex), it must
// be able to list the team there, and it writes to a tracker only after a yes.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const NO_NETWORK = join(ROOT, "bin/fixtures/security-testing-e2e/no-network.gitconfig");
const HOSTS = { claude: [".claude", "scout/AGENT.md"], copilot: [".github", "scout.agent.md"], codex: [".codex", "scout.toml"], cursor: [".cursor", "scout/AGENT.md"], windsurf: [".windsurf", "scout/AGENT.md"] };
const FACTORIES = [["feature-development", "seeding-a-project"], ["test-automation", "seeding-automation-project"]];
const GUIDE = "references/exploration-workflow.md";
const REFERENCES = ["templates.md", "team-comms-templates.md", "team-comms-workflow.md", "role-customization.md"];

const made = [];
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
const project = () => (made.push(mkdtempSync(join(tmpdir(), "scout-host-"))), made.at(-1));
function init(cwd, ...args) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const env = { ...clean, HOME: cwd, SDLC_SKILLS_CACHE_DIR: join(cwd, ".cache"), GIT_CONFIG_GLOBAL: NO_NETWORK, GIT_CONFIG_NOSYSTEM: "1" };
  const r = spawnSync(process.execPath, [join(ROOT, "bin/init.mjs"), "init", ...args, "--yes"], { cwd, encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
const flat = (path) => readFileSync(path, "utf8").replace(/\s+/g, " ");
const source = (path) => flat(join(ROOT, "bundles", path));

for (const [factory, skill] of FACTORIES) {
  for (const [host, [dir, file]] of Object.entries(HOSTS))
    test(`${factory} scout on ${host}: the guide it is told to read is installed`, () => {
      const cwd = project();
      init(cwd, "--agents", `${factory}/scout`, "--target", host);
      assert.ok(flat(join(cwd, dir, "agents", file)).includes(`\`${GUIDE}\` in your **\`${skill}\`** skill folder`));
      const at = join(cwd, dir, "skills", skill);
      const guide = readFileSync(join(at, GUIDE), "utf8");
      for (const f of REFERENCES) {
        assert.ok(guide.includes(`\`${f}\``), `the guide names ${f}`);
        assert.ok(existsSync(join(at, "references", f)), `${f} is next to the guide`);
      }
      assert.doesNotMatch(guide, /`[^`]*skills\/seeding-/, "links resolve from the guide's own folder");
    });

  test(`${factory} scout on codex: the command it gives for an outdated shared skill brings the guide`, () => {
    const cwd = project();
    const old = join(cwd, ".claude/skills", skill);
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, "SKILL.md"), `---\nname: ${skill}\ndescription: old copy\n---\n`);
    init(cwd, "--agents", `${factory}/scout`, "--target", "codex");
    assert.ok(!existsSync(join(cwd, ".codex/skills", skill, GUIDE)) && !existsSync(join(old, GUIDE)), "the outdated copy is shared");
    const scout = flat(join(cwd, ".codex/agents/scout.toml"));
    assert.ok(scout.includes(`\`npx github:arozumenko/sdlc-skills init --skills ${factory}/${skill} --target <host> --update --yes\``));
    assert.match(scout, /`claude` when it is in `\.claude\/skills\/`, which Codex shares/);
    const out = init(cwd, "--skills", `${factory}/${skill}`, "--target", "claude", "--update");
    assert.ok(existsSync(join(old, GUIDE)), out);
  });

  test(`${factory} scout: local record, tracker only after a yes, on the first run and on a refresh`, () => {
    const agent = source(`${factory}/agents/scout/AGENT.md`);
    assert.match(agent, /onboarding record .* to `\.agents\/onboarding\.md`\. Copy it to the project's tracker only when one is recorded in `\.agents\/profile\.md` and the engineer says yes/);
    assert.match(agent, /what you refreshed and why in `\.agents\/onboarding\.md`\. A tracker comment follows .* only when the engineer says yes/);
    const guide = source(`${factory}/skills/${skill}/${GUIDE}`);
    assert.match(guide, /Ask the engineer first, then file/);
    assert.doesNotMatch(guide, /gh issue create/);
  });

  test(`${factory} scout: a re-seed keeps recorded answers`, () => {
    assert.match(source(`${factory}/skills/${skill}/references/scout-survey.md`), /never downgrade a hand-filled field back to `Unconfirmed`\. .* or keep the existing value and note the discrepancy .* \(non-interactive\)/);
  });

  test(`${factory} scout can list the team and write its comms file on every host`, () => {
    const comms = source(`${factory}/skills/${skill}/references/team-comms-workflow.md`);
    for (const [dir] of Object.values(HOSTS)) assert.ok(comms.includes(`[ -d ${dir}/agents ]`), dir);
    for (const shape of ["<name>/AGENT.md", "<name>.agent.md", "<name>.toml"]) assert.ok(comms.includes(shape), shape);
    assert.match(comms, /file name is the role id/);
    assert.match(comms, /`name` inside the file is what you call it by; on Codex it has underscores/);
    assert.match(comms, /Codex, Cursor and Windsurf have no template/);
    assert.match(comms, /replace the `subagent_type` column .* with the name this host calls each role by/);
    assert.match(comms, /never leave Claude's `Agent\(\.\.\.\)` syntax in another host's section/);
  });
}

test("where the role-customization guide says a role's text lives is where the installer puts it", () => {
  const cwd = project();
  init(cwd, "--agents", "test-automation/test-automation-lead", "--target", "copilot,codex");
  const role = "test-automation-lead";
  const paths = { copilotSoul: `.agents/memory/${role}/SOUL.md`, copilot: `.github/agents/${role}.agent.md`, codex: `.codex/agents/${role}.toml` };
  for (const p of Object.values(paths)) assert.ok(existsSync(join(cwd, p)), p);
  const toml = readFileSync(join(cwd, paths.codex), "utf8");
  assert.match(toml, /^## Persona$/m);
  assert.match(toml, /^name = "test_automation_lead"$/m);
  assert.match(toml, /^description = /m);
  for (const [factory, skill] of FACTORIES) {
    const guide = source(`${factory}/skills/${skill}/references/role-customization.md`);
    for (const p of Object.values(paths)) assert.ok(guide.includes(`\`${p.replace(role, "<name>")}\``), p);
    assert.match(guide, /keep the file or folder name and the `name` field/);
    assert.match(guide, /first that exists: `\.agents\/memory\/<name>\/SOUL\.md`, `\.github\/agents\/<name>\.soul\.md`, `\.github\/agents\/<name>\/SOUL\.md`, the `Persona` section/);
    assert.match(guide, /Ignore a `\.claude\/` path/);
    assert.doesNotMatch(guide, /Update the YAML frontmatter `name`/);
  }
});
