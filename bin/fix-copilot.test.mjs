// fix-copilot turns agent folders into Copilot's single files. The form the
// docs give must run, and each converted agent must name the place its persona
// really went to, never another host's copy.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const roles = new Map(); // folder name in the project → source folder
for (const owner of ["", ...readdirSync(join(ROOT, "bundles")).map((b) => join("bundles", b))]) {
  const dir = join(ROOT, owner, "agents");
  if (!existsSync(dir)) continue;
  for (const name of readdirSync(dir)) if (existsSync(join(dir, name, "SOUL.md"))) roles.set(`${owner}|${name}`, join(dir, name));
}

const made = [];
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));
function convert(sources, args, dir = ".github/agents") {
  const cwd = mkdtempSync(join(tmpdir(), "fix-copilot-"));
  made.push(cwd);
  mkdirSync(join(cwd, dir), { recursive: true });
  for (const src of sources) cpSync(src, join(cwd, dir, src.split("/").at(-1)), { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const r = spawnSync(process.execPath, [join(ROOT, "bin/init.mjs"), ...args], { cwd, encoding: "utf8", env: { ...env, HOME: cwd } });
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
      const name = src.split("/").at(-1);
      (batches.find((b) => !b.has(name)) ?? batches[batches.push(new Map()) - 1]).set(name, src);
    }
    for (const batch of batches) {
      const dir = mode === "sibling" ? "custom/agents" : ".github/agents";
      const cwd = convert([...batch.values()], ["init", "fix-copilot", "--soul", mode, "--dir", dir], dir);
      for (const [name, src] of batch) {
        const text = readFileSync(join(cwd, dir, `${name}.agent.md`), "utf8");
        const namesPersona = readFileSync(join(src, "AGENT.md"), "utf8").includes("SOUL.md");
        assert.doesNotMatch(text, /\.claude\/agents\/[^`\s]*SOUL\.md/, `${src}: names Claude's copy`);
        assert.doesNotMatch(text, /`SOUL\.md` in this directory for/, src);
        if (mode === "inline") {
          assert.match(text, /^## Persona$/m, src);
          if (namesPersona) assert.match(text, /Persona section/, src);
        } else {
          const at = WHERE[mode](dir, name);
          // In memory mode the dispatch hook finds it, also for a role that never names it.
          if (namesPersona || mode !== "memory") assert.ok(text.includes(`\`${at}\``), `${src}: does not name ${at}`);
          assert.equal(readFileSync(join(cwd, at), "utf8"), readFileSync(join(src, "SOUL.md"), "utf8"), at);
        }
        if (mode !== "memory") assert.doesNotMatch(text, /`SOUL\.md`,(?: and it is)?\s+(?:\*\*)?injected into|do not need to\s+go and read it/, `${src}: says the persona is injected`);
      }
    }
  });
