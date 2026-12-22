// fix-copilot turns agent folders into Copilot's single files. The form the
// docs give must run, and each converted agent must name the place its persona
// really went to, never another host's copy.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const roles = new Map(); // folder name in the project → source folder
for (const owner of ["", ...readdirSync(join(ROOT, "bundles")).map((b) => `bundles/${b}`)]) {
  const dir = join(ROOT, owner, "agents");
  if (!existsSync(dir)) continue;
  for (const name of readdirSync(dir)) if (existsSync(join(dir, name, "SOUL.md"))) roles.set(`${owner}|${name}`, join(dir, name));
}

const made = [];
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
function convert(sources, args, dir = ".github/agents", before = () => {}) {
  const cwd = mkdtempSync(join(tmpdir(), "fix-copilot-"));
  made.push(cwd);
  mkdirSync(join(cwd, dir), { recursive: true });
  for (const src of sources) cpSync(src, join(cwd, dir, basename(src)), { recursive: true });
  before(cwd);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const r = spawnSync(process.execPath, [join(ROOT, "bin/init.mjs"), ...args], { cwd, encoding: "utf8", env: { ...env, HOME: cwd, SDLC_SKILLS_CACHE_DIR: join(cwd, ".cache"), GIT_CONFIG_GLOBAL: join(ROOT, "bin/fixtures/security-testing-e2e/no-network.gitconfig") } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return cwd;
}

test("both `init fix-copilot`, as the docs write it, and `fix-copilot` convert", () => {
  const ba = [roles.get("bundles/feature-development|ba")];
  for (const args of [["init", "fix-copilot"], ["fix-copilot"]])
    assert.ok(existsSync(join(convert(ba, args), ".github/agents/ba.agent.md")), args.join(" "));
});

const WHERE = {
  memory: (dir, n) => `.agents/memory/${n}/SOUL.md`,
  sibling: (dir, n) => `${dir}/${n}.soul.md`,
  keep: (dir, n) => `${dir}/${n}/SOUL.md`,
};
for (const mode of ["memory", "sibling", "keep", "inline"])
  test(`--soul ${mode}: every shipped role names where its persona is`, () => {
    assert.ok(roles.size > 20, `only ${roles.size} roles found`);
    // The same role name ships in several factories: one project per copy.
    const batches = [];
    for (const src of roles.values()) {
      const name = basename(src);
      (batches.find((b) => !b.has(name)) ?? batches[batches.push(new Map()) - 1]).set(name, src);
    }
    for (const batch of batches) {
      const dir = mode === "sibling" ? "custom/agents" : ".github/agents";
      const cwd = convert([...batch.values()], ["init", "fix-copilot", "--soul", mode, "--dir", dir], dir);
      for (const [name, src] of batch) {
        const text = readFileSync(join(cwd, dir, `${name}.agent.md`), "utf8");
        assert.doesNotMatch(text, /\.claude\/agents\/[^`\s]*SOUL\.md/, `${src}: names Claude's copy`);
        assert.doesNotMatch(text, /`SOUL\.md` in this directory for/, src);
        if (mode === "inline") {
          const body = readFileSync(join(src, "SOUL.md"), "utf8").replace(/^#\s+[^\n]*\n+/, "").trim();
          assert.ok(text.includes(`## Persona\n\n${body}`), `${src}: persona text is missing`);
        } else {
          const at = WHERE[mode](dir, name);
          assert.ok(text.includes(`\`${at}\``), `${src}: does not name ${at}`);
          assert.equal(readFileSync(join(cwd, at), "utf8"), readFileSync(join(src, "SOUL.md"), "utf8"), at);
        }
        if (mode !== "memory") assert.ok(!text.includes(`.agents/memory/${name}/SOUL.md`), `${src}: names the memory folder`);
        if (mode !== "memory") assert.doesNotMatch(text, /role memory \(`SOUL\.md`|`SOUL\.md`,(?: and it is)?\s+(?:\*\*)?injected into|do not need to\s+go and read it/, `${src}: says the persona is injected`);
      }
    }
  });

test("conversion keeps every other file in the agent's folder", () => {
  const src = roles.get("|personal-assistant");
  for (const mode of ["memory", "sibling", "inline", "keep"]) {
    const cwd = convert([src], ["init", "fix-copilot", "--soul", mode]);
    const at = join(cwd, ".github/agents/personal-assistant");
    assert.ok(existsSync(join(at, "persona/USER.md")) && existsSync(join(at, "RULES.md")), mode);
    assert.ok(!existsSync(join(at, "AGENT.md")), mode);
  }
});

test("a normal Copilot install names the persona file it wrote", () => {
  for (const [key, src] of roles) {
    const [owner, name] = key.split("|");
    if (!["ba", "release-engineer", "personal-assistant", "security-lead"].includes(name)) continue;
    const cwd = convert([], ["init", "--agents", owner ? `${basename(owner)}/${name}` : name, "--target", "copilot", "--yes"]);
    const at = `.agents/memory/${name}/SOUL.md`;
    const text = readFileSync(join(cwd, `.github/agents/${name}.agent.md`), "utf8");
    assert.ok(text.includes(`\`${at}\``), `${key}: does not name ${at}`);
    assert.doesNotMatch(text, /\.claude\/agents\/[^`\s]*SOUL\.md/, key);
    assert.equal(readFileSync(join(cwd, at), "utf8"), readFileSync(join(src, "SOUL.md"), "utf8"), at);
  }
});

test("a persona already at the destination is not overwritten", () => {
  const src = roles.get("bundles/feature-development|ba");
  for (const [mode, at] of [["memory", ".agents/memory/ba/SOUL.md"], ["sibling", ".github/agents/ba.soul.md"]]) {
    const cwd = convert([src], ["init", "fix-copilot", "--soul", mode], ".github/agents", (p) => {
      mkdirSync(join(p, ".agents/memory/ba"), { recursive: true });
      writeFileSync(join(p, at), "my own persona");
    });
    assert.equal(readFileSync(join(cwd, at), "utf8"), "my own persona", mode);
    assert.ok(existsSync(join(cwd, ".github/agents/ba/AGENT.md")), `${mode}: the source is left alone`);
  }
});

test("a destination that links back to the source is left alone", { skip: process.platform === "win32" }, () => {
  const src = roles.get("bundles/feature-development|ba");
  const cwd = convert([src], ["init", "fix-copilot"], ".github/agents", (p) => {
    mkdirSync(join(p, ".agents/memory/ba"), { recursive: true });
    symlinkSync("../../../.github/agents/ba/SOUL.md", join(p, ".agents/memory/ba/SOUL.md"));
  });
  assert.equal(readFileSync(join(cwd, ".agents/memory/ba/SOUL.md"), "utf8"), readFileSync(join(src, "SOUL.md"), "utf8"));
});
