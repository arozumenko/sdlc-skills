#!/usr/bin/env node
/**
 * sdlc-skills installer.
 *
 * Three ways to consume this repo:
 *
 *   1. Claude Code plugin marketplace (preferred inside Claude Code):
 *        /plugin marketplace add arozumenko/sdlc-skills
 *        /plugin install sdlc-skills@sdlc-skills
 *
 *   2. This CLI (works for Claude Code, Cursor, Windsurf, GitHub Copilot,
 *      Codex — installs agents and skills in each host's native form:
 *      directories (Claude/Cursor/Windsurf), flat .agent.md (Copilot), or
 *      .codex/agents/<name>.toml (Codex)):
 *        npx github:arozumenko/sdlc-skills init
 *        npx github:arozumenko/sdlc-skills init --all
 *        npx github:arozumenko/sdlc-skills init --agents ba,tech-lead,pm
 *        npx github:arozumenko/sdlc-skills init --skills bugfix-workflow,code-review
 *        npx github:arozumenko/sdlc-skills init --agents all --skills all
 *        npx github:arozumenko/sdlc-skills init --update   # overwrite existing
 *        npx github:arozumenko/sdlc-skills init --target claude
 *
 *      GitHub Copilot CLI target (--target copilot) flattens agents to
 *      `.github/agents/<name>.agent.md` (not a directory) with SOUL.md
 *      appended as a `## Persona` section, and rewrites `model: sonnet`
 *      → `model: Claude Sonnet 5` (Copilot's picker display name). The
 *      Codex target assigns each role a concrete Codex (GPT) model by name.
 *      Other targets keep the directory layout and the authored model.
 *
 *      To repair an already-directory-installed project for Copilot:
 *        npx github:arozumenko/sdlc-skills init fix-copilot
 *        npx github:arozumenko/sdlc-skills init fix-copilot --soul keep
 *        npx github:arozumenko/sdlc-skills init fix-copilot --dry-run
 *        npx github:arozumenko/sdlc-skills init fix-copilot --help
 *
 *   3. agentskills.io / Vercel / any third-party tool: point directly at
 *      skills/<name>/SKILL.md — the agentskills.io spec frontmatter is
 *      authoritative at that path.
 *
 * This installer only covers modes 1 and 2. The plugin marketplace path
 * is handled natively by Claude Code and does not invoke this script.
 *
 * Every CLI install also wires the core hooks/ scripts (per-role memory +
 * lean .agents/*.md project-context injection) into each target's native hook
 * config — Claude .claude/settings.json, Cursor .cursor/hooks.json, Copilot
 * .github/hooks/sdlc-skills.json. See installCoreHooks() and hooks/README.md.
 */

import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync, rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { join, dirname, basename, relative, resolve, isAbsolute } from "path";
import { fileURLToPath } from "url";
import {
  resolveSelection as resolveDevRoleSelection,
  implicitSelectionWarning,
  buildOverlays,
  buildBriefingPlan,
  composeBriefing,
  briefingDescription,
  filterRoleSections,
  dropSectionsAlreadyIn,
  fenceOpener,
  closesFence,
} from "./lib/factory-selection.mjs";
import { buildItemIndex, resolveItem, catalogIds, itemKnown } from "./lib/item-resolver.mjs";
import { extractSkillMdName } from "./lib/skill-md.mjs";
import { CORE_HOOK_FILES, CORE_HOOK_EXE, expectedCoreHookSpec } from "./lib/core-hook-spec.mjs";
import { LOCK_FILE, readLock, writeLock, mergeLock, packageInfo } from "./lib/lock.mjs";
import { applyTracking, protectRecords, trackingState } from "./lib/delivery-tracking.mjs";
import { execSync, execFileSync, spawnSync } from "child_process";
import { homedir, userInfo } from "os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = join(__dirname, "..");
const CWD = process.cwd();

// Directory (relative to PKG_ROOT) that physically holds the factories. The
// concept and the `--factory` flag keep the "factory" name, and each factory
// still carries a `factory.json` manifest + `FACTORY.md` descriptor — only the
// containing folder was renamed to `bundles/`.
const FACTORIES_DIR = "bundles";

const TARGETS = [
  { id: "claude", dir: ".claude", label: "Claude Code" },
  { id: "cursor", dir: ".cursor", label: "Cursor" },
  { id: "windsurf", dir: ".windsurf", label: "Windsurf" },
  { id: "copilot", dir: ".github", label: "GitHub Copilot" },
  { id: "codex", dir: ".codex", label: "Codex" },
];

// GitHub Copilot's model picker lists Claude models by display name
// ("Claude Sonnet 5"), not by a dashed provider id. Copilot agent frontmatter
// must match that display name, so the Copilot flatten path maps each authored
// `model:` alias through this table.
const COPILOT_MODEL_NAMES = {
  sonnet: "Claude Sonnet 5",
  opus: "Claude Opus 5",
  haiku: "Claude Haiku 4.5",
};

// ---------------------------------------------------------------------------
// Catalog discovery — read the agents/ and skills/ dirs at the repo root so
// the installer stays correct as content is added or removed. No hardcoded
// lists.
// ---------------------------------------------------------------------------

function listDirs(parent) {
  const root = join(PKG_ROOT, parent);
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((name) => !name.startsWith(".") && name !== "README.md")
    .filter((name) => {
      try {
        return statSync(join(root, name)).isDirectory();
      } catch {
        return false;
      }
    })
    .sort();
}

// Recursively copy a tree into the user's project, dereferencing every
// symlink (top-level AND nested). Node's `cpSync({ dereference: true })`
// only follows the source root if it's a symlink — internal symlinks get
// converted to absolute-path links into the source location, which is fatal
// for our installer because the source lives in the npx cache or this
// repo (neither exists on the user's machine after install). Upstream
// content sometimes ships intra-skill symlinks (e.g. twostraws' Swift skills
// have a `skills/<name>/references → ../../references` symlink to satisfy
// multiple plugin layouts) — those need to be materialized.
//
// The copy stays inside one allowed root: a symlink whose real target is
// outside it is skipped with a warning, so a link cannot pull a file from
// elsewhere on the machine into the project. Callers name the root — the
// package root for in-repo content, the fetched checkout for an external
// skill. With no root, it is the tree being copied (for a top-level symlink,
// the folder that holds the link). A link back to a folder already being
// copied (a cycle) is skipped too.
export function copyTreeDereferenced(src, dest, { force = false, root } = {}) {
  let stat;
  try { stat = lstatSync(src); } catch { return; }
  const isLink = stat.isSymbolicLink();
  const allowed = realpathSync(root ?? (isLink ? dirname(src) : src));
  // Start from a real path so every folder on the way down is one: the cycle
  // check compares real paths. A top-level link is resolved, and checked, below.
  copyTreeWithin(isLink ? src : realpathSync(src), dest, force, allowed, new Set());
}

function isWithinDir(dir, path) {
  for (let cur = path; ; cur = dirname(cur)) {
    if (cur === dir) return true;
    if (dirname(cur) === cur) return false;
  }
}

// What is at `path` itself, without following a link: a symlink counts as
// present even when its target is gone. undefined when nothing is there.
function entryAt(path) {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined; // ENOTDIR: a parent is a file
  }
}

function copyTreeWithin(src, dest, force, allowed, ancestors) {
  let stat;
  try { stat = lstatSync(src); } catch { return; }
  if (stat.isSymbolicLink()) {
    const real = realpathSync(src);
    if (!isWithinDir(allowed, real)) {
      console.error(`  ! skipped symlink ${src} → ${real} (outside ${allowed}; not copied)`);
      return;
    }
    return copyTreeWithin(real, dest, force, allowed, ancestors);
  }
  if (stat.isDirectory()) {
    if (ancestors.has(src)) {
      console.error(`  ! skipped symlink back to ${src} (a directory cycle; not copied again)`);
      return;
    }
    ancestors.add(src);
    mkdirSync(dest, { recursive: true });
    for (const entry of readdirSync(src)) {
      copyTreeWithin(join(src, entry), join(dest, entry), force, allowed, ancestors);
    }
    ancestors.delete(src);
    return;
  }
  if (stat.isFile()) {
    if (force || !existsSync(dest)) copyFileSync(src, dest);
    return;
  }
  // Sockets, fifos, etc. — skip silently (none expected in skill/agent content).
}

function loadCatalog() {
  const index = buildItemIndex(PKG_ROOT);
  return {
    agents: catalogIds(index, "agents"),
    skills: catalogIds(index, "skills"),
    registry: loadSkillRegistry(),
    index,
  };
}

// ---------------------------------------------------------------------------
// Factories — factories/<id>/factory.json describes a curated team: which shared
// agents to install, any team-wide extra skills, per-role briefing overlays,
// team instructions, and hooks. See factories/SPEC.md. A factory expands into
// the normal agent/skill install path: its `agents` populate the agent
// selection (so each agent's declared skills auto-resolve as usual) and its
// `skills` are appended as extras. `localAgents` live in factories/<id>/agents/
// and install like shared agents but from the factory dir. `localSkills` live
// in factories/<id>/skills/ and install like monorepo skills but from the
// factory dir — they don't need a skills.json entry and are scoped to the
// factory (an agent in another team that declares the same id would resolve
// it against the global catalog, not this factory's copy).
// ---------------------------------------------------------------------------

function listFactories() {
  const root = join(PKG_ROOT, FACTORIES_DIR);
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((d) => existsSync(join(root, d, "factory.json")))
    .sort();
}

function loadFactory(id) {
  const dir = join(PKG_ROOT, FACTORIES_DIR, id);
  const manifest = join(dir, "factory.json");
  if (!existsSync(manifest)) {
    console.error(`  ! Unknown factory: ${id}`);
    console.error(`    Available factories: ${listFactories().join(", ") || "(none)"}`);
    process.exit(1);
  }
  let b;
  try {
    b = JSON.parse(readFileSync(manifest, "utf8"));
  } catch (err) {
    console.error(`  ! Failed to parse ${FACTORIES_DIR}/${id}/factory.json: ${err.message}`);
    process.exit(1);
  }
  b.dir = dir;
  b.agents = b.agents || [];
  b.skills = b.skills || [];
  b.localAgents = b.localAgents || [];
  b.localSkills = b.localSkills || [];
  b.briefings = b.briefings || {};
  b.skillOverlays = b.skillOverlays || {}; // role -> { add: [], remove: [] }
  b.seed = b.seed || {}; // factory-relative source → project-relative dest (reference files)
  b.coreAgents = b.coreAgents || null; // present => devRole selection path
  b.devRoles = b.devRoles || null;     // { name: { label, platform, briefing?, skillOverlay? } }
  b.platforms = b.platforms || {};     // { id: { label, briefings{}, skillOverlays{} } }
  return b;
}

// Parse the `description` field out of a SKILL.md's YAML frontmatter. Used to
// register factory-local skills into the in-memory catalog so non-Claude
// targets get a proper description in their injected SKILLS section.
function parseSkillDescription(skillMdPath) {
  if (!existsSync(skillMdPath)) return null;
  let text;
  try {
    text = readFileSync(skillMdPath, "utf8");
  } catch {
    return null;
  }
  const fm = text.match(/^---\s*\n([\s\S]*?)\n---/m);
  if (!fm) return null;
  const m = fm[1].match(/^description:\s*(.+?)\s*$/m);
  return m ? m[1].replace(/^["']|["']$/g, "") : null;
}

// Validate a factory against the catalog and resolve the skills its local
// agents declare. Returns { localAgents, extraSkillIds } and mutates
// args.agents to include the factory's shared agents.
async function applyFactory(factory, args, catalog) {
  // --exclude (or the lock's remembered list): these ids get no agent, no
  // overlay, no briefing, and the skills only they declare are not installed.
  const excluded = new Set(args.excluded || []);
  // ----- Flat dev-role selection (feature-development-style factories) -----
  // When the manifest declares devRoles, the install roster is
  // coreAgents ∪ (picked dev roles). Selection is a flat, unrestricted
  // multi-select; the picked roles' platforms drive the core-role overlays.
  if (factory.devRoles) {
    const devRoleNames = Object.keys(factory.devRoles);
    const sel = resolveDevRoleSelection({
      explicit: args.agents,
      devRoleNames,
      yes: args.yes,
      isTTY: process.stdin.isTTY,
    });
    // Core roles always install, so naming one in --agents is harmless — only
    // warn about names that match neither a dev role nor a core role.
    const coreSet = new Set(factory.coreAgents || []);
    const unknown = sel.unknown.filter((n) => !coreSet.has(n));
    if (unknown.length) {
      console.error(`  ! --agents names not recognized for ${factory.id}: ${unknown.join(", ")}`);
    }
    if (sel.unknown.length !== unknown.length) {
      console.log("  (core roles always install — no need to name them in --agents)");
    }
    let selected;
    if (sel.mode === "picker") {
      // Nothing pre-checked — the user must consciously pick the team's dev
      // role(s). Re-prompt until at least one is chosen rather than silently
      // installing an empty roster.
      const roleItems = devRoleNames.map((r) => ({
        value: r,
        label: r,
        desc: factory.devRoles[r].label,
        default: false,
      }));
      const title = "Developer roles — pick at least one (space toggles, enter confirms):";
      selected = await selectMany(title, roleItems);
      while (selected.length === 0) {
        console.log("  Select at least one developer role to continue.");
        selected = await selectMany(title, roleItems);
      }
    } else {
      selected = sel.roles;
      if (sel.implicit) console.log(implicitSelectionWarning(factory, selected));
    }
    // An excluded dev role's platform must not tune the core roles either.
    selected = selected.filter((r) => !excluded.has(r));
    // Dev roles install ONLY as factory-local agents — clear them from the global
    // --agents path so they aren't also resolved against the global catalog. For
    // a devRoles factory factory.agents is [], so the legacy union below is a no-op.
    args.agents = [...factory.agents];
    // Restrict the installed roster and pre-merge the overlays/briefings.
    factory.localAgents = [...new Set([...(factory.coreAgents || []), ...selected])];
    factory.skillOverlays = buildOverlays(factory, selected);
    const bplan = buildBriefingPlan(factory, selected);
    factory._resolvedBriefings = {};
    for (const [role, entries] of Object.entries(bplan)) {
      const resolved = entries.map((e) => ({
        label: e.label,
        content: readFileSync(join(factory.dir, e.path), "utf8"),
      }));
      factory._resolvedBriefings[role] = {
        content: composeBriefing(resolved),
        description: briefingDescription(resolved),
      };
    }
    console.log(
      `  Roster: ${factory.coreAgents.length} core + ${selected.length} dev role(s)` +
        (selected.length ? ` (${selected.join(", ")})` : " (none selected)")
    );
  }

  const excludedAgents = [...new Set([...factory.localAgents, ...factory.agents])].filter((a) => excluded.has(a));
  if (excludedAgents.length) {
    factory.localAgents = factory.localAgents.filter((a) => !excluded.has(a));
    factory.agents = factory.agents.filter((a) => !excluded.has(a));
    for (const role of excludedAgents) {
      delete factory.skillOverlays[role];
      delete factory.briefings[role];
      if (factory._resolvedBriefings) delete factory._resolvedBriefings[role];
    }
    console.log(`  Roster: ${excludedAgents.join(", ")} excluded`);
  }

  const unknownShared = factory.agents.filter((a) => !catalog.agents.includes(a));
  if (unknownShared.length) {
    console.error(
      `  ! Factory ${factory.id} references unknown agents: ${unknownShared.join(", ")}`
    );
    console.error(`    Available agents: ${catalog.agents.join(", ")}`);
    process.exit(1);
  }
  const factoryAgentsRoot = join(factory.dir, "agents");
  for (const la of factory.localAgents) {
    if (!existsSync(join(factoryAgentsRoot, la, "AGENT.md"))) {
      console.error(
        `  ! Factory ${factory.id} declares localAgent "${la}" but ${FACTORIES_DIR}/${factory.id}/agents/${la}/AGENT.md is missing`
      );
      process.exit(1);
    }
  }

  // localSkills are the capability twin of localAgents: skill content shipped
  // inside the factory dir, not the global catalog. They install like monorepo
  // skills but from factories/<id>/skills/. Register each into the in-memory
  // catalog so (a) the unknown-id partition doesn't reject them and (b)
  // injected SKILLS sections pick up a real description.
  const factorySkillsRoot = join(factory.dir, "skills");
  for (const ls of factory.localSkills) {
    const skillMd = join(factorySkillsRoot, ls, "SKILL.md");
    if (!existsSync(skillMd)) {
      console.error(
        `  ! Factory ${factory.id} declares localSkill "${ls}" but ${FACTORIES_DIR}/${factory.id}/skills/${ls}/SKILL.md is missing`
      );
      process.exit(1);
    }
    if (!registryEntry(catalog.registry, ls)) {
      catalog.registry.skills.push({
        id: ls,
        factory: factory.id,
        name: ls,
        description: parseSkillDescription(skillMd) || `Factory-local skill (${factory.id})`,
      });
    }
  }
  const localSkillSet = new Set(factory.localSkills);

  // Shared agents from the factory join any explicit --agents selection.
  const explicit = args.agents || [];
  args.agents = [...new Set([...explicit, ...factory.agents])];

  // Skills declared by local agents are resolved from the factory dir (their
  // AGENT.md lives there, not in the monorepo agents/).
  const localDeclared = new Set();
  for (const la of factory.localAgents) {
    for (const s of parseAgentSkillDeps(la, factoryAgentsRoot)) localDeclared.add(s);
  }

  // ----- Per-role skill overlays (the capability twin of briefings) -----
  // A factory tunes a shared agent's *skills* for its stack at setup:
  //   skillOverlays: { qa-engineer: { add: ["xcuitest"], remove: ["playwright-testing"] } }
  // The shared agent stays unforked — we rewrite only the installed copy's
  // `skills:` frontmatter (done in main, per target). Here we compute the
  // effective skill set so the install resolves the right union: removed
  // skills no agent still needs are dropped; added skills that resolve are
  // installed; added skills that don't exist yet are surfaced as "pending".
  const overlays = factory.skillOverlays;
  // Overlays may target a shared agent (in args.agents) OR a factory-local one
  // (via the symlink pattern, the same role can be in localAgents). Build the
  // combined roster once and validate/iterate against it.
  const combinedRoster = [...new Set([...args.agents, ...factory.localAgents])];
  for (const role of Object.keys(overlays)) {
    if (!combinedRoster.includes(role)) {
      console.error(`  ! Factory ${factory.id} skillOverlay targets "${role}", not in the team`);
      process.exit(1);
    }
  }
  const declaredOf = (a) => {
    // Factory owns its agents — read declared skills from THIS factory's copy
    // when present, else resolve the agent's real location (orphan or another
    // factory). Top-level `agents/` no longer holds factory agents.
    if (existsSync(join(factoryAgentsRoot, a, "AGENT.md")))
      return parseAgentSkillDeps(a, factoryAgentsRoot);
    const r = resolveItem(catalog.index, "agents", a);
    return r ? parseAgentSkillDeps(r.name, join(r.dir, "agents")) : [];
  };
  const isResolvable = (id) => {
    const e = registryEntry(catalog.registry, id);
    return catalog.skills.includes(id) || !!(e && e.repo);
  };
  const effectiveByAgent = {};
  const neededByAny = new Set();
  const allDeclared = new Set();
  const resolvableAdds = new Set();
  const pendingAdds = new Set();
  for (const a of combinedRoster) {
    const declared = declaredOf(a);
    declared.forEach((s) => allDeclared.add(s));
    const ov = overlays[a] || {};
    const removeSet = new Set(ov.remove || []);
    const eff = declared.filter((s) => !removeSet.has(s));
    for (const s of ov.add || []) {
      if (isResolvable(s)) {
        if (!eff.includes(s)) eff.push(s);
        resolvableAdds.add(s);
      } else {
        pendingAdds.add(s);
      }
    }
    effectiveByAgent[a] = eff;
    eff.forEach((s) => neededByAny.add(s));
  }
  // Skills that were declared somewhere but, after overlays, no agent needs.
  const droppable = new Set([...allDeclared].filter((s) => !neededByAny.has(s)));

  // Skills an excluded agent declares that nothing else in this run needs: no
  // remaining agent, not the factory's own skills list, not an explicit --skills.
  // The factory's localSkills list names them too, so drop them from it here.
  const keepAnyway = new Set([...neededByAny, ...factory.skills, ...(args.skills || [])]);
  const excludedOnly = new Set();
  for (const a of excludedAgents) for (const s of declaredOf(a)) if (!keepAnyway.has(s)) excludedOnly.add(s);
  factory.localSkills = factory.localSkills.filter((s) => !excludedOnly.has(s) && !excluded.has(s));

  // Skills satisfied by localSkills install from the factory dir, not from the
  // global catalog — strip them before partitioning so they aren't flagged as
  // unknown. The dedicated localSkills install loop in main() handles copying.
  const extraSkillIds = [...new Set([...factory.skills, ...localDeclared, ...resolvableAdds])]
    .filter((id) => !localSkillSet.has(id));

  console.log(
    `  Factory: ${factory.title || factory.id} — ${factory.agents.length} shared agent(s)` +
      (factory.localAgents.length ? `, ${factory.localAgents.length} local agent(s)` : "") +
      (factory.localSkills.length ? `, ${factory.localSkills.length} local skill(s)` : "") +
      (Object.keys(overlays).length ? `, ${Object.keys(overlays).length} skill overlay(s)` : "") +
      (extraSkillIds.length ? `, ${extraSkillIds.length} extra skill(s)` : "")
  );

  return {
    localAgents: factory.localAgents,
    factoryAgentsRoot,
    localSkills: factory.localSkills,
    factorySkillsRoot,
    extraSkillIds,
    overlays,
    effectiveByAgent,
    droppable,
    pendingAdds: [...pendingAdds],
  };
}

// Seed per-role briefing overlays into .agents/memory/<role>/project_briefing.md
// (IDE-neutral — every agent reads .agents/, regardless of host). This is the
// same slot scout fills at runtime with real, `type: project` project facts —
// once it exists it is ALWAYS left in place, even under --update, because the
// installer can't tell "still the generic factory stub" from "scout already
// seeded this with real project data." --update is for refreshing agent/skill
// definitions, not for touching scout's output; re-run scout to refresh a
// briefing on purpose. Each install also ensures a MEMORY.md index line.
function installBriefings(factory) {
  let installed = 0;
  let skipped = 0;
  // Resolved entries: [{ role, content, description }]. New factories pre-resolve
  // (merged/concatenated) in applyFactory; legacy factories read role→path here.
  let entries;
  if (factory._resolvedBriefings) {
    entries = Object.entries(factory._resolvedBriefings).map(([role, v]) => ({ role, ...v }));
  } else {
    entries = [];
    for (const [role, rel] of Object.entries(factory.briefings)) {
      const src = join(factory.dir, rel);
      if (!existsSync(src)) {
        console.log(`      ! briefing ${role} (missing in factory: ${rel})`);
        continue;
      }
      const content = readFileSync(src, "utf8");
      const dm = content.match(/^description:\s*(.+)$/m);
      entries.push({ role, content, description: dm ? dm[1].trim() : "Project overview and this role's focus" });
    }
  }
  for (const { role, content, description } of entries) {
    const destDir = join(CWD, ".agents", "memory", role);
    const dest = join(destDir, "project_briefing.md");
    if (existsSync(dest)) {
      console.log(`      — briefing ${role} (exists; kept — re-run scout to refresh it on purpose)`);
      skipped++;
      continue;
    }
    mkdirSync(destDir, { recursive: true });
    writeFileSync(dest, content);
    ensureMemoryIndexLine(destDir, role, description);
    console.log(`      ✓ briefing ${role}`);
    installed++;
  }
  return { installed, skipped };
}

// Seed loose reference files/dirs a factory ships into the project at a fixed
// path. factory.seed maps a factory-relative source → a project-relative dest.
// Create-only (IDE-neutral, like briefings): a missing dest is copied in; an
// existing dest is never removed or overwritten, with or without --update,
// because seed folders hold the user's own working documents. Files the
// factory has and the project lacks are still added. Used for reference docs
// agents read at runtime: a subagent's cwd is the project root, so a fixed
// project path is resolvable. `update` is accepted for the caller's sake and
// changes nothing here.
function installSeed(factory, update) {
  let installed = 0;
  let skipped = 0;
  for (const [src, dest] of Object.entries(factory.seed || {})) {
    const srcPath = join(factory.dir, src);
    if (!existsSync(srcPath)) {
      console.log(`      ! seed ${src} (missing in factory)`);
      continue;
    }
    const destPath = join(CWD, dest);
    if (entryAt(destPath)) { // a link counts, dangling or not: it is the user's
      const added = seedMissingFiles(srcPath, destPath, PKG_ROOT);
      console.log(`      — seed ${dest} (exists; existing files kept)${added ? ` — added ${added} new file(s)` : ""}`);
      skipped++;
      continue;
    }
    if (seedParentBlocked(destPath)) {
      skipped++;
      continue;
    }
    mkdirSync(dirname(destPath), { recursive: true });
    copyTreeDereferenced(srcPath, destPath, { force: true, root: PKG_ROOT });
    console.log(`      ✓ seed ${dest}`);
    installed++;
  }
  return { installed, skipped };
}

// Copy files a factory seed ships that the project's copy lacks; never
// overwrites. A factory can move text out of its instructions into a new seeded
// doc, and the refreshed instructions point at it, so the doc must arrive even
// on runs that otherwise leave an existing seed directory alone.
//
// Source links are checked before they are followed, under the same rules as
// copyTreeDereferenced: a link that leaves `root` (default: the seed source
// itself) or points back at a folder already being walked is skipped with a
// warning. Where the project has a file and the factory a folder, or the
// reverse, or a file where a parent folder of the destination goes, the
// project's entry is kept and one line says so.
export function seedMissingFiles(srcPath, destPath, root) {
  let stat;
  try { stat = lstatSync(srcPath); } catch { return 0; }
  if (seedParentBlocked(destPath)) return 0;
  const isLink = stat.isSymbolicLink();
  let allowed, start;
  try {
    allowed = realpathSync(root ?? (isLink ? dirname(srcPath) : srcPath));
    start = isLink ? srcPath : realpathSync(srcPath);
  } catch { return 0; }
  return seedMissingWithin(start, destPath, allowed, new Set());
}

// One line per clash per run: an update can walk the same seed more than once
// (once for each root context file that carries the factory's block).
const seedClashesReported = new Set();
function reportSeedClash(dest, what) {
  const shown = dest.startsWith(CWD) ? dest.slice(CWD.length + 1) : dest;
  const line = `      ! seed ${shown}: ${what}`;
  if (seedClashesReported.has(line)) return;
  seedClashesReported.add(line);
  console.log(line);
}

// True when something other than a folder sits where one of the seed
// destination's parent folders goes: a regular file, or a link that leads to
// no folder (dangling, or to a file). Nothing can be seeded there; the entry is
// the user's and stays. A link to a real folder is a folder.
function seedParentBlocked(destPath) {
  for (let dir = dirname(destPath); ; dir = dirname(dir)) {
    const entry = entryAt(dir);
    if (entry) {
      let leadsTo;
      try { leadsTo = statSync(dir, { throwIfNoEntry: false }); } catch { /* a link loop: no folder */ }
      if (leadsTo?.isDirectory()) return false;
      const what = entry.isSymbolicLink() ? "a link that leads to no folder" : "a file";
      reportSeedClash(destPath, `the project has ${what} where one of its parent folders goes; kept, nothing seeded`);
      return true;
    }
    if (dirname(dir) === dir) return false;
  }
}

function seedMissingWithin(src, dest, allowed, ancestors) {
  let stat;
  try { stat = lstatSync(src); } catch { return 0; }
  if (stat.isSymbolicLink()) {
    let real;
    try { real = realpathSync(src); } catch { return 0; } // dangling link: nothing to seed
    if (!isWithinDir(allowed, real)) {
      console.error(`  ! skipped symlink ${src} → ${real} (outside ${allowed}; not copied)`);
      return 0;
    }
    return seedMissingWithin(real, dest, allowed, ancestors);
  }
  const have = statSync(dest, { throwIfNoEntry: false });
  if (!have && lstatSync(dest, { throwIfNoEntry: false })) return 0; // a dangling link of the user's: kept
  if (stat.isDirectory()) {
    if (have && !have.isDirectory()) {
      reportSeedClash(dest, "the project has a file where the factory has a folder; kept");
      return 0;
    }
    if (ancestors.has(src)) {
      console.error(`  ! skipped symlink back to ${src} (a directory cycle; not copied again)`);
      return 0;
    }
    ancestors.add(src);
    let added = 0;
    for (const name of readdirSync(src)) added += seedMissingWithin(join(src, name), join(dest, name), allowed, ancestors);
    ancestors.delete(src);
    return added;
  }
  if (!stat.isFile()) return 0;
  if (have) {
    if (have.isDirectory()) reportSeedClash(dest, "the project has a folder where the factory has a file; kept");
    return 0;
  }
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
  return 1;
}

// Splice a factory's instructions.md into the project's root context files
// inside <!-- FACTORY:<id> START/END --> markers. The block is replaced in
// place on re-run (idempotent) — no --update needed. AGENTS.md (the full
// team reference every agent reads) is created if missing. CLAUDE.md is
// auto-loaded and scout-owned, so it is never created: when it exists its
// block is replaced in place, or appended if it has none — unless it imports
// AGENTS.md (`@AGENTS.md`), which already loads the block, so a second copy
// would only double it. Blocks are found by scanFactoryBlocks (whole marker
// lines). A START with no END of its own is left as text; if the file has no
// complete block of that id, a full block is appended at the end of the file.
// Every run reports the stray marker, marked "!".
//
// The matcher accepts BOTH the old `BUNDLE:<id>` marker and the current
// `FACTORY:<id>` marker (pre-rename installs left the old form in place), but
// always WRITES the new `FACTORY:<id>` form — so a project's block migrates to
// the new marker the first time it's refreshed, and every write after that
// only ever needs to match FACTORY again.
export function installInstructions(factory, cwd = CWD) {
  if (!factory.instructions) return;
  const src = join(factory.dir, factory.instructions);
  if (!existsSync(src)) {
    console.log(`      ! instructions (missing in factory: ${factory.instructions})`);
    return;
  }
  const body = filterRoleSections(readFileSync(src, "utf8"), installedRoleNames(cwd));
  for (const [file, createIfMissing] of [["AGENTS.md", true], ["CLAUDE.md", false]]) {
    const filePath = join(cwd, file);
    if (file === "CLAUDE.md" && existsSync(filePath)) {
      const text = readFileSync(filePath, "utf8");
      if (!hasFactoryBlock(text, factory.id) && importsAgentsMd(text)) {
        // A stray START of this id is no block: report it, and add nothing the import already loads.
        const note = unclosedNote(text, factory.id);
        console.log(`      ${note ? "!" : "—"} instructions ${file} (${IMPORTS_AGENTS}${note})`);
        continue;
      }
    }
    const status = spliceFactoryBlock(filePath, factory.id, body, createIfMissing);
    if (status === "absent") console.log(`      — instructions ${file} (not present; skipped)`);
    else console.log(`      ${["created", "refreshed", "appended"].includes(status) ? "✓" : "!"} instructions ${file} (${status})`);
  }
}

function spliceFactoryBlock(filePath, id, body, createIfMissing) {
  const start = `<!-- FACTORY:${id} START -->`;
  const end = `<!-- FACTORY:${id} END -->`;
  const block = `${start}\n${body.trim()}\n${end}`;
  // A marker line inside the factory's own body would cut the written block short, and every later run would add
  // the rest again. Write nothing and say so.
  if (body.split("\n").some((l) => FACTORY_MARKER.test(l))) {
    return "not written: the factory's instructions contain a block marker line";
  }
  if (!existsSync(filePath)) {
    if (!createIfMissing) return "absent";
    const title = basename(filePath, ".md");
    writeFileSync(filePath, `# ${title}\n\n${block}\n`);
    return "created";
  }
  const text = readFileSync(filePath, "utf8");
  // The first block of this id, in either marker form (a project installed before the rename keeps `BUNDLE:<id>`
  // until this rewrite gives it the FACTORY form).
  const { lines, blocks } = scanFactoryBlocks(text);
  const found = blocks.find((b) => b.id === id);
  let status, updated;
  if (found) {
    // Keep what surrounds the markers on their lines (a byte order mark or indent before START; trailing blanks and
    // the CR of a CRLF file after END), as the earlier in-text match did. The block's own lines are LF.
    const before = lines[found.start].match(/^\uFEFF? */)[0];
    const after = lines[found.end].match(/-->([ \t]*\r?)$/)[1];
    updated = dedupeFactoryBlocks([...lines.slice(0, found.start), before + block + after, ...lines.slice(found.end + 1)].join("\n"));
    status = "refreshed";
  } else {
    updated = dedupeFactoryBlocks(text.replace(/\n*$/, "\n\n") + block + "\n");
    status = "appended";
  }
  if (updated !== text) writeFileSync(filePath, updated);
  return status + unclosedNote(updated, id);
}

// A START of this id with no END of its own stays in the file as plain text. Say so on every run, so the person can
// remove it: the text after it is often a cut-short copy of old team rules that agents still read. No line number: a
// later splice in the same run can move the line, and the marker is easy to search for.
function unclosedNote(text, id) {
  const n = scanFactoryBlocks(text).unclosed.filter((u) => u.id === id).length;
  if (!n) return "";
  return n === 1
    ? "; unclosed START marker left as text: delete it and any cut-short rules after it"
    : `; ${n} unclosed START markers left as text: delete them and any cut-short rules after them`;
}

// The managed blocks of a root context file. A marker counts only as a whole line, in the old `BUNDLE:<id>` or the
// current `FACTORY:<id>` form, indented by at most 3 spaces (a byte order mark before it is allowed), with trailing
// spaces, tabs or a CR allowed; markers quoted in prose or inline code are text. A block is a START line and the next
// END line of its id. A START that first meets another START of its id, or the end of the file, is listed in
// `unclosed` and its lines stay project text. An END with no START is ignored. Lines are 0-based indexes into `lines`.
//
// Code fences are ignored unless `fences` is set, as the earlier in-text match ignored them. Any fence rule lets a
// fence opened in project text pair with a fence line in a factory body and hide a block, and then every run appends
// another copy; ignoring fences means a block the installer wrote is always found again. The cost: a fenced example
// of the markers counts as markers. dedupeFactoryBlocks sets `fences` (markers inside a fence are documentation
// there): it only drops sections inside blocks it sees, so it can never add a block.
const FACTORY_MARKER = /^\uFEFF? {0,3}<!-- (?:BUNDLE|FACTORY):(\S+) (START|END) -->[ \t]*\r?$/;
export function scanFactoryBlocks(text, { fences = false } = {}) {
  const lines = text.split("\n");
  const blocks = [], unclosed = [];
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    if (fences) {
      if (fence) { if (closesFence(lines[i], fence)) fence = null; continue; }
      const f = fenceOpener(lines[i]);
      if (f) { fence = f[1]; continue; }
    }
    const m = lines[i].match(FACTORY_MARKER);
    if (!m || m[2] !== "START") continue;
    let end = -1;
    for (let k = i + 1, inner = null; k < lines.length; k++) {
      if (fences) {
        if (inner) { if (closesFence(lines[k], inner)) inner = null; continue; }
        const g = fenceOpener(lines[k]);
        if (g) { inner = g[1]; continue; }
      }
      const n = lines[k].match(FACTORY_MARKER);
      if (n && n[1] === m[1]) { if (n[2] === "END") end = k; break; }
    }
    if (end === -1) { unclosed.push({ id: m[1], line: i }); continue; }
    blocks.push({ id: m[1], start: i, end });
    i = end;
  }
  return { lines, blocks, unclosed };
}

// Several factories ship the same team-wide section (e.g. "Agent memory — two
// layers"). Walk the managed blocks in file order and drop from each block any
// `## ` section an earlier block already carries, so a multi-factory project
// reads it once. It runs over the whole file after every splice, so the result
// depends only on the blocks' current content and order, not on which factory
// was refreshed first; on an already-deduped file it changes nothing. Blocks are
// found by scanFactoryBlocks with fences respected (markers inside a code fence
// are documentation), so text outside them (an unclosed START and the text after
// it, up to the next block, included) is never deduped, and CRLF files are
// handled like LF ones.
export function dedupeFactoryBlocks(text) {
  const { lines, blocks } = scanFactoryBlocks(text, { fences: true });
  const out = [];
  const copy = (from, to) => { for (let i = from; i < to; i++) out.push(lines[i]); }; // no spread: large files
  let earlier = "", next = 0;
  for (const { start, end } of blocks) {
    copy(next, start);
    const kept = dropSectionsAlreadyIn(lines.slice(start + 1, end).join("\n"), earlier).replace(/(\r?\n)+$/, "");
    earlier += "\n" + kept;
    out.push(lines[start]);
    if (kept) out.push(kept);
    out.push(lines[end]);
    next = end + 1;
  }
  copy(next, lines.length);
  return out.join("\n");
}

// Factory ids a root context file names, in file order, deduped: every complete
// block and every unclosed START. An unclosed START counts so --update appends a
// full block for that factory and keeps reporting the stray marker. To ask
// whether a file already has a block of an id, use hasFactoryBlock.
export function hasFactoryBlock(text, id) {
  return scanFactoryBlocks(text).blocks.some((b) => b.id === id);
}

export function managedFactoryIds(text) {
  const { blocks, unclosed } = scanFactoryBlocks(text);
  const marks = [...blocks.map((b) => [b.start, b.id]), ...unclosed.map((u) => [u.line, u.id])].sort((x, y) => x[0] - y[0]);
  return [...new Set(marks.map(([, id]) => id))];
}

// True when CLAUDE.md pulls AGENTS.md in with Claude Code's `@path` import, so
// the blocks in AGENTS.md already reach the main session. An import is an
// `@AGENTS.md` / `@./AGENTS.md` token with whitespace or a line end on both
// sides (`@AGENTS.md.` is a different path). Text Claude Code does not read
// as prose is not an import: code fences, indented code blocks, inline code
// and HTML comments. Observed on Claude Code 2.1.323; the cases are pinned in
// update-factory-blocks.test.mjs. The checks lean towards false: a wrong
// "false" doubles a block, a wrong "true" loses the team rules.
const IMPORTS_AGENTS = "imports AGENTS.md; not added";
export function importsAgentsMd(text) {
  let fence = null, inComment = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (fence) { if (closesFence(line, fence)) fence = null; continue; }
    const f = fenceOpener(line);
    if (f) { fence = f[1]; continue; }
    // Drop HTML comments, which may run over several lines.
    let rest = line, prose = "";
    while (rest) {
      const at = rest.indexOf(inComment ? "-->" : "<!--");
      if (at === -1) { if (!inComment) prose += rest; break; }
      if (!inComment) prose += rest.slice(0, at) + " ";
      rest = rest.slice(at + (inComment ? 3 : 4));
      inComment = !inComment;
    }
    if (/^(?: {4}|\t)/.test(line)) continue; // indented code block
    // Drop inline code: a run of backticks closed by a run of the same length. A run left unclosed makes the line
    // ambiguous, so it is not counted.
    prose = prose.replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, " ");
    if (prose.includes("`")) continue;
    if (/(?:^|\s)@(?:\.\/)?AGENTS\.md(?=\s|$)/.test(prose)) return true;
  }
  return false;
}

// `--update` refreshes every factory block a project already carries, not
// just the one named by `--factory`. Without this, `init --all --update`
// refreshed agents and skills while AGENTS.md/CLAUDE.md kept the team rules
// from the original install (e.g. a feature-development block missing the
// delivery-monitor section its refreshed agents rely on). Neither AGENTS.md
// nor CLAUDE.md is created and text outside the markers is preserved; seed
// files a refreshed factory ships and the project lacks are copied. `skip` is
// the factory `--factory` already spliced this run.
//
// One case adds blocks: for each block refreshed in AGENTS.md, a full
// `--update` adds the same body to an existing CLAUDE.md that lacks it
// (status "added"). A project that created CLAUDE.md after its first factory
// install had the block in AGENTS.md only; Claude Code auto-loads CLAUDE.md,
// not AGENTS.md, so the main session never got the team rules. Nothing is
// added when CLAUDE.md imports AGENTS.md (reported, so a wrong guess shows in
// the output; blocks it already carries are still refreshed), or with
// `onlyRoleFiltered` (a plain run after a roster change).
export function refreshInstalledFactoryBlocks({ cwd = CWD, pkgRoot = PKG_ROOT, skip = null, onlyRoleFiltered = false } = {}) {
  const results = [];
  const inAgents = new Map(); // factory id → block body, for the blocks refreshed in AGENTS.md
  for (const file of ["AGENTS.md", "CLAUDE.md"]) {
    const filePath = join(cwd, file);
    if (!existsSync(filePath)) continue;
    const text = readFileSync(filePath, "utf8");
    const ids = managedFactoryIds(text);
    for (const id of ids) {
      if (id === skip) continue;
      const dir = join(pkgRoot, FACTORIES_DIR, id);
      let manifest;
      try {
        manifest = JSON.parse(readFileSync(join(dir, "factory.json"), "utf8"));
      } catch {
        results.push({ file, id, status: "unknown factory; left as-is" });
        continue;
      }
      const src = manifest.instructions && join(dir, manifest.instructions);
      if (!src || !existsSync(src)) {
        results.push({ file, id, status: "no instructions in factory; left as-is" });
        continue;
      }
      const raw = readFileSync(src, "utf8");
      if (onlyRoleFiltered && !/^<!-- roles:/m.test(raw)) continue;
      const body = filterRoleSections(raw, installedRoleNames(cwd));
      for (const [src, dest] of Object.entries(manifest.seed || {})) seedMissingFiles(join(dir, src), join(cwd, dest));
      if (file === "CLAUDE.md" && !hasFactoryBlock(text, id) && importsAgentsMd(text)) {
        // Only a stray START of this id: report it, and add nothing the import already loads.
        results.push({ file, id, status: IMPORTS_AGENTS + unclosedNote(text, id) });
        continue;
      }
      results.push({ file, id, status: spliceFactoryBlock(filePath, id, body, false) });
      if (file === "AGENTS.md") inAgents.set(id, body);
    }
    if (file !== "CLAUDE.md" || onlyRoleFiltered) continue;
    const imports = importsAgentsMd(text);
    for (const [id, body] of inAgents) {
      if (ids.includes(id)) continue;
      if (imports) { results.push({ file, id, status: IMPORTS_AGENTS }); continue; }
      // "added" tells this copy apart from the "appended; unclosed START …" a file's own stray START produces.
      const status = spliceFactoryBlock(filePath, id, body, false);
      results.push({ file, id, status: status === "appended" ? "added" : status });
    }
  }
  return results;
}

// Merge a factory's hooks into each Claude target's settings.json. v1 is
// Claude-only — Cursor/Windsurf/Copilot hook formats differ, so they're
// skipped with a notice. hooks.json is a Claude hooks object (event →
// matcher-groups); the installer tags each injected group with `_factory`
// so a re-merge replaces exactly the factory's groups (idempotent) while
// leaving the user's and other factories' hooks untouched. Scripts under
// hooks/scripts/ are copied to <target>/hooks/<factory-id>/ and chmod +x.
function installHooks(factory, targets) {
  if (!factory.hooks) return;
  const hooksPath = join(factory.dir, factory.hooks);
  if (!existsSync(hooksPath)) {
    console.log(`      ! hooks (missing in factory: ${factory.hooks})`);
    return;
  }
  let hookSpec;
  try {
    hookSpec = JSON.parse(readFileSync(hooksPath, "utf8"));
  } catch (err) {
    console.log(`      ! hooks (parse failed: ${err.message})`);
    return;
  }
  const wanted = factory.targets && factory.targets.length ? factory.targets : ["claude"];
  const scriptsSrc = join(dirname(hooksPath), "scripts");
  for (const t of targets) {
    if (t.id !== "claude") {
      console.log(`      — hooks ${t.label} (only Claude supported in v1; skipped)`);
      continue;
    }
    if (!wanted.includes("claude")) continue;

    if (existsSync(scriptsSrc)) {
      const scriptsDest = join(CWD, t.dir, "hooks", factory.id);
      mkdirSync(scriptsDest, { recursive: true });
      copyTreeDereferenced(scriptsSrc, scriptsDest, { force: true });
      for (const f of readdirSync(scriptsDest)) {
        try {
          chmodSync(join(scriptsDest, f), 0o755);
        } catch {
          /* best-effort */
        }
      }
    }

    const ok = mergeClaudeSettingsHooks(
      join(CWD, t.dir, "settings.json"),
      hookSpec,
      factory.id
    );
    if (ok) console.log(`      ✓ hooks ${t.label} (settings.json)`);
  }
}

// Settings files this run has already merged into. One install can merge the
// same file more than once (core hooks, then a factory's hooks); only the first
// merge writes `<file>.bak`, so the backup holds the content the file had
// before this run, not the installer's own earlier edit. A file the run itself
// created gets no backup.
const settingsMergedThisRun = new Set();

export function mergeClaudeSettingsHooks(settingsPath, hookSpec, factoryId) {
  let settings = {};
  if (existsSync(settingsPath)) {
    const raw = readFileSync(settingsPath, "utf8");
    try {
      settings = JSON.parse(raw);
    } catch (err) {
      console.log(`      ! ${basename(settingsPath)} parse failed; left untouched: ${err.message}`);
      return false;
    }
    if (!settingsMergedThisRun.has(settingsPath)) writeFileSync(settingsPath + ".bak", raw); // back up before we touch it
  }
  settingsMergedThisRun.add(settingsPath);
  settings.hooks = settings.hooks && typeof settings.hooks === "object" ? settings.hooks : {};
  for (const [event, groups] of Object.entries(hookSpec)) {
    if (!Array.isArray(groups)) continue;
    const existing = Array.isArray(settings.hooks[event]) ? settings.hooks[event] : [];
    // Drop our prior groups — match both the current `_factory` tag and the
    // pre-rename `_bundle` tag, so a project hook-merged before the rename
    // still gets its old groups replaced instead of duplicated.
    const kept = existing.filter((g) => !g || (g._bundle !== factoryId && g._factory !== factoryId));
    const tagged = groups.map((g) => ({ ...g, _factory: factoryId }));
    settings.hooks[event] = [...kept, ...tagged];
  }
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  return true;
}

// After any install, compare OTHER factories' installed hook scripts byte-for-
// byte with THIS package's current copies. Installing factory A never touches
// factory B's hooks — correct ownership-wise, but it silently strands B on
// stale hooks when the package has since fixed them (field case: manual-qa's
// benchmark hooks without the roster guard kept firing in test-automation
// sessions long after the guard shipped). We only SIGNAL — a difference may
// also be a deliberate local patch, so nothing is overwritten here.
export function checkSiblingBundleHooks(targets, cwd = CWD, pkgRoot = PKG_ROOT) {
  const stale = new Map(); // bundleId -> [script names]
  for (const t of targets) {
    const hooksRoot = join(cwd, t.dir, "hooks");
    if (!existsSync(hooksRoot)) continue;
    let entries;
    try { entries = readdirSync(hooksRoot, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const pkgScripts = join(pkgRoot, FACTORIES_DIR, e.name, "hooks", "scripts");
      if (!existsSync(pkgScripts)) continue; // not a factory-owned dir (core hooks etc.)
      for (const f of readdirSync(pkgScripts)) {
        const installed = join(hooksRoot, e.name, f);
        if (!existsSync(installed)) continue; // partial install — its own choice
        try {
          if (readFileSync(installed, "utf8") !== readFileSync(join(pkgScripts, f), "utf8")) {
            if (!stale.has(e.name)) stale.set(e.name, new Set());
            stale.get(e.name).add(f);
          }
        } catch { /* unreadable — skip */ }
      }
    }
  }
  return new Map([...stale].map(([k, v]) => [k, [...v].sort()]));
}

// ---------------------------------------------------------------------------
// Core hooks — the repo-root hooks/ scripts that inject per-role memory and the
// lean .agents/*.md project context at session/subagent start (these replaced
// the old @-imports; see hooks/README.md). Installed on every CLI install, per
// target, in each runtime's native hook format:
//   Claude Code -> .claude/settings.json          (SessionStart + SubagentStart)
//   Cursor      -> .cursor/hooks.json             (sessionStart only — its
//                  subagentStart is permission-only and can't inject context)
//   Copilot CLI -> .github/hooks/sdlc-skills.json (sessionStart + subagentStart)
//   Windsurf    -> skipped (no documented hook API)
// The Claude *plugin* path needs none of this — it auto-discovers
// hooks/hooks.json at the plugin root. Codex/Kiro aren't CLI targets; we point
// at the shipped hooks/hooks-codex.json / hooks-kiro.json templates instead.
// ---------------------------------------------------------------------------

// ---- per-role hook defaults (config-defaults.sh) ---------------------------
// The shared hooks fire for EVERY dispatched agent in the repo. The generated
// defaults file is the roster that decides who receives context: one pair of
// lines per agent actually installed here. lib.sh treats the file's PRESENCE
// as roster mode — a role with no per-role variable then gets NOTHING
// (default-deny for host builtins, anonymous workflow agents, and whatever
// else wanders in). Regenerated on every install from the installed agent
// dirs (not this run's selection — an incremental install must not silently
// mute the previously installed bundle's agents). User overrides live in
// config.sh, sourced FIRST, so `: "${VAR:=…}"` lines here never beat them.

// Installed agents from an agents dir, format-agnostic: directories
// (Claude/Cursor/Windsurf → AGENT.md inside), flat `<name>.agent.md`
// (Copilot), `<name>.toml` (Codex), loose `<name>.md`. Returns
// [{name, file}], file = the definition to read frontmatter from (null when
// a dir has no AGENT.md).
export function readInstalledAgents(agentsDir) {
  if (!existsSync(agentsDir)) return [];
  const byName = new Map();
  for (const e of readdirSync(agentsDir, { withFileTypes: true })) {
    if (e.name.startsWith(".")) continue;
    if (e.isDirectory()) {
      const f = join(agentsDir, e.name, "AGENT.md");
      byName.set(e.name, existsSync(f) ? f : null);
    } else if (e.name.endsWith(".agent.md")) {
      byName.set(e.name.slice(0, -".agent.md".length), join(agentsDir, e.name));
    } else if (e.name.endsWith(".toml")) {
      byName.set(e.name.slice(0, -".toml".length), join(agentsDir, e.name));
    } else if (e.name.endsWith(".md")) {
      byName.set(e.name.slice(0, -".md".length), join(agentsDir, e.name));
    }
  }
  return [...byName.keys()].sort().map((name) => ({ name, file: byName.get(name) }));
}

// Roles installed in a project, across every host's agents dir. Feeds
// filterRoleSections; [] (nothing installed yet) keeps every section.
export function installedRoleNames(cwd = CWD) {
  const names = new Set();
  for (const t of TARGETS) for (const n of listInstalledAgentNames(join(cwd, t.dir, "agents"))) names.add(n);
  return [...names].sort();
}

export function listInstalledAgentNames(agentsDir) {
  return readInstalledAgents(agentsDir).map((a) => a.name);
}

// Optional per-role context declaration in the agent definition itself —
// agents are self-describing here, so "what does this role need injected"
// lives in AGENT.md frontmatter, not in a central table:
//   context-docs: manual-qa/app_profile     (space-separated; `none` = nothing)
//   context-memory: snapshot.md MEMORY.md
// Values feed the generated config-defaults.sh. Subpaths are fine — the hook
// resolves each name against .agents/. The Copilot flatten preserves
// frontmatter, and the Codex TOML transform re-emits the keys as comments, so
// the installed artifact carries the declaration on every host.
export function agentContextConfig(text, { toml = false } = {}) {
  const scope = toml ? text : (text.match(/^---\n([\s\S]*?)\n---/) || [, ""])[1];
  const grab = (key) => {
    const re = toml
      ? new RegExp(`^#\\s*${key}:\\s*(.+)$`, "m")
      : new RegExp(`^${key}:\\s*(.+)$`, "m");
    const m = scope.match(re);
    if (!m) return null;
    const v = m[1].trim().replace(/^["']|["']$/g, "");
    return v === "none" ? "__none__" : v;
  };
  return { docs: grab("context-docs"), memory: grab("context-memory") };
}

// The default lists come from lib.sh (single source of truth) — parsed, not
// duplicated, so a list change there flows into the next regeneration.
export function hookDefaultLists(libSource) {
  const grab = (name, fallback) =>
    (libSource.match(new RegExp(`^${name}="([^"]*)"`, "m")) || [, fallback])[1];
  return {
    sharedDocs: grab("SDLC_SHARED_DOCS_DEFAULT", "testing profile workflow conventions role-overrides team-comms"),
    memoryFiles: grab("SDLC_ROLE_MEMORY_FILES_DEFAULT", "SOUL.md RULES.md snapshot.md MEMORY.md project_briefing.md"),
  };
}

const roleVarSuffix = (name) => name.toUpperCase().replace(/[^A-Z0-9]/g, "_");

// A package update can change a role's shipped default (new frontmatter, new
// list in lib.sh). That must not slip by silently — but it also must not be
// treated as an error: config.sh overrides win regardless. So regeneration
// DIFFS old vs new generated content and reports which roles' defaults moved.
// Returns e.g. ["test-runner (docs)", "scout (memory)"].
export function diffRoleDefaults(oldContent, newContent) {
  const parse = (text) => {
    const map = new Map();
    const re = /^: "\$\{SDLC_(SHARED_DOCS|ROLE_MEMORY_FILES)_([A-Z0-9_]+):=(.*)\}"$/gm;
    for (let m; (m = re.exec(text)); ) map.set(`${m[1]}_${m[2]}`, m[3]);
    return map;
  };
  const before = parse(oldContent);
  const after = parse(newContent);
  const changed = [];
  for (const [key, val] of after) {
    if (before.has(key) && before.get(key) !== val) {
      const [kind, suffix] = key.startsWith("SHARED_DOCS_")
        ? ["docs", key.slice("SHARED_DOCS_".length)]
        : ["memory", key.slice("ROLE_MEMORY_FILES_".length)];
      changed.push(`${suffix.toLowerCase().replace(/_/g, "-")} (${kind})`);
    }
  }
  return changed;
}

// `agents`: names, or {name, docs?, memory?} where docs/memory come from the
// agent's own context-docs/context-memory frontmatter. A declared value is
// written VERBATIM (that role opted out of the globals — a project-wide
// SDLC_SHARED_DOCS should not drag e.g. manual-qa agents back onto docs their
// author excluded); an undeclared one gets the global-passthrough form.
export function buildRoleDefaultsFile(agents, lists) {
  const lines = [
    "# sdlc-skills per-role hook defaults — GENERATED, do not edit (regenerated on",
    "# every install/update from the agents installed in this repo).",
    "# Presence of this file = roster mode: a role with no per-role variable gets",
    "# NOTHING from the shared hooks. Grant or tune roles in config.sh (sourced",
    '# first, so its lines win), e.g.: : "${SDLC_SHARED_DOCS_MY_AGENT:=profile testing}"',
    "",
  ];
  for (const a of agents) {
    const { name, docs = null, memory = null } = typeof a === "string" ? { name: a } : a;
    const suffix = roleVarSuffix(name);
    lines.push(
      `: "\${SDLC_SHARED_DOCS_${suffix}:=${docs ?? `\${SDLC_SHARED_DOCS:-${lists.sharedDocs}}`}}"`,
      `: "\${SDLC_ROLE_MEMORY_FILES_${suffix}:=${memory ?? `\${SDLC_ROLE_MEMORY_FILES:-${lists.memoryFiles}}`}}"`,
    );
  }
  return lines.join("\n") + "\n";
}

// Copy the four hook files into destDir together (they reference each other by
// SCRIPT_DIR-relative path, so they must live side by side) and mark the
// executables +x. Also seed config.sh from config.sh.example — but ONCE: the
// scripts are always refreshed (force), whereas config.sh holds the project's
// tunables (SDLC_SHARED_DOCS etc.) and must survive re-installs, so we copy it
// only when it doesn't already exist. lib.sh sources it if present.
function copyHookScripts(destDir, agentsDir = null) {
  const srcDir = join(PKG_ROOT, "hooks");
  if (!existsSync(srcDir)) return false;
  mkdirSync(destDir, { recursive: true });
  for (const f of CORE_HOOK_FILES) {
    const s = join(srcDir, f);
    if (existsSync(s)) cpSync(s, join(destDir, f), { force: true });
  }
  for (const f of CORE_HOOK_EXE) {
    try {
      chmodSync(join(destDir, f), 0o755);
    } catch {
      /* best-effort (Windows) */
    }
  }
  const cfgExample = join(srcDir, "config.sh.example");
  const cfgDest = join(destDir, "config.sh");
  if (existsSync(cfgExample) && !existsSync(cfgDest)) cpSync(cfgExample, cfgDest);
  // The generated per-role roster — always refreshed (unlike config.sh): it is
  // machine state derived from the installed agents, not the user's tunables.
  // No agents dir (or empty) → no file → lib.sh stays in legacy allow-all mode
  // rather than muting every role in a repo we can't see agents for.
  if (agentsDir) {
    const installed = readInstalledAgents(agentsDir);
    const defsDest = join(destDir, "config-defaults.sh");
    if (installed.length) {
      const lists = hookDefaultLists(readFileSync(join(srcDir, "lib.sh"), "utf8"));
      const agents = installed.map(({ name, file }) => {
        if (!file) return { name };
        try {
          const cfg = agentContextConfig(readFileSync(file, "utf8"), { toml: file.endsWith(".toml") });
          return { name, docs: cfg.docs, memory: cfg.memory };
        } catch { return { name }; }
      });
      const content = buildRoleDefaultsFile(agents, lists);
      if (existsSync(defsDest)) {
        const moved = diffRoleDefaults(readFileSync(defsDest, "utf8"), content);
        if (moved.length)
          console.log(`      ℹ hook context defaults changed: ${moved.join(", ")} — config.sh overrides still win`);
      }
      writeFileSync(defsDest, content);
    } else if (existsSync(defsDest)) {
      rmSync(defsDest); // agents gone → drop roster mode instead of deny-all
    }
  }
  return true;
}

// Merge our entries into a version-1 hooks.json (Cursor / SDK shape),
// replacing only the entries that reference our scripts dir (idempotent) and
// leaving the user's other hooks intact. Backs up before the run's first write.
export function mergeVersionedHooks(path, spec, markerSubstr) {
  let cfg = { version: 1, hooks: {} };
  if (existsSync(path)) {
    const raw = readFileSync(path, "utf8");
    try {
      cfg = JSON.parse(raw);
    } catch (err) {
      console.log(`      ! ${basename(path)} parse failed; left untouched: ${err.message}`);
      return false;
    }
    if (!settingsMergedThisRun.has(path)) writeFileSync(path + ".bak", raw); // once per run, see settingsMergedThisRun
    if (!cfg.hooks || typeof cfg.hooks !== "object") cfg.hooks = {};
    if (!cfg.version) cfg.version = 1;
  }
  settingsMergedThisRun.add(path);
  for (const [event, entries] of Object.entries(spec)) {
    const existing = Array.isArray(cfg.hooks[event]) ? cfg.hooks[event] : [];
    const kept = existing.filter(
      (e) => !(e && typeof e.command === "string" && e.command.includes(markerSubstr))
    );
    cfg.hooks[event] = [...kept, ...entries];
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n");
  return true;
}

// Codex gates sub-agent dispatch behind [agents] in .codex/config.toml: a CLI
// orchestrator (project-manager, test-automation-lead, test-run-lead) can only
// spawn ICs when max_threads >= 1 and max_depth >= 2 (depth 2 so a main →
// orchestrator → IC chain isn't cut off at the orchestrator). Ensure both —
// create the file/section when absent, raise a value only if it's below the
// minimum, and otherwise leave the user's config untouched. Minimal section-aware
// TOML editing (stdlib only, no parser): comment-safe, preserves other tables,
// idempotent on re-run.
function ensureCodexAgentsConfig(projectDir) {
  const file = join(projectDir, ".codex", "config.toml");
  const existed = existsSync(file);
  const raw = existed ? readFileSync(file, "utf8") : "";
  const lines = raw === "" ? [] : raw.replace(/\n+$/, "").split("\n");

  const isHeader = (l) => /^\s*\[/.test(l); // any [table] / [[array-of-tables]]
  const isAgents = (l) => /^\s*\[agents\]\s*(#.*)?$/.test(l);

  const changes = [];
  let hdr = lines.findIndex(isAgents);
  if (hdr === -1) {
    if (lines.length && lines[lines.length - 1].trim() !== "") lines.push(""); // blank separator
    hdr = lines.length;
    lines.push("[agents]");
    changes.push("[agents]");
  }

  // The table body spans (hdr, end), where end is the next table header or EOF.
  let end = lines.length;
  for (let i = hdr + 1; i < lines.length; i++) {
    if (isHeader(lines[i])) { end = i; break; }
  }

  // Required minimums. max_depth = 2 (not 1) so the orchestrator can dispatch ICs
  // even when it is itself a sub-agent (main → orchestrator → IC).
  const want = { max_threads: 1, max_depth: 2 };
  const insert = [];
  for (const [key, min] of Object.entries(want)) {
    let found = false;
    for (let i = hdr + 1; i < end; i++) {
      const m = lines[i].match(new RegExp(`^\\s*${key}\\s*=\\s*(-?\\d+)`));
      if (m) {
        found = true;
        if (parseInt(m[1], 10) < min) {
          lines[i] = lines[i].replace(/=\s*-?\d+/, `= ${min}`);
          changes.push(`${key}→${min}`);
        }
        break;
      }
    }
    if (!found) { insert.push(`${key} = ${min}`); changes.push(`+${key}`); }
  }
  if (insert.length) lines.splice(hdr + 1, 0, ...insert); // new keys under the header, in order

  if (!changes.length) return { status: "ok" };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.join("\n") + "\n");
  return { status: existed ? "extended" : "created" };
}

function installCoreHooks(targets) {
  const srcDir = join(PKG_ROOT, "hooks");
  if (!existsSync(srcDir)) return;

  for (const t of targets) {
    if (t.id === "claude") {
      const s = expectedCoreHookSpec("claude");
      copyHookScripts(join(CWD, s.scriptsDir), join(CWD, t.dir, "agents"));
      if (mergeClaudeSettingsHooks(join(CWD, s.configFiles[0]), s.writeSpec, "sdlc-core"))
        console.log(`      ✓ hooks Claude Code (.claude/settings.json)`);
    } else if (t.id === "cursor") {
      const s = expectedCoreHookSpec("cursor");
      copyHookScripts(join(CWD, s.scriptsDir), join(CWD, t.dir, "agents"));
      // Cursor's subagentStart is permission-only (no context injection) — wire
      // sessionStart only; per-role memory falls back to the `memory` skill.
      // For a CLI (non-plugin) project install CURSOR_PLUGIN_ROOT isn't set, so
      // the command sets CURSOR_HOOK=1 to select the Cursor emit shape (Unix sh
      // env-prefix form — doesn't work under cmd.exe, so Windows Cursor is
      // unserved; same pattern and limitation as CODEX_HOOK below).
      if (mergeVersionedHooks(join(CWD, s.configFiles[0]), s.writeSpec, s.scriptsDir))
        console.log(`      ✓ hooks Cursor (.cursor/hooks.json)`);
    } else if (t.id === "copilot") {
      const s = expectedCoreHookSpec("copilot");
      copyHookScripts(join(CWD, s.scriptsDir), join(CWD, t.dir, "agents"));
      // Workspace event casing is event-specific in VS Code (verified live):
      //   - sessionStart fires as camelCase (both CLI and VS Code) → camelCase entry.
      //   - SubagentStart fires as PascalCase in VS Code, but camelCase in the CLI →
      //     ship BOTH. The CLI fires both but consumes only top-level additionalContext
      //     (camelCase/COPILOT_CLI) and ignores the PascalCase entry's hookSpecificOutput,
      //     so no double-injection; VS Code fires only the PascalCase one. Without the
      //     PascalCase SubagentStart, dispatched workers get NO memory in VS Code.
      // Each entry's env flag selects the emit shape in lib.sh (COPILOT_CLI → top-level
      // additionalContext; SDLC_VSCODE → hookSpecificOutput).
      // .github/hooks/<name>.json is an sdlc-owned file — write it wholesale.
      mkdirSync(join(CWD, ".github", "hooks"), { recursive: true });
      writeFileSync(join(CWD, s.configFiles[0]), JSON.stringify(s.writeSpec, null, 2) + "\n");
      console.log(`      ✓ hooks GitHub Copilot (.github/hooks/sdlc-skills.json)`);
      // .github/instructions/*.instructions.md is generated/refreshed per machine by
      // the session-start hook. We deliberately do NOT modify the project's .gitignore
      // — whether to track or ignore those files is the user's call. Just inform.
      console.log(`      ℹ .github/instructions/*.instructions.md is generated per session — add to .gitignore yourself if you don't want it tracked`);
    } else if (t.id === "codex") {
      const s = expectedCoreHookSpec("codex");
      copyHookScripts(join(CWD, s.scriptsDir), join(CWD, t.dir, "agents"));
      // Codex uses Claude's nested SessionStart/SubagentStart shape. For a CLI
      // (non-plugin) project install PLUGIN_ROOT isn't set, so the command sets
      // CODEX_HOOK=1 to select the hookSpecificOutput emit shape. (Unix sh form;
      // Codex hooks run via shell.)
      if (mergeClaudeSettingsHooks(join(CWD, s.configFiles[0]), s.writeSpec, "sdlc-core"))
        console.log(`      ✓ hooks Codex (.codex/hooks.json)`);
      // Enable sub-agent dispatch so CLI orchestrators can spawn ICs (Codex
      // disables it unless [agents] has max_threads >= 1 and max_depth >= 2).
      const agentsCfg = ensureCodexAgentsConfig(CWD);
      if (agentsCfg.status !== "ok")
        console.log(`      ✓ sub-agent dispatch enabled (.codex/config.toml [agents]; ${agentsCfg.status})`);
    } else if (t.id === "windsurf") {
      console.log(`      — hooks Windsurf (no documented hook API; skipped)`);
    }
  }
}

// The main checkout's path when `cwd` is a linked git worktree, else null (a
// plain repo, not a repo, or git missing).
function linkedWorktreeMain(cwd) {
  const r = spawnSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], { encoding: "utf8", timeout: 10000 });
  return r.status === 0 ? parseLinkedWorktreeMain(r.stdout) : null;
}

// The main checkout for the two lines `git rev-parse --git-dir --git-common-dir`
// prints, or null. Git older than 2.31 echoes --path-format=absolute as text, and a
// bare main repo or custom GIT_DIR has a common dir that is not <checkout>/.git.
export function parseLinkedWorktreeMain(stdout) {
  const [gitDir, common] = (stdout || "").trim().split("\n");
  if (!gitDir || !common || !isAbsolute(gitDir) || !isAbsolute(common)) return null;
  if (gitDir === common || basename(common) !== ".git") return null;
  return dirname(common);
}

// Ensure .agents/memory/<role>/MEMORY.md carries an index line pointing at
// project_briefing.md. Creates the index if absent; never duplicates.
function ensureMemoryIndexLine(destDir, role, description) {
  const indexPath = join(destDir, "MEMORY.md");
  const line = `- [Project briefing](project_briefing.md) — ${description || "Project overview and this role's focus"}`;
  if (!existsSync(indexPath)) {
    writeFileSync(indexPath, `# Memory index — ${role}\n\n${line}\n`);
    return;
  }
  const text = readFileSync(indexPath, "utf8");
  if (text.includes("project_briefing.md")) return; // already indexed
  writeFileSync(indexPath, text.replace(/\n*$/, "\n") + line + "\n");
}

// ---------------------------------------------------------------------------
// Skill registry — skills.json at the repo root describes every skill and
// where to fetch it:
//   monorepo entry: {id, monorepo: "sdlc-skills", name}  → copy from ./skills/<name>
//   external entry: {id, repo: "owner/repo", ref, subdir?} → git clone + symlink
// ---------------------------------------------------------------------------

export function loadSkillRegistry() {
  const registryPath = join(PKG_ROOT, "skills.json");
  if (!existsSync(registryPath)) return { skills: [] };
  try {
    return JSON.parse(readFileSync(registryPath, "utf8"));
  } catch (err) {
    console.error(`  ! Failed to parse skills.json: ${err.message}`);
    return { skills: [] };
  }
}

function registryEntry(registry, skillId) {
  return (registry.skills || []).find((e) => e.id === skillId) || null;
}

function cacheRoot() {
  // XDG-ish cache dir so clones are shared across projects.
  const base =
    process.env.SDLC_SKILLS_CACHE_DIR ||
    process.env.XDG_CACHE_HOME ||
    join(homedir(), ".cache");
  const dir = join(base, "sdlc-skills", "registry");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function shallowClone(repo, ref) {
  if (!/^[a-zA-Z0-9._\/]+$/.test(ref) || ref.startsWith('-')) {
    console.error(`  ! Invalid ref: ${ref}`);
    return null;
  }
  const dest = join(cacheRoot(), repo.replace("/", "__"));
  try {
    if (existsSync(join(dest, ".git"))) {
      execFileSync("git", ["-C", dest, "fetch", "--quiet", "--depth", "1", "origin", ref], {
        stdio: "ignore",
      });
      execFileSync("git", ["-C", dest, "checkout", "--quiet", "FETCH_HEAD"], {
        stdio: "ignore",
      });
    } else {
      if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
      execFileSync(
        "git",
        ["clone", "--quiet", "--depth", "1", "--branch", ref, `https://github.com/${repo}`, dest],
        { stdio: "ignore" }
      );
    }
    return dest;
  } catch (err) {
    console.error(`  ! git clone ${repo}@${ref} failed: ${err.message}`);
    return null;
  }
}

// True iff `name` is safe to use as a single directory name under the target
// skills dir. Guards a supply-chain path: the value comes from a third-party
// SKILL.md fetched at a moving ref, and `path.join` silently normalizes any
// traversal it contains — join(".claude/skills", "../../../x") resolves
// clean outside the project. The basename comparison catches "/" and (on
// Windows) "\"; the explicit checks catch the separators and the "."/".."
// specials on every platform, plus NUL. Exported for tests.
export function isBarePathSegment(name) {
  if (typeof name !== "string" || name === "") return false;
  if (name === "." || name === "..") return false;
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) return false;
  return basename(name) === name;
}

// True when `dest` is a symlink whose link text leads into the installer's own
// cache (the folder external skills are cloned into, SDLC_SKILLS_CACHE_DIR
// included). Only `--symlink` installs make such links, so one is the
// installer's output whether or not its target still exists: the cache may
// have been wiped, or the folder may be gone from the fresh checkout. The text
// is resolved against the link's folder, not with realpath, because the
// target may be missing.
function linksIntoCache(dest) {
  if (!entryAt(dest)?.isSymbolicLink()) return false;
  const target = resolve(dirname(dest), readlinkSync(dest));
  const cache = resolve(cacheRoot());
  let realCache = cache;
  try { realCache = realpathSync(cache); } catch { /* keep the plain path */ }
  // Strictly inside: the installer links to a folder in the cache, never to
  // the cache root, so a link to the root itself is the user's.
  const inside = (root) => target !== root && isWithinDir(root, target);
  return inside(cache) || inside(realCache);
}

function installExternalSkill(entry, targetDir, useSymlink, update) {
  const ref = entry.ref || "main";
  const clone = shallowClone(entry.repo, ref);
  if (!clone) return { status: "error" };
  const src = entry.subdir ? join(clone, entry.subdir) : clone;
  if (!existsSync(src)) {
    console.error(`  ! ${entry.id}: ${entry.subdir || "."} not found in ${entry.repo}`);
    return { status: "error" };
  }
  // Directory name for the installed skill, in three branches:
  //   1. SKILL.md exists and declares a usable `name:` → that name (parsed by
  //      the shared lib/skill-md.mjs, the same parser bin/validate-factories.mjs
  //      --check-externals uses, so the guard predicts this behavior exactly).
  //   2. SKILL.md exists but has no parseable `name:` → the registry
  //      `entry.id` (the initial value below), NOT the subdir basename.
  //   3. No SKILL.md at all → the subdir basename, else `entry.id`.
  let skillName = entry.id;
  const skillMd = join(src, "SKILL.md");
  if (existsSync(skillMd)) {
    const parsedName = extractSkillMdName(readFileSync(skillMd, "utf8"));
    // SECURITY: `parsedName` is attacker-controlled content from a third-party
    // repo cloned at a moving ref. It is about to become a path segment, and
    // on `--update` the resulting path is handed to rmSync(recursive, force).
    // `join()` *normalizes*, so a name like "../../../../tmp/x" would escape
    // the install root entirely. Accept only a bare path segment; anything
    // else is rejected loudly and we fall back to the registry id.
    if (parsedName && !isBarePathSegment(parsedName)) {
      console.error(
        `  ! ${entry.id}: refusing upstream SKILL.md name ${JSON.stringify(parsedName)} from ` +
          `${entry.repo} — it is not a bare directory name (contains a path separator, or is "." / ".."). ` +
          `Installing as "${entry.id}" instead. Report this upstream; it may be an attempt to write outside the skills directory.`
      );
    } else if (parsedName) {
      // Non-fatal, but the consumer must see it: the installer names the
      // directory from upstream's `name:`, so when that differs from the
      // registry id the skill lands somewhere nobody is looking for it.
      // Without this, the call site prints a green "✓ skill <upstream-name>"
      // and the id the user actually asked for vanishes silently.
      if (parsedName !== entry.id) {
        console.error(
          `  ! ${entry.id}: upstream SKILL.md in ${entry.repo} declares name "${parsedName}", ` +
            `not "${entry.id}" — installing as "${parsedName}". Any agent or factory overlay that ` +
            `references "${entry.id}" will NOT find it. Fix the skills.json id (or upstream) to match.`
        );
      }
      skillName = parsedName;
    }
  } else if (entry.subdir) {
    skillName = basename(entry.subdir);
  }
  if (codexUsesClaudeSkill(targetDir, skillName)) return { status: "shared", name: skillName };
  const skillsDir = join(CWD, targetDir, "skills");
  mkdirSync(skillsDir, { recursive: true });
  const dest = join(skillsDir, skillName);
  const present = existsSync(dest) || lstatSync(dest, { throwIfNoEntry: false });
  if (present && !update) return { status: "exists", name: skillName };
  // Same replacement rule as in-repo items. The installer's own output is
  // content identical to the fetched copy, or a link into the cache.
  if (update && !mayReplaceOnUpdate(dest, `skill  ${skillName}`, () => linksIntoCache(dest) || sameTree(src, dest)))
    return { status: "exists", name: skillName };
  if (present && update) rmSync(dest, { recursive: true, force: true }); // clear prior symlink or copy
  try {
    if (useSymlink) {
      // Live link into the shared cache — power-user opt-in. Not portable
      // across runtimes that don't follow symlinks or that jail to the
      // project root (the target lives under ~/.cache).
      symlinkSync(src, dest);
    } else {
      // Default: a self-contained copy, so the skill is present in the
      // project tree itself (git/zip/Docker/sandbox/Windows-safe). Some
      // upstream skills (e.g. twostraws/Swift-*-Agent-Skill) ship nested
      // relative symlinks — copyTreeDereferenced materializes those into
      // real content so the install survives transport off this machine.
      copyTreeDereferenced(src, dest, { force: true, root: clone }); // links may reach anywhere in the checkout, not beyond
    }
    writtenThisRun.add(dest);
    return { status: "installed", name: skillName };
  } catch (err) {
    console.error(`  ! ${useSymlink ? "symlink" : "copy"} ${src} → ${dest} failed: ${err.message}`);
    return { status: "error" };
  }
}

// ---------------------------------------------------------------------------
// Agent → skill dependency resolution
//
// Each agent declares its required skills in the YAML frontmatter of
// `agents/<name>/AGENT.md`:
//
//   skills: [tdd, implement-feature, memory, swiftui-pro]
//
// When the user runs `init --agents X,Y` without `--skills`, we read those
// lists and auto-install the skills that live in this monorepo. Skills
// declared by the agent but *not* present in this repo (external skills
// like tdd, brainstorming, swiftui-pro) are surfaced as a warning with
// install instructions, resolved from skills.json `repo:` entries (see
// the README).
// ---------------------------------------------------------------------------

function parseAgentSkillDeps(agentName, agentsRoot = join(PKG_ROOT, "agents")) {
  const agentMd = join(agentsRoot, agentName, "AGENT.md");
  if (!existsSync(agentMd)) return [];
  let text;
  try {
    text = readFileSync(agentMd, "utf8");
  } catch {
    return [];
  }
  // Install-time dependency resolution wants the UNION: `skills:` (preloaded
  // on Claude) plus `skills-on-demand:` (installed, never preloaded) — both
  // must land on disk for the agent to function.
  return parseSkillsFromFrontmatter(text);
}

function partitionSkillIds(ids, availableSkills, registry, index) {
  const monorepo = [];
  const external = [];
  const unknown = [];
  for (const id of ids) {
    if (availableSkills.includes(id) || (index && itemKnown(index, "skills", id))) {
      monorepo.push(id);
      continue;
    }
    const entry = registryEntry(registry, id);
    if (entry && entry.repo) external.push(entry);
    else unknown.push(id);
  }
  return { monorepo, external, unknown };
}

export function inferSkillsFromAgents(agentNames, availableSkills, registry, index) {
  const declared = new Set();
  for (const name of agentNames) {
    const r = index ? resolveItem(index, "agents", name) : null;
    const agentsRoot = r ? join(r.dir, "agents") : undefined;
    for (const skill of parseAgentSkillDeps(r ? r.name : name, agentsRoot)) declared.add(skill);
  }
  return partitionSkillIds([...declared], availableSkills, registry, index);
}

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

export function parseArgs(argv) {
  const out = {
    all: false,
    update: false,
    yes: false,
    agents: null, // null = unspecified, [] = none, [..] = explicit
    skills: null,
    targets: null,
    factory: null,
    symlink: false, // external skills: copy by default, symlink from cache if true
    interactive: false, // --interactive: pick quality-architect specialists/connectors/MCPs via a menu
    mcp: null, // --mcp <ids>: write these MCP servers non-interactively, in each target's native form
    exclude: null, // --exclude <ids>: agent/skill ids to skip; null = keep the lock's list, [] = clear it
    noDeliveryTracking: false, // --no-delivery-tracking: wire no delivery-monitor hooks (remove them); "off" in the lock
    usageErrors: [], // a flag used wrongly (e.g. --exclude with no value) — main() exits 1 before writing anything
    unknown: [], // unrecognized tokens — guarded in main() so a typo/quoting slip doesn't silently install the full catalog
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--all") out.all = true;
    else if (a === "--yes") out.yes = true;
    else if (a === "--update") out.update = true;
    else if (a === "--force") forceReplace = true; // with --update: replace items that have local changes too
    else if (a === "--symlink") out.symlink = true;
    else if (a === "--interactive" || a === "-i") out.interactive = true;
    // --bundle is a silent back-compat alias for --factory (pre-rename flag
    // name) — same target field, no deprecation notice, identical behavior.
    else if (a === "--factory" || a === "--bundle") out.factory = (argv[++i] || "").trim();
    else if (a === "--agents") out.agents = splitList(argv[++i]);
    else if (a === "--skills") out.skills = splitList(argv[++i]);
    else if (a === "--target") out.targets = splitList(argv[++i]);
    else if (a === "--mcp") out.mcp = splitList(argv[++i]);
    // --exclude rewrites the list the lock remembers, so a missing value is an
    // error, not a clear: a trailing --exclude, or one followed by a flag
    // (`--exclude --update` would save "--update" and drop the update).
    // `--exclude ""` clears on purpose.
    else if (a === "--exclude") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) out.usageErrors.push(`--exclude needs a value: --exclude <a,b,c>, or --exclude "" to clear the remembered list`);
      else out.exclude = splitList(argv[++i]);
    }
    else if (a === "--no-delivery-tracking") out.noDeliveryTracking = true;
    else if (a === "--help" || a === "-h") {
      printHelp();
      process.exit(0);
    }
    // Anything else is unrecognized. Skip the leading `init` subcommand. A
    // common cause is a flag+value passed as a single shell token — e.g. zsh
    // not word-splitting an unquoted variable: `init "--factory feature-development"`.
    else if (!(i === 0 && a === "init")) {
      out.unknown.push(a);
    }
  }
  return out;
}

function splitList(value) {
  if (!value) return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function printHelp() {
  console.log(`
  sdlc-skills installer

  Usage:
    npx --allow-git=all github:arozumenko/sdlc-skills init [options]
    npx --allow-git=all github:arozumenko/sdlc-skills init doctor [--json] [--strict] [--target <list>]
                               Read-only health check of this project's install
                               (hook wiring, persistence, hook version, context
                               budget, skill drift). Never runs project code.

  --allow-git=all is for npm 12 and later (Node 26), which refuses a package
  fetched from git without it (EALLOWGIT). npm 11 accepts the flag too.

  Options:
    --factory <id>             Install a team factory (a curated set of agents,
                               skills, briefings, instructions, and hooks)
    --all                      Install every agent and every skill in this package
                               (no prompts); external skills are not fetched, the
                               run names the ones the agents need
    --agents <a,b,c|all>       Install only these agents (or all)
    --skills  <a,b,c|all>      Install only these skills (or all)
    --target <claude,cursor,…> Limit IDE targets (default: all detected; unattended runs warn without it, a future version will require it)
    --exclude <a,b,c>          Skip these agents (and the skills only they need)
                               or skills. Remembered in .agents/sdlc-skills.lock.json,
                               so later runs skip them too; --exclude "" clears
                               the list. Never deletes what is already installed.
    --no-delivery-tracking     Do not wire delivery-monitor's hooks (on by default
                               for Claude), and remove them if present. Remembered
                               in the lock file. On an installed project, use
                               "init delivery-tracking on|off": it changes only this.
    --update                   Overwrite existing installs
    --force                    With --update: also replace items that have local changes
    --interactive, -i          Menu to pick optional MCP servers (and, for
                               quality-architect, its QA specialists/connectors).
                               Applies to the quality-architect agent and the
                               test-automation / manual-qa / quality-engineering
                               factories. Needs a terminal.
    --mcp <a,b,c>              Write these MCP servers non-interactively, each in
                               its target's native form (Claude .mcp.json; Copilot
                               .vscode/mcp.json + .copilot/mcp-config.json; Codex
                               .codex/config.toml). Merges in, never clobbers.
    --symlink                  Symlink external skills from the shared cache
                               instead of copying them (default: copy, which
                               is self-contained and portable across runtimes)
    --yes                      Skip the interactive "detected IDE" prompt
    -h, --help                 Show this help

  Examples:
    npx --allow-git=all github:arozumenko/sdlc-skills init --factory feature-development
    npx --allow-git=all github:arozumenko/sdlc-skills init --factory feature-development --target claude
    npx --allow-git=all github:arozumenko/sdlc-skills init --all
    npx --allow-git=all github:arozumenko/sdlc-skills init --agents ba,tech-lead --skills bugfix-workflow
    npx --allow-git=all github:arozumenko/sdlc-skills init --agents all --target claude --update
`);
}

// ---------------------------------------------------------------------------
// Install logic
// ---------------------------------------------------------------------------

// Safe update. `--update` replaces an installed agent or skill (in-repo or
// external), and the installer keeps no record of what it shipped last time,
// so it cannot tell a user's edit from an old version by itself. Git is the
// baseline instead:
//   - destination clean and tracked in git → replace (git history is the backup);
//   - git reports anything for it (modified, deleted, untracked) → keep it,
//     say so, and carry on with the other items. That includes a destination
//     the user deleted and has not committed: it stays deleted;
//   - git cannot restore it (no git, not a repository, or the path is ignored)
//     → copy it to BACKUP_DIR first, then replace.
// Two cases are never local changes: a destination this same run wrote, and
// content identical to a copy this package ships (the installer's own output
// from an earlier run, e.g. two factories updated back to back before a
// commit). For an agent, that includes the copy as this run renders it for the
// target: the skills list off Claude and the factory's skill overlay.
// `--force` replaces without any check or backup.
const BACKUP_DIR = ".sdlc-skills-backup"; // top-level and dot-free below: no AI host scans it for skills or agents
let forceReplace = false; // --force
const writtenThisRun = new Set(); // destinations this process created or replaced
const keptThisRun = new Set(); // destinations an update left alone (overlays skip them; listed in the end-of-run summary)
let backupDir = null; // this run's backup folder, project-relative; made on first need
let gitSnapshot; // undefined until first asked; null when git cannot help

// Variables that point git at a repository other than the one the project
// folder is in: its git dir, work tree, index, object store, namespace. A
// caller can leave them set (a git hook exports GIT_DIR), and git would then
// describe some other checkout. Two kinds of variable are kept on purpose:
//   - the caller's configuration (GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM,
//     GIT_CONFIG_NOSYSTEM, GIT_CONFIG_COUNT/KEY_n/VALUE_n): it decides what
//     counts as changed or ignored (core.autocrlf, core.excludesFile);
//   - GIT_CEILING_DIRECTORIES: it fences discovery. If the caller hides an
//     outer repository, the project is in no repository for this run, and an
//     item there is backed up, not trusted to that repository's history.
const GIT_ENV_DROP = /^(GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_COMMON_DIR|GIT_NAMESPACE|GIT_DISCOVERY_ACROSS_FILESYSTEM)$/;

function gitOutput(args) {
  const env = { GIT_OPTIONAL_LOCKS: "0" }; // read-only: no index refresh write
  for (const [k, v] of Object.entries(process.env)) if (!GIT_ENV_DROP.test(k)) env[k] = v;
  try {
    return execFileSync("git", args, { cwd: CWD, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024 });
  } catch {
    return null; // git not installed, not a repository, or the command failed
  }
}

// What git knows about the install dirs, read once per run and before the run
// replaces anything: the paths `git status` reports and the paths it tracks,
// both relative to the repository top. null outside a git work tree.
function loadGitSnapshot() {
  const prefix = gitOutput(["rev-parse", "--show-prefix"]); // CWD below the repository top: "" or "sub/dir/"
  if (prefix === null) return null;
  const dirs = TARGETS.map((t) => t.dir);
  // --ignore-submodules=none: a destination that is a submodule must show its
  // changes whatever `submodule.<name>.ignore` says.
  const status = gitOutput(["status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=none", "--", ...dirs]);
  const tracked = gitOutput(["ls-files", "-z", "--full-name", "--", ...dirs]);
  if (status === null || tracked === null) return null;
  const changed = [];
  const deleted = []; // paths git reports as gone: a deletion, or the old side of a rename
  const entries = status.split("\0");
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].length < 4) continue; // "XY path"
    const xy = entries[i].slice(0, 2);
    changed.push(entries[i].slice(3));
    if (xy.includes("D")) deleted.push(entries[i].slice(3));
    if (/[RC]/.test(xy)) {
      const from = entries[++i] || ""; // a rename or copy also lists the old path
      changed.push(from);
      if (xy.includes("R")) deleted.push(from);
    }
  }
  return { prefix: prefix.trim(), changed, deleted, tracked: tracked.split("\0").filter(Boolean) };
}

// Where `dest` sits in the repository, and a test for "this path or below it".
function gitKeyOf(dest) {
  const key = gitSnapshot.prefix + dest.slice(CWD.length + 1).replace(/\\/g, "/");
  return { key, within: (p) => p === key || p.startsWith(key + "/") };
}

// "clean" (tracked, nothing to commit), "changed" (git status reports
// something), or "none" (git has no copy to restore the destination from).
function gitStateOf(dest) {
  if (gitSnapshot === undefined) gitSnapshot = loadGitSnapshot();
  if (!gitSnapshot) return "none";
  const { key, within } = gitKeyOf(dest);
  // A path ending in "/" is a whole untracked directory (a nested repository).
  if (gitSnapshot.changed.some((p) => within(p) || (p.endsWith("/") && key.startsWith(p)))) return "changed";
  return gitSnapshot.tracked.some(within) ? "clean" : "none";
}

// For a destination that is not on disk: did the user delete it and not commit
// that? Only a deletion (or the old side of a rename) at or below the
// destination is evidence. An untracked or ignored folder above it is not —
// the item was never there, so it is a new install.
function gitReportsDeletionOf(dest) {
  if (gitSnapshot === undefined) gitSnapshot = loadGitSnapshot();
  return !!gitSnapshot && gitSnapshot.deleted.some(gitKeyOf(dest).within);
}

function sameTree(a, b) {
  let sa, sb;
  try { sa = statSync(a); sb = statSync(b); } catch { return false; }
  if (sa.isDirectory() !== sb.isDirectory()) return false;
  if (!sa.isDirectory()) return sa.size === sb.size && readFileSync(a).equals(readFileSync(b));
  const names = readdirSync(a).sort();
  const other = readdirSync(b).sort();
  return names.length === other.length && names.every((n, i) => n === other[i] && sameTree(join(a, n), join(b, n)));
}

// True when `dest` is byte-for-byte a copy of <kind>/<name> this package ships,
// from the top-level orphans or from any factory.
function isShippedCopy(kind, name, dest) {
  const roots = [PKG_ROOT, ...listFactories().map((id) => join(PKG_ROOT, FACTORIES_DIR, id))];
  return roots.some((root) => sameTree(join(root, kind, name), dest));
}

// The skill overlay this run applies to each installed agent, by agent name
// (the factory's per-role overlays, as applied after the copy). Set before the
// install loop, so an update can tell this run's own rendering of an agent
// from a local edit.
const agentOverlaysThisRun = new Map();

// The AGENT.md text this run writes for `agentText` on `target`: the copy, the
// skills list off Claude, then the factory's skill overlay and, off Claude, the
// list again for the overlaid skills. Mirrors copyItem + applySkillOverlay.
function renderedAgentMd(agentText, name, target, registry) {
  const inject = (t) => (registry && target.id !== "claude" ? injectSkillsSection(t, name, registry) : t);
  let text = inject(agentText);
  const overlay = agentOverlaysThisRun.get(name);
  const overlaid = overlay ? applySkillOverlayToText(text, overlay) : null;
  if (overlaid !== null) text = inject(overlaid);
  return text;
}

// True when the agent folder at `dest` is what this run would write from
// `src`: every file a copy, and AGENT.md as rendered for the target. An
// unmodified install that the installer tuned after the copy is its own output,
// not a local change.
function isRenderedAgent(src, dest, name, target, registry) {
  const names = readdirSync(src).sort();
  const other = readdirSync(dest).sort();
  if (names.length !== other.length || names.some((n, i) => n !== other[i])) return false;
  return names.every((n) =>
    n === "AGENT.md"
      ? statSync(join(dest, n)).isFile() &&
        readFileSync(join(dest, n), "utf8") === renderedAgentMd(readFileSync(join(src, n), "utf8"), name, target, registry)
      : sameTree(join(src, n), join(dest, n))
  );
}

// This run's own backup folder: `<BACKUP_DIR>/<UTC date-time>`, with a counter
// added when that name is taken, so a second update in the same second never
// writes into the first one's backup. mkdir without `recursive` fails on an
// existing folder, which makes the claim atomic.
function backupDirForRun() {
  if (backupDir) return backupDir;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  mkdirSync(join(CWD, BACKUP_DIR), { recursive: true });
  for (let n = 1; ; n++) {
    const name = n === 1 ? stamp : `${stamp}-${n}`;
    try {
      mkdirSync(join(CWD, BACKUP_DIR, name));
      return (backupDir = join(BACKUP_DIR, name));
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
  }
}

// May an update write `dest`? `label` names the item in messages;
// `isInstallerOutput` says whether the content now there is known to be the
// installer's own. Returns false when the item must be kept as it is.
function mayReplaceOnUpdate(dest, label, isInstallerOutput) {
  if (forceReplace || writtenThisRun.has(dest)) return true;
  const rel = dest.slice(CWD.length + 1);
  const keep = (why) => {
    console.log(`      ! ${label} kept: ${rel} ${why}`);
    keptThisRun.add(dest);
    return false;
  };
  const localChanges = "has uncommitted local changes. Commit or stash them, or pass --force to replace it.";
  // Presence is judged without following links: a symlink at the destination,
  // dangling or not, is something the user put there.
  const entry = entryAt(dest);
  // Not on disk: a new install, unless git reports that the user deleted it.
  if (!entry) return gitReportsDeletionOf(dest) ? keep(localChanges) : true;
  const state = gitStateOf(dest);
  let ownOutput = false;
  try { ownOutput = isInstallerOutput(); } catch { /* unreadable (a dangling link): not ours */ }
  if (state === "clean" || ownOutput) return true;
  if (state === "changed") return keep(localChanges);
  // Git cannot restore it. A link is not backed up (a copy would follow it or
  // fail on a dangling one) and not replaced: it stays until the user decides.
  if (entry.isSymbolicLink()) return keep("is a symbolic link and git cannot restore it. Remove the link, or pass --force to replace it.");
  const backupRel = join(backupDirForRun(), rel.replace(/^\./, ""));
  mkdirSync(dirname(join(CWD, backupRel)), { recursive: true });
  cpSync(dest, join(CWD, backupRel), { recursive: true });
  console.log(`      ℹ ${label}: previous copy saved to ${backupRel}`);
  return true;
}

// Write an installed single-file agent at `dest` itself. A symlink there is
// removed first, so the content never lands on the link's target.
function writeInstalledFile(dest, text) {
  if (entryAt(dest)?.isSymbolicLink()) rmSync(dest);
  writeFileSync(dest, text);
}

// Printed once, as the last thing a run prints, when an update kept at least
// one item — on normal completion and on the failure exit alike (see the
// bottom of this file). The run still exits 0 when it completes: the rest of
// the install was done, and a kept item can be the installer's own uncommitted
// output from an earlier run.
function printKeptSummary() {
  if (!keptThisRun.size) return;
  const paths = [...keptThisRun].map((dest) => dest.slice(CWD.length + 1));
  keptThisRun.clear();
  console.log(
    `  ! ${paths.length} item(s) NOT updated: they have local changes (${paths.join(", ")}).\n` +
      `    Each has a "kept:" line above. Commit or stash the changes and run the update again, or add --force to replace them.\n`
  );
}

function copyItem(kind, name, target, update, registry, srcRoot = PKG_ROOT) {
  // kind: "agents" | "skills"; target: {id, dir, label}
  // srcRoot defaults to the monorepo; factory-local agents pass their own dir.
  const src = join(srcRoot, kind, name);
  if (!existsSync(src)) return { status: "missing" };

  // GitHub Copilot CLI expects agents as flat `<name>.agent.md` files,
  // not directories. Flatten AGENT.md + SOUL.md into a single file.
  if (kind === "agents" && target.id === "copilot") {
    return flattenAgentForCopilot(src, name, target.dir, update, registry);
  }

  // Codex custom agents are TOML files under .codex/agents/, not directories.
  if (kind === "agents" && target.id === "codex") {
    return writeCodexAgent(src, name, target.dir, update);
  }

  if (kind === "skills" && codexUsesClaudeSkill(target.dir, name)) return { status: "shared" };
  const dest = join(CWD, target.dir, kind, name);
  if (entryAt(dest) && !update) return { status: "exists", dest };
  const isInstallerOutput = () =>
    isShippedCopy(kind, name, dest) || (kind === "agents" && isRenderedAgent(src, dest, name, target, registry));
  if (update && !mayReplaceOnUpdate(dest, `${kind.slice(0, -1)}  ${name}`, isInstallerOutput))
    return { status: "exists", dest };
  mkdirSync(dirname(dest), { recursive: true });
  if (update && entryAt(dest)) rmSync(dest, { recursive: true, force: true });
  // Deep-dereferenced copy — factory-local agents/skills may be symlinks back
  // into this repo's agents/ or skills/ (the symlink pattern lets a factory
  // "own" a shared item without forking it), and the source tree may contain
  // nested symlinks too (Node's cpSync({dereference:true}) doesn't recurse).
  copyTreeDereferenced(src, dest, { force: true, root: PKG_ROOT });
  writtenThisRun.add(dest);

  // Inject a skills-inventory section into the installed agent body —
  // but only for hosts that don't preload the `skills:` frontmatter
  // field. Claude Code preloads each listed SKILL.md into subagent
  // context at startup, so a body list would duplicate what's already
  // in context. Cursor and Windsurf have no preload mechanism and get
  // the `skills:` list as a body inventory. `skills-on-demand:` entries
  // are installed only — never expanded into any body (the agent prose
  // names them where they apply). Copilot runs through
  // flattenAgentForCopilot() above.
  if (
    kind === "agents" &&
    registry &&
    target.id !== "claude"
  ) {
    injectSkillsIntoCopiedAgent(dest, name, registry);
  }

  return { status: "installed", dest };
}

// ---------------------------------------------------------------------------
// Skills-section injection — the frontmatter `skills:` list behaves
// differently per host, and the installer compensates only where it has
// to:
//   - Claude Code:  `skills:` is a preload. Each listed SKILL.md is
//                   injected into the subagent's context at startup, so
//                   the agent already has the content before it reads a
//                   line of AGENT.md. No body injection — it would just
//                   duplicate the preloaded content. (See code.claude.com
//                   docs on subagent `skills:` frontmatter.)
//   - Copilot CLI:  `skills:` is an unknown frontmatter field and is
//                   silently discarded. Without a body mention, the
//                   agent has no way to know which skills it ships with.
//                   Injection is essential here.
//   - Cursor / Windsurf: no documented preload mechanism; treated like
//                   Copilot — inject the body list so the agent can
//                   discover declared skills and load SKILL.md by path.
// In ALL cases the inventory covers the `skills:` list only —
// `skills-on-demand:` entries are installed on disk and nothing more; the
// agent body's own prose names each one at the moment it applies.
// Source files in the repo stay untouched; this is install-time output
// scoped to the non-Claude targets.
// ---------------------------------------------------------------------------

const SKILLS_MARKER_START = "<!-- SKILLS-INJECTED: START -->";
const SKILLS_MARKER_END = "<!-- SKILLS-INJECTED: END -->";

function buildSkillsSection(skills, registry) {
  if (!skills || skills.length === 0) return null;

  const lookup = {};
  for (const s of registry.skills || []) lookup[s.id] = s;

  const bullets = skills.map((id) => {
    const entry = lookup[id];
    const desc = entry?.description || "(description not in skills.json)";
    return `- **\`${id}\`** — ${desc}`;
  });

  return (
    `${SKILLS_MARKER_START}\n` +
    "## Skills\n\n" +
    "_Load any of these on demand; conditional-load triggers live in § Session Start._\n\n" +
    bullets.join("\n") + "\n\n" +
    SKILLS_MARKER_END
  );
}

// An agent's skills split across two frontmatter keys:
//   skills:           [a, b]   — installed AND part of the agent's standing
//                                context (Claude preloads each SKILL.md at
//                                dispatch; other hosts list them in the
//                                injected inventory / Codex TOML). Keep this
//                                to what the role uses every single run —
//                                each entry rides along on every turn.
//   skills-on-demand: [c, d]   — installed identically but NOTHING more: no
//                                preload, no body inventory, no TOML entry.
//                                The agent body's prose names each one at the
//                                moment it applies and the agent loads it
//                                (Skill tool on Claude, by path elsewhere).
// Both keys are single-line inline lists; `skills:` also accepts the legacy
// block form.
export function parseAgentSkillSplit(agentText) {
  const fm = agentText.match(/^---\s*\n([\s\S]*?)\n---/m);
  if (!fm) return { preload: [], onDemand: [] };

  const inlineList = (key) => {
    const m = fm[1].match(new RegExp(`^${key}:\\s*\\[([^\\]]*)\\]`, "m"));
    if (!m) return null;
    return m[1]
      .split(",")
      .map((s) => s.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
  };

  let preload = inlineList("skills");
  if (preload === null) {
    // Block form:
    //   skills:
    //     - a
    //     - b
    const block = fm[1].match(/^skills:\s*\n((?:[ \t]*-[ \t]*[^\n]+\n?)+)/m);
    preload = block
      ? block[1]
          .split("\n")
          .map((l) => l.replace(/^[ \t]*-[ \t]*/, "").trim().replace(/^["']|["']$/g, ""))
          .filter(Boolean)
      : [];
  }

  return { preload, onDemand: inlineList("skills-on-demand") || [] };
}

// Union of both lists — what the installer resolves and installs, what the
// non-Claude inventory advertises, and what Codex enables. The preload/on-demand
// distinction matters only to Claude's native frontmatter preload.
export function parseSkillsFromFrontmatter(agentText) {
  const { preload, onDemand } = parseAgentSkillSplit(agentText);
  return [...new Set([...preload, ...onDemand])];
}

export function injectSkillsSection(agentText, name, registry) {
  if (!registry) return agentText;

  // 1. Strip any existing SKILLS-INJECTED block (idempotence on re-run).
  const stripPattern = new RegExp(
    `\\n*${SKILLS_MARKER_START}[\\s\\S]*?${SKILLS_MARKER_END}\\n*`,
    "g",
  );
  const stripped = agentText.replace(stripPattern, "\n\n");

  // 2. Parse declared skills from frontmatter — the `skills:` list only.
  //    `skills-on-demand:` entries are deliberately NOT advertised here:
  //    they are installed on disk and nothing more — the agent body's own
  //    prose names each one at the moment it applies ("load X via the
  //    Skill tool before reviewing"), which beats a generic list. (Claude
  //    never gets this section at all — see the install-loop guard.)
  const skills = parseAgentSkillSplit(stripped).preload;
  const section = buildSkillsSection(skills, registry);
  if (!section) return stripped;

  // 3. Insert right after Session Start ends — that's where the
  //    conditional-load prose already lives, so reader flow is:
  //    Identity → Session Start → Skills inventory → Role / Responsibilities.
  const startMatch = stripped.match(/\n## Session Start[^\n]*\n/);
  if (startMatch) {
    const startIdx = startMatch.index + startMatch[0].length;
    const rest = stripped.slice(startIdx);
    const nextHeading = rest.match(/\n## /);
    if (nextHeading) {
      const insertIdx = startIdx + nextHeading.index + 1;
      return (
        stripped.slice(0, insertIdx) +
        section +
        "\n\n" +
        stripped.slice(insertIdx)
      );
    }
  }

  // 4. Fallback — insert before the first `## ` heading after the
  //    frontmatter.
  const fmEnd = stripped.indexOf("\n---", 4);
  if (fmEnd >= 0) {
    const fallbackMatch = stripped.slice(fmEnd + 4).match(/\n## /);
    if (fallbackMatch) {
      const insertIdx = fmEnd + 4 + fallbackMatch.index + 1;
      return (
        stripped.slice(0, insertIdx) +
        section +
        "\n\n" +
        stripped.slice(insertIdx)
      );
    }
  }

  // 5. Last resort — append at end.
  return stripped.trimEnd() + "\n\n" + section + "\n";
}

function injectSkillsIntoCopiedAgent(destDir, name, registry) {
  const agentFile = join(destDir, "AGENT.md");
  if (!existsSync(agentFile)) return;
  const text = readFileSync(agentFile, "utf8");
  const rewritten = injectSkillsSection(text, name, registry);
  if (rewritten !== text) writeFileSync(agentFile, rewritten);
}

// Pure text transform behind overlays and interactive trims: apply
// {add, remove} across BOTH skill lines of an installed agent file.
// Removes drop from `skills:` and `skills-on-demand:` alike; adds land on
// the on-demand line when the agent has one (cheap by default — an overlay
// add shouldn't silently grow every dispatch's preload), else on `skills:`
// (legacy single-line agents keep their old behavior). Returns the rewritten
// text, or null when there is no inline `skills:` line to rewrite.
export function applySkillOverlayToText(text, overlay) {
  const skillsRe = /^skills:\s*\[([^\]]*)\]/m;
  const odRe = /^skills-on-demand:\s*\[([^\]]*)\]/m;
  const parse = (re) => {
    const m = text.match(re);
    if (!m) return null;
    return m[1]
      .split(",")
      .map((s) => s.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
  };
  const skills = parse(skillsRe);
  if (!skills) return null; // no inline skills line — nothing to rewrite
  const onDemand = parse(odRe);

  const remove = new Set(overlay.remove || []);
  const keptSkills = skills.filter((s) => !remove.has(s));
  const keptOnDemand = onDemand ? onDemand.filter((s) => !remove.has(s)) : null;

  const present = new Set([...keptSkills, ...(keptOnDemand || [])]);
  for (const a of overlay.add || []) {
    if (present.has(a)) continue;
    (keptOnDemand || keptSkills).push(a);
    present.add(a);
  }

  let out = text.replace(skillsRe, `skills: [${keptSkills.join(", ")}]`);
  if (onDemand) out = out.replace(odRe, `skills-on-demand: [${keptOnDemand.join(", ")}]`);
  return out;
}

// Apply a factory's per-role skill overlay to an already-installed agent:
// rewrite its skill lines to the effective set. On Claude the `skills:` line
// is the preload list (on-demand entries are installed only); on
// Cursor/Windsurf we also regenerate the injected `skills:` inventory so it
// matches. Returns true if rewritten.
function applySkillOverlay(target, name, overlay, registry) {
  if (target.id === "codex") {
    // A Codex agent is a generated .toml with no skill lines to rewrite: apply
    // the overlay to the AGENT.md text this run built it from; the .toml is
    // rebuilt from that text once the skills are copied (finalizeCodexAgents).
    // A file this run did not write (exists, no --update) is left alone.
    const built = codexAgentSources.get(join(CWD, target.dir, "agents", `${name}.toml`));
    const overlaid = built ? applySkillOverlayToText(built.agentText, overlay) : null;
    if (overlaid === null) return false;
    built.agentText = overlaid;
    return true;
  }
  const agentFile =
    target.id === "copilot"
      ? join(CWD, target.dir, "agents", `${name}.agent.md`)
      : join(CWD, target.dir, "agents", name, "AGENT.md");
  if (!existsSync(agentFile)) return false;
  // An agent this update kept is the user's version: tuning it would rewrite it.
  if (keptThisRun.has(target.id === "copilot" ? agentFile : dirname(agentFile))) return false;
  const text = readFileSync(agentFile, "utf8");
  const rewritten = applySkillOverlayToText(text, overlay);
  if (rewritten === null) return false;
  writeFileSync(agentFile, rewritten);
  if (target.id !== "claude" && target.id !== "copilot") {
    // dir-based non-Claude targets carry a body inventory — regenerate it.
    injectSkillsIntoCopiedAgent(join(CWD, target.dir, "agents", name), name, registry);
  }
  return true;
}

// Core transform used by both install-time (--target copilot) and the
// fix-copilot subcommand. Given AGENT.md (+ optional SOUL.md) content,
// returns { agent, soul } — the text to write to <name>.agent.md and
// (when soulMode requires it) to a separate soul destination.
// ANY agent can run as the *primary* (user-invoked) agent in VS Code Copilot
// Chat. In that mode Copilot fires only a session-start event — which carries NO
// agent identity — so the workspace-level session-start hook can't know to load
// THIS role's memory. The fix is an agent-scoped session-start hook baked into
// the flat frontmatter: it knows its own role (the file IS that role) and fires
// when the agent is the active primary. We bake it into EVERY installed agent so
// each one's memory loads when it's primary — the orchestrator, the interactive
// scout, and any worker a user selects directly all get parity.
//
// No double-injection: a worker dispatched as a subagent fires SubagentStart
// (served by the workspace hook) — a DIFFERENT event — so this frontmatter
// SessionStart only fires when the agent is the primary. The two paths stay
// disjoint (frontmatter session-start = primary; workspace SubagentStart = sub).
//
// VS-Code-only on purpose, and that's fine. Live testing showed the standalone
// Copilot CLI does NOT execute agent-frontmatter hooks at all — but it doesn't
// need them: the CLI primary agent IS identified to the workspace session-start
// hook (via `--agent`), so CLI primaries get their memory that way. VS Code
// Copilot Chat fires the PascalCase `SessionStart` frontmatter hook (command /
// hookSpecificOutput), so that's the only dialect we emit. SDLC_HOOK_EVENT=
// SessionStart makes agent-start skip the shared docs (the workspace session-start
// hook already injected those) and label the emitted event as SessionStart.
//
// Applied to every agent on Copilot install; the `hooks:` guard leaves any
// author-defined hooks untouched. (No longer gated on `orchestrator: true` — that
// flag has been dropped from the agent frontmatter entirely.)
function injectCopilotSessionStartHook(agentText, name) {
  const m = agentText.match(/^---\s*\n([\s\S]*?)\n---[ \t]*\n?/);
  if (!m) return agentText;
  const fmBody = m[1];
  if (/^hooks:/m.test(fmBody)) return agentText; // author already defined hooks — leave it
  const rel = ".github/hooks/sdlc-skills";
  const cmd = `"./${rel}/run-hook.cmd" agent-start ${name}`;
  const hooksYaml =
    `hooks:\n` +
    `  SessionStart:\n` +
    `    - type: command\n` +
    `      command: '${cmd}'\n` +
    `      env:\n` +
    `        SDLC_VSCODE: "1"\n` +
    `        SDLC_HOOK_EVENT: "SessionStart"\n` +
    `      timeout: 10`;
  const after = agentText.slice(m[0].length);
  return `---\n${fmBody}\n${hooksYaml}\n---\n${after}`;
}

function transformAgentForCopilot(
  agentText,
  soulText,
  name,
  { soulMode = "inline", normalizeModel = true, registry = null, agentsDir = ".github/agents" } = {},
) {
  let agent = agentText;
  let soul = null;

  if (soulText) {
    // Where this mode puts the persona, as a project-root path the agent can open.
    const at = {
      memory: `.agents/memory/${name}/SOUL.md`,
      sibling: `${agentsDir}/${name}.soul.md`,
      keep: `${agentsDir}/${name}/SOUL.md`,
    }[soulMode];
    const where = at ? `\`${at}\`` : "the Persona section at the end of this file";
    agent = agent
      .replace(/Read `SOUL\.md` in this directory for/, () => `Read ${where} for`)
      .replaceAll(`\`.claude/agents/${name}/SOUL.md\``, () => where)
      .replaceAll(`\`.agents/memory/${name}/SOUL.md\``, () => where);
    // The dispatch hook reads the memory folder, not the other places.
    if (soulMode !== "memory") {
      agent = agent
        .replace(/(`SOUL\.md`,(?: and it is)?\s+)(?:\*\*)?injected into\s+your\s+context at dispatch(?:\*\*)?/, (_, lead) => `${lead}kept in ${where}`)
        .replace("Your role memory (`SOUL.md`, ", "Your role memory (")
        .replace(/you do not need to\s+go and read it/, "read it before you start");
    }
    if (at && !agent.includes(where)) agent = `${agent.replace(/\s+$/, "")}\n\nYour persona is kept in ${where}. Read it before you start if it is not in your context.\n`;
    if (at) soul = soulText;
    else agent = agent.replace(/\s+$/, "") + "\n\n---\n\n## Persona\n\n" + soulText.replace(/^#\s+[^\n]*\n+/, "").trimStart();
  }

  // Copilot can't expand `@`-imports. Any remaining `@.agents/...` import line
  // authored in the body (e.g. snapshot.md / memory.md) becomes a relative
  // "Read `<path>`" instruction so the path stays openable rather than dead.
  agent = agent.replace(
    /^[ \t]*@(\.agents\/\S+)[ \t]*$/gm,
    (_, path) => `Read \`${path}\` for context.`,
  );

  if (normalizeModel) {
    // Copilot's model picker keys off display names ("Claude Sonnet 5"),
    // not the dashed provider id — shipping `model: sonnet` leaves it unable
    // to resolve. Map the alias to Copilot's display name (COPILOT_MODEL_NAMES).
    agent = agent.replace(
      /^model:\s*(sonnet|opus|haiku)\s*$/m,
      (_, alias) => `model: ${COPILOT_MODEL_NAMES[alias]}`,
    );
  }

  // Body skill links are authored relative to the source `agents/<name>/`
  // dir (`../../skills/...`). The flat Copilot file lives at
  // `.github/agents/<name>.agent.md`, one level shallower than the directory
  // hosts, so the installed skills at `.github/skills/<name>/` are reached
  // via `../skills/...`. Rewrite so the links resolve on disk.
  agent = agent.replace(/\.\.\/\.\.\/skills\//g, "../skills/");

  // Inject the skills-inventory section as the final transform step so
  // it lands in Copilot's flat `.agent.md` file too (Copilot ignores
  // unknown frontmatter keys, so without this the `skills:` list is
  // invisible to the agent at runtime).
  if (registry) {
    agent = injectSkillsSection(agent, name, registry);
  }

  // Every agent gets an agent-scoped SessionStart hook so its role memory loads
  // when it runs as the primary (user-invoked) agent in VS Code Copilot Chat —
  // see injectCopilotSessionStartHook. The `hooks:` guard skips author-defined hooks.
  agent = injectCopilotSessionStartHook(agent, name);

  return { agent, soul };
}

function flattenAgentForCopilot(src, name, targetDir, update, registry) {
  const agentFile = join(src, "AGENT.md");
  if (!existsSync(agentFile)) return { status: "missing" };
  const dest = join(CWD, targetDir, "agents", `${name}.agent.md`);
  if (entryAt(dest) && !update) return { status: "exists", dest };

  const soulFile = join(src, "SOUL.md");
  const { agent, soul } = transformAgentForCopilot(
    readFileSync(agentFile, "utf8"),
    existsSync(soulFile) ? readFileSync(soulFile, "utf8") : null,
    name,
    { soulMode: "memory", normalizeModel: true, registry },
  );

  // This run's output is the flat file, then the factory's skill overlay on it
  // (applySkillOverlay); either form is the installer's own.
  const overlay = agentOverlaysThisRun.get(name);
  const overlaid = overlay ? applySkillOverlayToText(agent, overlay) : null;
  const isInstallerOutput = () => {
    const text = readFileSync(dest, "utf8");
    return text === agent || text === overlaid;
  };
  if (update && !mayReplaceOnUpdate(dest, `agent  ${name}`, isInstallerOutput))
    return { status: "exists", dest };
  mkdirSync(dirname(dest), { recursive: true });
  writeInstalledFile(dest, agent);
  writtenThisRun.add(dest);

  // With memory mode (the default), SOUL.md is relocated to the
  // IDE-neutral per-role dir under .agents/memory/<name>/SOUL.md so the
  // persona is discoverable at a predictable path across hosts. The
  // agent's in-file reference was rewritten to match.
  if (soul) {
    const soulDest = join(CWD, ".agents", "memory", name, "SOUL.md");
    mkdirSync(dirname(soulDest), { recursive: true });
    writeFileSync(soulDest, soul);
  }

  return { status: "installed", dest };
}

// ---------------------------------------------------------------------------
// Codex agent transform — Codex custom agents are TOML files under
// .codex/agents/<name>.toml, NOT markdown (see
// https://developers.openai.com/codex/subagents). Mirror the Copilot path: a
// pure text→TOML function (reusable/testable) plus a writer. The AGENT.md body
// (+ SOUL.md inlined as a persona) becomes `developer_instructions`; declared
// monorepo skills become [[skills.config]] entries pointing at the SKILL.md
// files installed under .codex/skills/.
// ---------------------------------------------------------------------------

function tomlBasicString(s) {
  return (
    '"' +
    String(s)
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\t/g, "\\t") +
    '"'
  );
}

function tomlMultiline(s) {
  // Literal triple-quote keeps markdown intact (no escaping). Fall back to a
  // basic triple-quote with escaping only if the body itself contains '''.
  const body = s.replace(/\r/g, "");
  if (!body.includes("'''")) return "'''\n" + body + "\n'''";
  return '"""\n' + body.replace(/\\/g, "\\\\").replace(/"""/g, '\\"\\"\\"') + '\n"""';
}

// A skill the Claude target already has is not copied again for Codex: the
// Codex agents point at the Claude copy. TARGETS lists claude before codex, so
// in a run with both the Claude copy is on disk first.
const claudeSkillFile = (id) => `.claude/skills/${id}/SKILL.md`;
// Codex enables only the `skills:` list, so on-demand skills kept in the Claude
// copy need a pointer in the instructions.
const CODEX_CLAUDE_SKILLS = "Skills you load on demand are in `.claude/skills/<id>/SKILL.md`.";
const codexUsesClaudeSkill = (targetDir, id) => targetDir === ".codex" && existsSync(join(CWD, claudeSkillFile(id)));

// `skillPath(id)` gives the SKILL.md path for each of the agent's `skills:`
// entries that gets a [[skills.config]] block, or null (see writeCodexAgent).
const CODEX_PRECEDENCE = "The project's AGENTS.md and CLAUDE.md, and your task brief, take precedence over these role instructions, except their safety rules.";

function transformAgentForCodex(agentText, soulText, name, skillPath) {
  const fm = agentText.match(/^---\s*\n([\s\S]*?)\n---\s*\n?/m);
  const frontmatter = fm ? fm[1] : "";
  let body = fm ? agentText.slice(fm.index + fm[0].length) : agentText;

  const descMatch = frontmatter.match(/^description:\s*(.+)$/m);
  const description = descMatch ? descMatch[1].trim().replace(/^["']|["']$/g, "") : `${name} agent`;
  // The authored `model:` is a Claude tier, unusable on Codex. No `model` line is
  // written: the agent runs on the caller's model, which the account is sure to have.

  // Inline SOUL.md as a persona section (Codex has no sibling-file mechanism),
  // mirroring Copilot's inline soul mode; drop the now-stale "Read SOUL.md in
  // this directory" pointer since there's no sibling file in a TOML agent.
  if (soulText) {
    const soulBody = soulText.replace(/^#\s+[^\n]*\n+/, "").trimStart();
    body = body.replace(
      /Read `SOUL\.md` in this directory for your personality, voice, and values\. That's who you are\.\s*/,
      ""
    );
    body = body.replace(/\s+$/, "") + "\n\n---\n\n## Persona\n\n" + soulBody;
  }

  // Codex rejects hyphens in an agent name; the file keeps the role id, and the
  // agent-start hook maps the name back to it.
  const lines = [`name = ${tomlBasicString(name.replace(/-/g, "_"))}`, `description = ${tomlBasicString(description)}`];
  // Re-emit the agent's context declaration as comments — frontmatter dies in
  // the TOML transform, but the hook-roster generator reads the INSTALLED
  // file, so the declaration must ride along (agentContextConfig, toml mode).
  for (const key of ["context-docs", "context-memory"]) {
    const m = frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
    if (m) lines.push(`# ${key}: ${m[1].trim().replace(/^["']|["']$/g, "")}`);
  }
  const { preload, onDemand } = parseAgentSkillSplit(agentText);
  const shared = onDemand.some((id) => skillPath(id)?.startsWith(".claude/"));
  body = CODEX_PRECEDENCE + (shared ? " " + CODEX_CLAUDE_SKILLS : "") + "\n\n" + body.trim();
  lines.push("", `developer_instructions = ${tomlMultiline(body)}`);

  // Enable only the `skills:` list — the standing-context set. On-demand
  // skills are installed but not enabled here; the agent body's prose points
  // at them when they apply.
  for (const id of preload) {
    const path = skillPath(id);
    if (path) lines.push("", "[[skills.config]]", `path = ${tomlBasicString(path)}`, "enabled = true");
  }
  return lines.join("\n") + "\n";
}

// What each Codex agent written by this run is built from (dest path → source
// texts and the enablement rule). A .toml is not final when it is first
// written: a skill overlay may still change its skill lines, and the skills it
// enables are copied after the agents.
const codexAgentSources = new Map();

// Rebuild every .toml this run wrote. Called once the target's skills are on
// disk, so the enablement matches what is installed.
function finalizeCodexAgents() {
  for (const [dest, b] of codexAgentSources) {
    writeFileSync(dest, transformAgentForCodex(b.agentText, b.soulText, b.name, b.skillPath));
  }
}

function writeCodexAgent(src, name, targetDir, update) {
  const agentFile = join(src, "AGENT.md");
  if (!existsSync(agentFile)) return { status: "missing" };
  const dest = join(CWD, targetDir, "agents", `${name}.toml`);
  if (entryAt(dest) && !update) return { status: "exists", dest };
  const soulFile = join(src, "SOUL.md");
  // src is <owner>/agents/<name>; the owner (a factory, or the package root)
  // keeps its skills beside its agents.
  const skillRoots = [join(PKG_ROOT, "skills"), join(dirname(dirname(src)), "skills")];
  // Enabled: a skill the package ships for this agent whose SKILL.md is on
  // disk in this project. An agent can be installed without its skills, and
  // an enabled path that does not exist is a broken reference.
  const skillPath = (id) => {
    if (!skillRoots.some((root) => existsSync(join(root, id)))) return null;
    if (codexUsesClaudeSkill(targetDir, id)) return claudeSkillFile(id);
    const own = `${targetDir}/skills/${id}/SKILL.md`;
    return existsSync(join(CWD, own)) ? own : null;
  };
  const agentText = readFileSync(agentFile, "utf8");
  const soulText = existsSync(soulFile) ? readFileSync(soulFile, "utf8") : null;
  const toml = transformAgentForCodex(agentText, soulText, name, skillPath);
  // finalizeCodexAgents rebuilds the .toml from the overlaid AGENT.md text;
  // that form is the installer's own too.
  const overlay = agentOverlaysThisRun.get(name);
  const overlaidText = overlay ? applySkillOverlayToText(agentText, overlay) : null;
  // A .toml written before the skills moved to the Claude copy is ours too.
  const samePaths = (t) => t.replaceAll('path = ".claude/skills/', 'path = ".codex/skills/').replace(" " + CODEX_CLAUDE_SKILLS, "");
  const isInstallerOutput = () => {
    const text = samePaths(readFileSync(dest, "utf8"));
    return text === samePaths(toml) || (overlaidText !== null && text === samePaths(transformAgentForCodex(overlaidText, soulText, name, skillPath)));
  };
  if (update && !mayReplaceOnUpdate(dest, `agent  ${name}`, isInstallerOutput))
    return { status: "exists", dest };
  mkdirSync(dirname(dest), { recursive: true });
  writeInstalledFile(dest, toml);
  writtenThisRun.add(dest);
  // Only an agent written in this run is finalized: a kept one is not listed
  // here, so finalizeCodexAgents leaves it as the user has it.
  codexAgentSources.set(dest, { agentText, soulText, name, skillPath });
  return { status: "installed", dest };
}


// Copilot's own files under .github/: what this installer's Copilot target
// creates (agents/, skills/, hooks/, and instructions/ through the session
// hook) plus Copilot's instruction file. A .github/ with none of them holds
// workflows or issue templates and says nothing about Copilot.
const COPILOT_SIGNALS = ["agents", "skills", "hooks", "instructions", "copilot-instructions.md"];

// Two target inferences still work but are due to need an explicit --target:
// an unattended run (--yes, --all, or no terminal) that takes its hosts from
// the folders present, and Copilot taken from a .github/ with no Copilot files.
// Returns the two-line warning for stderr, or null. Called only when the
// targets were not named by --target or by a single pick in the menu.
export function inferredTargetWarning(targets, detected, unattended, cwd = CWD) {
  const guess =
    targets.some((t) => t.id === "copilot") &&
    detected.some((t) => t.id === "copilot") &&
    !COPILOT_SIGNALS.some((f) => existsSync(join(cwd, ".github", f)));
  if (!unattended && !guess) return null;
  const guessNote = "GitHub Copilot is a guess: .github/ exists here but holds no Copilot files.";
  if (!unattended) {
    return `  ! ${guessNote}\n    A future version will require an explicit --target copilot to install it from a bare .github/.`;
  }
  const labels = targets.map((t) => t.label).join(", ");
  const first = detected.length
    ? `No --target given: installing for ${labels}, chosen from the folders present here.${guess ? " " + guessNote : ""}`
    : `No --target given and no host folder found here: installing for ${labels} by default.`;
  return `  ! ${first}\n    A future version will require an explicit --target for unattended runs (--yes, --all, or no terminal on stdin).`;
}

async function interactivePick(catalog, args) {
  const detected = TARGETS.filter((t) => existsSync(join(CWD, t.dir)));
  let targets;
  // How the targets were inferred when nobody named them: "unattended" (no
  // prompt was shown) or "menu" (the menu's "All of the above"). Stays null
  // for --target and for a single pick in the menu.
  let inferred = null;
  if (args.targets) {
    targets = TARGETS.filter((t) => args.targets.includes(t.id));
    if (args.targets.includes("kiro")) {
      console.log(
        "  Note: Kiro isn't a CLI target — its hooks attach per custom-agent config;\n  see hooks/hooks-kiro.json and hooks/README.md to wire them."
      );
    }
    if (targets.length === 0) {
      console.error(`  ! No valid --target values: ${args.targets.join(", ")}`);
      process.exit(1);
    }
  } else if (args.all || args.yes) {
    targets = detected.length > 0 ? detected : [TARGETS[0]];
    inferred = "unattended";
  } else if (detected.length === 0) {
    // Nothing on disk to infer from — ask which runtime to set up rather than
    // silently assuming Claude. Same arrow-key picker as the role selection,
    // single choice. A trailing "All of the above" row installs every target.
    const choice = await selectOne(
      "No IDE directories detected. Install for which runtime?",
      [
        ...TARGETS.map((t) => ({ value: t.id, label: t.label, desc: t.dir + "/" })),
        { value: "__all__", label: "All of the above" },
      ],
      TARGETS[0].id,
    );
    targets = choice === "__all__" ? TARGETS.slice() : TARGETS.filter((t) => t.id === choice);
    if (!process.stdin.isTTY) inferred = "unattended"; // selectOne returned its default unasked
  } else {
    // One or more IDE directories already exist — pick among the detected ones.
    const choice = await selectOne(
      "Detected IDE directories. Install to which?",
      [
        ...detected.map((t) => ({ value: t.id, label: t.label, desc: t.dir + "/" })),
        { value: "__all__", label: "All of the above" },
      ],
      "__all__",
    );
    targets = choice === "__all__" ? detected : detected.filter((t) => t.id === choice);
    if (!process.stdin.isTTY) inferred = "unattended"; // selectOne returned its default unasked
    else if (choice === "__all__") inferred = "menu";
  }
  const targetWarning = inferred && inferredTargetWarning(targets, detected, inferred === "unattended");
  if (targetWarning) console.error(targetWarning);

  // Resolve agents (bare ids and qualified `factory/name`), resolver-aware.
  let agentsSelection;
  if (args.agents === null) agentsSelection = null;
  else if (args.agents.length === 0) agentsSelection = [];
  else if (args.agents.length === 1 && args.agents[0] === "all") agentsSelection = catalog.agents;
  else {
    const bad = args.agents.filter((a) => !itemKnown(catalog.index, "agents", a));
    if (bad.length) {
      console.error(`  ! Unknown agent: ${bad.join(", ")}`);
      console.error(`    Available: ${catalog.agents.join(", ") || "(none)"}`);
      process.exit(1);
    }
    agentsSelection = args.agents;
  }
  // Excluded agents leave the list before their skills are inferred from it.
  const excludedIds = new Set(args.excluded || []);
  const notExcluded = (id) => !excludedIds.has(id.slice(id.indexOf("/") + 1));
  if (agentsSelection && excludedIds.size) agentsSelection = agentsSelection.filter(notExcluded);

  // Resolve skills with awareness of externals from skills.json. An
  // explicit --skills list may contain both monorepo ids (installed by
  // copy from this repo) and external ids (cloned from skills.json
  // `repo:` entries and symlinked into the target dir).
  let skillsSelection;          // monorepo ids to install via copyItem
  let externalFromFlag = [];    // external registry entries to install via installExternalSkill
  if (args.skills === null) {
    skillsSelection = null;
  } else if (args.skills.length === 0) {
    skillsSelection = [];
  } else if (args.skills.length === 1 && args.skills[0] === "all") {
    skillsSelection = catalog.skills;
  } else {
    const { monorepo, external, unknown } = partitionSkillIds(
      args.skills,
      catalog.skills,
      catalog.registry,
      catalog.index,
    );
    if (unknown.length) {
      const externalIds = (catalog.registry?.skills || [])
        .filter((e) => e.repo)
        .map((e) => e.id);
      console.error(`  ! Unknown skill: ${unknown.join(", ")}`);
      console.error(`    Monorepo skills: ${catalog.skills.join(", ") || "(none)"}`);
      if (externalIds.length) {
        console.error(`    External skills (from skills.json): ${externalIds.join(", ")}`);
      }
      process.exit(1);
    }
    skillsSelection = monorepo;
    externalFromFlag = external;
  }

  if (args.all) {
    if (agentsSelection === null) agentsSelection = catalog.agents.filter(notExcluded);
    if (skillsSelection === null) skillsSelection = catalog.skills;
  } else if (agentsSelection === null && skillsSelection === null) {
    if (args.mcp && args.mcp.length) {
      // --mcp on its own → MCP-only run; don't fall into the full-catalog default.
      agentsSelection = [];
      skillsSelection = [];
    } else {
      // Neither specified and not --all → install everything by default,
      // but print what we're doing so users aren't surprised.
      console.log(
        "\n  No --agents / --skills specified. Installing full catalog.\n  (Use --agents or --skills to narrow.)"
      );
      agentsSelection = catalog.agents.filter(notExcluded);
      skillsSelection = catalog.skills;
    }
  } else {
    if (agentsSelection === null) agentsSelection = [];
    // --agents X without --skills → auto-resolve each agent's declared
    // skill deps. Monorepo skills install from this repo; externals
    // (`repo:` entries in skills.json) clone + symlink into the target
    // dir. Unknown skill ids (not in skills.json at all) are warned
    // and skipped.
    if (skillsSelection === null) {
      if (agentsSelection.length > 0) {
        const { monorepo, external, unknown } = inferSkillsFromAgents(
          agentsSelection,
          catalog.skills,
          catalog.registry,
          catalog.index
        );
        if (monorepo.length) {
          console.log(
            `\n  Monorepo skills required by selected agents:\n    ${monorepo.join(", ")}`
          );
        }
        if (external.length) {
          console.log(
            `\n  External skills required by selected agents (will be fetched):\n    ${external.map((e) => `${e.id} (${e.repo}${e.subdir ? "/" + e.subdir : ""})`).join("\n    ")}`
          );
        }
        if (unknown.length) {
          console.log(
            `\n  ! Skills declared by agents but not in skills.json (skipped):\n    ${unknown.join(", ")}`
          );
        }
        skillsSelection = monorepo;
        return { targets, agentsSelection, skillsSelection, externalSkills: external };
      } else {
        skillsSelection = [];
      }
    }
  }

  // Announce any externals pulled in by an explicit --skills flag.
  if (externalFromFlag.length) {
    console.log(
      `\n  External skills from --skills (will be fetched):\n    ${externalFromFlag.map((e) => `${e.id} (${e.repo}${e.subdir ? "/" + e.subdir : ""})`).join("\n    ")}`
    );
  }

  return { targets, agentsSelection, skillsSelection, externalSkills: externalFromFlag };
}

// ---------------------------------------------------------------------------
// fix-copilot subcommand — repair already-installed agent directories so
// GitHub Copilot CLI can find them. Useful when a project was installed by
// an older sdlc-skills release (or by hand) and now has
// `.github/agents/<name>/AGENT.md` directories instead of flat
// `.github/agents/<name>.agent.md` files.
// ---------------------------------------------------------------------------

function parseFixCopilotArgs(argv) {
  const out = {
    dir: ".github/agents",
    dryRun: false,
    soul: "memory",        // memory | inline | keep | sibling
    normalizeModel: true,  // default-on — Copilot CLI needs a concrete model id
  };
  const VALID_SOUL = ["inline", "keep", "sibling", "memory"];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dir") out.dir = argv[++i];
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--soul") {
      const v = argv[++i];
      if (!VALID_SOUL.includes(v)) {
        console.error(`  ! Invalid --soul mode: ${v} (expected: ${VALID_SOUL.join("|")})`);
        process.exit(1);
      }
      out.soul = v;
    }
    else if (a === "--no-normalize-model") out.normalizeModel = false;
    else if (a === "--normalize-model") out.normalizeModel = true;
    else if (a === "-h" || a === "--help") {
      printFixCopilotHelp();
      process.exit(0);
    } else {
      console.error(`  ! Unknown flag for fix-copilot: ${a}`);
      printFixCopilotHelp();
      process.exit(1);
    }
  }
  return out;
}

function printFixCopilotHelp() {
  console.log(`
  sdlc-skills fix-copilot — flatten .github/agents/<name>/ to <name>.agent.md

  Run in a project root that has agents installed as directories under
  .github/agents/. Each <name>/AGENT.md (plus optional SOUL.md) is
  rewritten into a flat <name>.agent.md file — the format GitHub Copilot
  CLI expects.

  Options:
    --dir <path>            Agents directory (default: .github/agents)
    --dry-run               Preview actions, don't touch disk

    --soul <mode>           How to handle the paired SOUL.md (default: memory)
        memory    relocate SOUL.md to \`.agents/memory/<name>/SOUL.md\`
                  (IDE-neutral per-role dir, co-located with the memory
                  skill's per-role content) and rewrite the
                  in-file reference to that path
        inline    append SOUL.md body as a ## Persona section inside the
                  flat agent file
        keep      only flatten AGENT.md; leave SOUL.md where it is (source
                  dir) and rewrite the in-file
                  reference to \`.github/agents/<name>/SOUL.md\`
        sibling   move SOUL.md to a sibling flat file <name>.soul.md and
                  rewrite the in-file reference to
                  \`.github/agents/<name>.soul.md\`

    Once converted, AGENT.md is removed from the source directory, and SOUL.md
    too except with keep. Any other file stays; an empty directory is removed.
    An agent whose SOUL.md destination already exists is skipped.

    --no-normalize-model    Keep 'model: sonnet' as-is (default: rewrite
                            to 'model: Claude Sonnet 5' — Copilot's
                            model-picker display name)
    -h, --help              Show this help
`);
}

function runFixCopilot(argv) {
  const opts = parseFixCopilotArgs(argv);
  const registry = loadSkillRegistry();
  const agentsDir = resolve(CWD, opts.dir);

  if (!existsSync(agentsDir)) {
    console.error(`  ! Agents directory not found: ${agentsDir}`);
    process.exit(1);
  }

  const dirs = readdirSync(agentsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort();

  if (dirs.length === 0) {
    console.log(`  Nothing to convert in ${agentsDir} (no subdirectories).`);
    return;
  }

  console.log(`\n  sdlc-skills fix-copilot — scanning ${agentsDir}`);
  console.log(`  Mode: soul=${opts.soul}, normalize-model=${opts.normalizeModel}\n`);
  if (opts.dryRun) console.log("  DRY RUN — nothing will be written or deleted.\n");

  let converted = 0;
  let skipped = 0;
  for (const name of dirs) {
    const srcDir = join(agentsDir, name);
    const agentFile = join(srcDir, "AGENT.md");
    const destAgent = join(agentsDir, `${name}.agent.md`);
    const destSoulSibling = join(agentsDir, `${name}.soul.md`);

    if (!existsSync(agentFile)) {
      console.log(`  — ${name} skipped: no AGENT.md inside`);
      skipped++;
      continue;
    }
    if (existsSync(destAgent)) {
      console.log(`  — ${name} skipped: ${name}.agent.md already exists`);
      skipped++;
      continue;
    }

    try {
      const soulFile = join(srcDir, "SOUL.md");
      const soulText = existsSync(soulFile) ? readFileSync(soulFile, "utf8") : null;
      const { agent } = transformAgentForCopilot(
        readFileSync(agentFile, "utf8"),
        soulText,
        name,
        { soulMode: opts.soul, normalizeModel: opts.normalizeModel, registry, agentsDir: relative(CWD, agentsDir).replaceAll("\\", "/") || "." },
      );

      // Work out what happens to SOUL.md + the source directory given the mode
      const willWriteSibling = opts.soul === "sibling" && soulText;
      const willWriteMemory = opts.soul === "memory" && soulText;
      const memoryDest = willWriteMemory
        ? join(CWD, ".agents", "memory", name, "SOUL.md")
        : null;
      const soulDest = willWriteMemory ? memoryDest : willWriteSibling ? destSoulSibling : null;
      // Any entry there is the user's, a symlink back to the source included.
      if (soulDest && entryAt(soulDest)) {
        console.log(`  — ${name} skipped: ${relative(CWD, soulDest)} already exists`);
        skipped++;
        continue;
      }
      const removeDir = opts.soul !== "keep"; // keep leaves dir with SOUL.md
      let left = [];

      if (opts.dryRun) {
        console.log(
          `  → ${name} → ${name}.agent.md (${agent.length} bytes)` +
            (willWriteSibling ? `, write ${name}.soul.md` : "") +
            (willWriteMemory ? `, write .agents/memory/${name}/SOUL.md` : "") +
            (opts.soul === "keep" ? `, keep ${name}/SOUL.md` : "") +
            (removeDir ? ", remove source dir if nothing else is in it" : ""),
        );
      } else {
        writeFileSync(destAgent, agent);
        if (willWriteSibling) writeFileSync(destSoulSibling, soulText);
        if (willWriteMemory) {
          mkdirSync(dirname(memoryDest), { recursive: true });
          writeFileSync(memoryDest, soulText);
        }
        // Remove only what was converted: the folder can hold the user's own files.
        rmSync(agentFile);
        if (removeDir) {
          rmSync(soulFile, { force: true });
          left = readdirSync(srcDir);
          if (!left.length) try { rmdirSync(srcDir); } catch (err) { if (err.code !== "ENOTEMPTY") throw err; }
        }
        const tail = willWriteSibling
          ? ` + ${name}.soul.md`
          : willWriteMemory
            ? ` + .agents/memory/${name}/SOUL.md`
            : opts.soul === "keep"
              ? ` (kept ${name}/SOUL.md)`
              : "";
        console.log(`  ✓ ${name} → ${name}.agent.md${tail}`);
        if (left.length) console.log(`      ℹ kept in ${name}/: ${left.join(", ")}`);
      }
      converted++;
    } catch (err) {
      console.error(`  ! ${name} failed: ${err.message}`);
      skipped++;
    }
  }
  console.log(
    `\n  Done: ${converted} ${opts.dryRun ? "would be converted" : "converted"}, ${skipped} skipped.\n`,
  );
}

// ---------------------------------------------------------------------------
// Optional interactive mode (`init --interactive`) for the quality-architect
// agent: pick which QA specialists/connectors to keep and which MCP servers to
// wire. Zero-dep arrow-key picker (raw-mode stdin). No targets/credentials are
// prompted; MCP selections are written as .mcp.json + .mcp.json.example with
// placeholder values (and .env.example for ELITEA), never live secrets.
// ---------------------------------------------------------------------------

async function selectMany(title, items) {
  if (!items.length) return [];
  // No TTY (CI, piped) → accept the defaults without drawing a menu.
  if (!process.stdin.isTTY) return items.filter((i) => i.default !== false).map((i) => i.value);
  console.log(`\n  ${title}`);
  console.log(`  ↑↓ move · space toggle · a all · n none · enter confirm`);
  const sel = items.map((i) => i.default !== false);
  let cur = 0;
  const rows = [];
  let lastG = null;
  items.forEach((it, i) => {
    if (it.group && it.group !== lastG) { lastG = it.group; rows.push({ g: it.group }); }
    rows.push({ i });
  });
  const render = () =>
    rows.map((r) => {
      if (r.g) return `    — ${r.g} —`;
      const it = items[r.i];
      return `  ${r.i === cur ? "❯" : " "} ${sel[r.i] ? "◉" : "○"} ${it.label}${it.desc ? `  (${it.desc})` : ""}`;
    });
  let lines = render();
  lines.forEach((l) => process.stdout.write(l + "\n"));
  const redraw = () => {
    process.stdout.write(`\x1b[${lines.length}A\x1b[0J`);
    lines = render();
    lines.forEach((l) => process.stdout.write(l + "\n"));
  };
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    const cleanup = () => { stdin.removeListener("data", onData); stdin.setRawMode(wasRaw || false); stdin.pause(); };
    function onData(buf) {
      const k = buf.toString();
      if (k === "\r" || k === "\n") { cleanup(); resolve(items.filter((_, i) => sel[i]).map((i) => i.value)); }
      else if (k === "\x03") { cleanup(); process.exit(130); }
      else if (k === " ") { sel[cur] = !sel[cur]; redraw(); }
      else if (k === "a") { sel.fill(true); redraw(); }
      else if (k === "n") { sel.fill(false); redraw(); }
      else if (k === "\x1b[A" || k === "k") { cur = (cur - 1 + items.length) % items.length; redraw(); }
      else if (k === "\x1b[B" || k === "j") { cur = (cur + 1) % items.length; redraw(); }
    }
    stdin.on("data", onData);
  });
}

// Single-choice sibling of selectMany — same arrow-key UX, but the highlighted
// row IS the selection (radio, not checkbox) and enter confirms exactly one.
// `defaultValue` pre-highlights a row; falls back to the first item.
async function selectOne(title, items, defaultValue) {
  if (!items.length) return null;
  let cur = Math.max(0, items.findIndex((i) => i.value === defaultValue));
  // No TTY (CI, piped) → take the default without drawing a menu.
  if (!process.stdin.isTTY) return items[cur].value;
  console.log(`\n  ${title}`);
  console.log(`  ↑↓ move · enter confirm`);
  const render = () =>
    items.map((it, i) =>
      `  ${i === cur ? "❯" : " "} ${i === cur ? "◉" : "○"} ${it.label}${it.desc ? `  (${it.desc})` : ""}`
    );
  let lines = render();
  lines.forEach((l) => process.stdout.write(l + "\n"));
  const redraw = () => {
    process.stdout.write(`\x1b[${lines.length}A\x1b[0J`);
    lines = render();
    lines.forEach((l) => process.stdout.write(l + "\n"));
  };
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    const cleanup = () => { stdin.removeListener("data", onData); stdin.setRawMode(wasRaw || false); stdin.pause(); };
    function onData(buf) {
      const k = buf.toString();
      if (k === "\r" || k === "\n") { cleanup(); resolve(items[cur].value); }
      else if (k === "\x03") { cleanup(); process.exit(130); }
      else if (k === "\x1b[A" || k === "k") { cur = (cur - 1 + items.length) % items.length; redraw(); }
      else if (k === "\x1b[B" || k === "j") { cur = (cur + 1) % items.length; redraw(); }
    }
    stdin.on("data", onData);
  });
}

// Optional MCP servers offered by --interactive / --mcp. Each entry's `cfg` is the
// host-neutral base; remote servers that need a token carry a `secret` descriptor so
// the four auth dialects are generated per host: Claude `headersHelper` (reads .env) /
// VS Code `${input:}` prompt / Copilot-CLI + Cursor + Windsurf literal placeholder /
// Codex `mcp-remote` stdio wrapper + a [mcp_servers.<id>.env] token.
const MCP_CATALOG = [
  { id: "playwright", group: "Browser automation", label: "Playwright", desc: "multi-browser automation", cfg: { command: "npx", args: ["-y", "@playwright/mcp@latest"] } },
  { id: "chrome-devtools", group: "Browser automation", label: "Chrome DevTools", desc: "Chrome + Lighthouse", cfg: { command: "npx", args: ["-y", "chrome-devtools-mcp"] } },
  { id: "accessibility-scanner", group: "Accessibility", label: "axe-core scanner", desc: "automated WCAG scanning", cfg: { command: "npx", args: ["-y", "mcp-accessibility-scanner"] } },
  { id: "snyk", group: "Security", label: "Snyk", desc: "SAST / SCA / IaC", cfg: { command: "snyk", args: ["mcp", "-t", "stdio"] } },
  { id: "sentry", group: "Error tracking", label: "Sentry", desc: "prod error correlation", cfg: { command: "npx", args: ["-y", "@sentry/mcp-server"], env: { SENTRY_AUTH_TOKEN: "YOUR_SENTRY_TOKEN" } } },
  { id: "browserstack", group: "Cross-browser", label: "BrowserStack", desc: "real device/browser", cfg: { command: "npx", args: ["-y", "@browserstack/mcp-server"], env: { BROWSERSTACK_USERNAME: "YOUR_USERNAME", BROWSERSTACK_ACCESS_KEY: "YOUR_ACCESS_KEY" } } },
  { id: "postman", group: "API testing", label: "Postman", desc: "API collections / mocks", cfg: { command: "npx", args: ["-y", "@postman/postman-mcp-server"], env: { POSTMAN_API_KEY: "YOUR_API_KEY" } } },
  { id: "context7", group: "Research", label: "Context7", desc: "library docs lookup", cfg: { type: "http", url: "https://mcp.context7.com/mcp" }, secret: { header: "CONTEXT7_API_KEY", scheme: "", env: "CONTEXT7_API_KEY", input: "context7-key", prompt: "Context7 API Key", placeholder: "YOUR_CONTEXT7_API_KEY" } },
  { id: "tavily", group: "Research", label: "Tavily Web Search", desc: "web search / extract", cfg: { type: "http", url: "https://mcp.tavily.com/mcp/?tavilyApiKey=YOUR_TAVILY_API_KEY" } },
  { id: "github", group: "Integrations", label: "GitHub", desc: "issues, PRs, code search", cfg: { type: "http", url: "https://api.githubcopilot.com/mcp/" }, secret: { header: "Authorization", scheme: "Bearer ", env: "GITHUB_PAT", input: "github-pat", prompt: "GitHub PAT", placeholder: "YOUR_GITHUB_PAT" } },
  { id: "atlassian", group: "Integrations", label: "Atlassian Rovo", desc: "Jira / Confluence", cfg: { type: "http", url: "https://mcp.atlassian.com/v1/mcp" } },
  { id: "onetest", group: "Integrations", label: "OneTest", desc: "test management / runs", cfg: { type: "http", url: "https://tms.onetest.ai/mcp/test-management", headers: { "X-Project-Id": "YOUR_PROJECT_ID" } }, secret: { header: "Authorization", scheme: "Bearer ", env: "OCTO_API_KEY", input: "onetest-key", prompt: "OneTest API Key", placeholder: "YOUR_OCTO_API_KEY" } },
  { id: "elitea-next", group: "Integrations", label: "ELITEA Next", desc: "EPAM ELITEA project", cfg: { type: "http", url: "https://next.elitea.ai/app/${ELITEA_PROJECT_ID:-630}/mcp" }, secret: { header: "Authorization", scheme: "Bearer ", env: "ELITEA_TOKEN", input: "elitea-token", prompt: "ELITEA API Key", placeholder: "YOUR_ELITEA_TOKEN", claudeUrl: "https://next.elitea.ai/app/${ELITEA_PROJECT_ID:-630}/sse", claudeType: "sse" } },
];

// JSON hosts: file, servers-key, auth style. Copilot is special (TWO files: VS Code
// `.vscode/mcp.json` with inputs[] prompts + Copilot CLI `.copilot/mcp-config.json`);
// Codex is special (TOML, in `.codex/config.toml`).
const MCP_JSON_HOSTS = {
  claude: { rel: ".mcp.json", key: "mcpServers", auth: "headersHelper" },
  cursor: { rel: ".cursor/mcp.json", key: "mcpServers", auth: "literal" },
  windsurf: { rel: ".windsurf/mcp.json", key: "mcpServers", auth: "literal" },
};
const MCP_COPILOT = [
  { rel: ".vscode/mcp.json", key: "servers", auth: "input", stdioType: true, inputs: true }, // VS Code Copilot
  { rel: ".copilot/mcp-config.json", key: "mcpServers", auth: "literal", stdioType: true }, // Copilot CLI
];

function tomlArray(arr) {
  return `[${arr.map(tomlBasicString).join(", ")}]`;
}

// One server's config object for a JSON host. authStyle: headersHelper (Claude reads the
// token from .env) | input (VS Code `${input:}` prompt) | literal (a YOUR_… placeholder).
// stdioType adds an explicit "type":"stdio" (Copilot wants it).
function mcpConfigFor(entry, authStyle, stdioType = false) {
  const cfg = entry.cfg;
  if (cfg.command) {
    const out = stdioType ? { type: "stdio" } : {};
    out.command = cfg.command;
    out.args = [...cfg.args];
    if (cfg.env) out.env = { ...cfg.env };
    return out;
  }
  const sec = entry.secret;
  const claude = authStyle === "headersHelper";
  const out = {
    type: claude && sec && sec.claudeType ? sec.claudeType : cfg.type || "http",
    url: claude && sec && sec.claudeUrl ? sec.claudeUrl : cfg.url,
  };
  const headers = { ...(cfg.headers || {}) };
  if (sec) {
    if (claude) {
      // Claude builds the auth header(s) at launch from a .env token — no secret on disk.
      const parts = [`${JSON.stringify(sec.header)}:${JSON.stringify(sec.scheme + "%s")}`];
      for (const [k, v] of Object.entries(cfg.headers || {})) parts.push(`${JSON.stringify(k)}:${JSON.stringify(v)}`);
      out.headersHelper = `printf '{${parts.join(",")}}' $(grep -m1 '^${sec.env}=' .env | cut -d= -f2-)`;
      return out;
    }
    headers[sec.header] = authStyle === "input" ? `${sec.scheme}\${input:${sec.input}}` : `${sec.scheme}${sec.placeholder}`;
  }
  if (Object.keys(headers).length) out.headers = headers;
  return out;
}

// One server as a Codex [mcp_servers.<id>] TOML block. Remote servers are bridged to
// stdio via `mcp-remote` (Codex MCP is command-based); the token rides a [.env] table.
function codexMcpToml(entry) {
  const { id, cfg, secret: sec } = entry;
  const lines = [`[mcp_servers.${id}]`];
  let env = cfg.env ? { ...cfg.env } : null;
  if (cfg.command) {
    lines.push(`command = ${tomlBasicString(cfg.command)}`, `args = ${tomlArray(cfg.args)}`);
  } else {
    const args = ["-y", "mcp-remote", cfg.url];
    const headers = { ...(cfg.headers || {}) };
    if (sec) {
      headers[sec.header] = `${sec.scheme}\${${sec.env}}`;
      env = { ...(env || {}), [sec.env]: sec.placeholder };
    }
    for (const [k, v] of Object.entries(headers)) args.push("--header", `${k}: ${v}`);
    args.push("--transport", "http-only", "--silent");
    lines.push(`command = "npx"`, `args = ${tomlArray(args)}`);
  }
  let out = lines.join("\n");
  if (env) out += `\n\n[mcp_servers.${id}.env]\n` + Object.entries(env).map(([k, v]) => `${k} = ${tomlBasicString(v)}`).join("\n");
  return out;
}

// VS Code secret prompts: one promptString per selected secret-bearing server.
function mcpInputs(entries) {
  return entries
    .filter((e) => e.secret)
    .map((e) => ({ type: "promptString", id: e.secret.input, description: e.secret.prompt, password: true }));
}

// Merge selected servers into one JSON host file (never clobber other servers/keys; an
// unparseable real file is left untouched). For VS Code, also merge the inputs[] prompts.
function writeJsonMcpFile(rel, key, entries, authStyle, { stdioType = false, inputs = false } = {}) {
  const path = join(CWD, rel);
  let cur = {};
  if (existsSync(path)) {
    try {
      cur = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      console.log(`      ! ${rel} exists but isn't valid JSON — left untouched`);
      return false;
    }
  }
  cur[key] = cur[key] || {};
  for (const e of entries) cur[key][e.id] = mcpConfigFor(e, authStyle, stdioType);
  if (inputs) {
    const have = new Set((cur.inputs || []).map((i) => i.id));
    const add = mcpInputs(entries).filter((i) => !have.has(i.id));
    if (add.length) cur.inputs = [...(cur.inputs || []), ...add];
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(cur, null, 2) + "\n");
  return true;
}

// Append selected servers to .codex/config.toml as [mcp_servers.<id>] tables, skipping
// any already present (don't clobber), preserving [agents] and other config.
function writeCodexMcp(entries) {
  const file = join(CWD, ".codex", "config.toml");
  const before = existsSync(file) ? readFileSync(file, "utf8") : "";
  const blocks = entries
    .filter((e) => !new RegExp(`^\\s*\\[mcp_servers\\.${e.id.replace(/[-.]/g, "\\$&")}\\]`, "m").test(before))
    .map(codexMcpToml);
  if (!blocks.length) return false;
  let out = before.replace(/\n+$/, "");
  out = (out ? out + "\n\n" : "") + blocks.join("\n\n") + "\n";
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, out);
  return true;
}

function writeMcpSelections(targets, ids) {
  const entries = ids.map((id) => MCP_CATALOG.find((m) => m.id === id)).filter(Boolean);
  if (!entries.length) return;
  const wrote = [];
  for (const t of targets) {
    if (t.id === "codex") {
      if (writeCodexMcp(entries)) wrote.push(".codex/config.toml [mcp_servers]");
    } else if (t.id === "copilot") {
      for (const h of MCP_COPILOT) if (writeJsonMcpFile(h.rel, h.key, entries, h.auth, h)) wrote.push(h.rel);
    } else {
      const h = MCP_JSON_HOSTS[t.id] || { rel: ".mcp.json", key: "mcpServers", auth: "literal" };
      if (writeJsonMcpFile(h.rel, h.key, entries, h.auth)) wrote.push(h.rel);
    }
  }
  for (const w of [...new Set(wrote)]) console.log(`      ✓ ${w} (${ids.join(", ")})`);

  // Claude reads secret tokens from .env (headersHelper); seed .env.example with each
  // selected secret server's var. Other hosts carry the secret inline (prompt/env/placeholder).
  const envVars = [...new Set(entries.filter((e) => e.secret).map((e) => e.secret.env))];
  if (envVars.length && targets.some((t) => t.id === "claude")) {
    const envEx = join(CWD, ".env.example");
    let txt = existsSync(envEx) ? readFileSync(envEx, "utf8") : "";
    let changed = false;
    for (const v of envVars) {
      if (!new RegExp(`^${v}=`, "m").test(txt)) {
        txt += (txt && !txt.endsWith("\n") ? "\n" : "") + `${v}=\n`;
        changed = true;
      }
    }
    if (changed) {
      writeFileSync(envEx, txt);
      console.log(`      ✓ .env.example (${envVars.join(", ")} — copy to .env, fill, gitignore .env)`);
    }
  }
  console.log(`      ${"ℹ"}  MCP configs use placeholder tokens / secret prompts — fill them and gitignore real secrets`);
}

// Re-write an installed agent's skill lines (`skills:` AND `skills-on-demand:`),
// dropping `removeSet`. Composes on top of any factory overlay already applied
// (reads the installed copy).
function trimInstalledAgentSkills(target, name, removeSet) {
  const f = target.id === "copilot"
    ? join(CWD, target.dir, "agents", `${name}.agent.md`)
    : join(CWD, target.dir, "agents", name, "AGENT.md");
  if (!existsSync(f)) return;
  if (keptThisRun.has(target.id === "copilot" ? f : dirname(f))) return; // kept by this update: left as the user has it
  const text = readFileSync(f, "utf8");
  const rewritten = applySkillOverlayToText(text, { remove: [...removeSet] });
  if (rewritten !== null && rewritten !== text) writeFileSync(f, rewritten);
}

// QA/test factories that get the interactive MCP-server picker even without the
// quality-architect agent (the specialist/connector menus stay agent-specific).
const INTERACTIVE_FACTORIES = new Set(["test-automation", "manual-qa", "quality-engineering"]);

// Interactive menus. When `qa` is true (quality-architect in the roster) the
// specialist + connector menus run and unticked items are trimmed from Quinn;
// the MCP-server menu always runs. Returns { removeSet, mcpIds }.
async function runInteractive(qa) {
  const removeSet = new Set();
  let wantsOnetest = false;
  if (qa) {
    const SPECIALISTS = [
      { value: "accessibility-audit", label: "Accessibility + WCAG", desc: "axe-core, WCAG 2.1 AA/AAA" },
      { value: "security-audit", label: "Security + OWASP", desc: "XSS, CSRF, headers, secrets" },
      { value: "privacy-audit", label: "Privacy + GDPR", desc: "cookies, trackers, consent" },
      { value: "performance-audit", label: "Performance + CWV", desc: "Core Web Vitals, console, JS" },
      { value: "responsive-audit", label: "Responsive / mobile", desc: "touch targets, viewport" },
      { value: "content-seo-audit", label: "Content + SEO", desc: "copy, meta tags, structured data" },
      { value: "ux-audit", label: "UI/UX + page types", desc: "forms, 20+ page-type checks" },
      { value: "test-generation", label: "Test generation", desc: "coverage-gap proposals" },
      { value: "requirement-traceability", label: "Requirement traceability", desc: "req↔case↔result triangulation" },
    ];
    const INTEGRATIONS = [
      { value: "quality-onboarding", label: "Project onboarding", desc: "build .agents/quality.md", default: true },
      { value: "onetest", label: "OneTest", desc: "TMS adapter + run-sync MCP", default: false },
    ];
    const picksSpec = await selectMany("Specialist skills (QA analysis domains)", SPECIALISTS.map((i) => ({ ...i, default: true })));
    const picksInt = await selectMany("Integration skills (optional connectors)", INTEGRATIONS);
    for (const s of SPECIALISTS) if (!picksSpec.includes(s.value)) removeSet.add(s.value);
    if (!picksInt.includes("quality-onboarding")) removeSet.add("quality-onboarding"); // onetest is wired as an MCP, not a skill
    wantsOnetest = picksInt.includes("onetest");
  }
  const picksMcp = await selectMany("Optional tool integrations (MCP servers)", MCP_CATALOG.map((m) => ({ value: m.id, group: m.group, label: m.label, desc: m.desc, default: false })));
  const mcpIds = [...picksMcp];
  if (wantsOnetest && !mcpIds.includes("onetest")) mcpIds.push("onetest");
  return { removeSet, mcpIds };
}

// The installer writes into the current directory. Two directories are never
// a project root: the account's home directory (a pasted command in a fresh
// terminal) and this package's own checkout. Returns what the directory is, or
// null when it is safe. Home comes from the user database, not $HOME: sandboxes
// and this repo's own tests point $HOME at a throwaway project directory, and
// those installs keep working. $HOME is the fallback for an account with no entry.
function unsafeProjectRoot(cwd = CWD, pkgRoot = PKG_ROOT) {
  // .native also settles the spelling on a case-insensitive file system.
  const real = (p) => { try { return realpathSync.native(p); } catch { return resolve(p); } };
  let home = null;
  try { home = userInfo().homedir; } catch { /* no user-database entry */ }
  if (!home) home = homedir();
  const here = real(cwd);
  if (home && here === real(home)) return `your home directory (${here})`;
  if (here === real(pkgRoot)) return `the sdlc-skills package itself (${here})`;
  return null;
}

/** Whether delivery is tracked by default with these factories: only those that bring the monitor have a say, and without any
 * (single agents or skills) it is. */
function tracksByDefault(factoryIds) {
  const bring = factoryIds.filter((id) => existsSync(join(PKG_ROOT, FACTORIES_DIR, id))).map(loadFactory).filter((f) => (f.skills || []).includes("delivery-monitor"));
  return !bring.length || bring.some((f) => f.deliveryTracking !== false);
}

/** `init delivery-tracking on|off`: changes the delivery-monitor hooks and the lock's choice, and installs nothing. */
function runDeliveryTracking([value, ...rest]) {
  if (!["on", "off"].includes(value) || rest.length) {
    console.error("\n  ! Usage: init delivery-tracking on|off\n");
    process.exitCode = 1;
    return;
  }
  const prevLock = readLock(CWD);
  const lockUnreadable = !prevLock && existsSync(join(CWD, LOCK_FILE));
  const before = trackingState(CWD);
  const { ok, lock } = applyTracking({
    cwd: CWD, pkgRoot: PKG_ROOT, before, asked: value, lock: prevLock?.delivery_tracking ?? null, lockUnreadable,
    bringsMonitor: false, byDefault: false, linkedMain: linkedWorktreeMain(CWD),
  });
  if (lockUnreadable) console.error(`  ! ${LOCK_FILE} cannot be read, so the choice was not recorded; repair or delete the file and run this again.`);
  else if (lock && prevLock) writeLock(CWD, { ...prevLock, delivery_tracking: lock });
  // No lock yet: remember the choice, and claim nothing about what is installed.
  else if (lock) writeLock(CWD, mergeLock(null, { package: null, installed_at: null, targets: ["claude"], delivery_tracking: lock }));
  if (!ok) process.exitCode = 1;
}

async function main() {
  const argv = process.argv.slice(2);

  // Subcommand routing — default is install.
  // Through npx both arrive with a leading `init`, as the docs write them.
  if (argv[0] === "fix-copilot" || (argv[0] === "init" && argv[1] === "fix-copilot")) {
    return runFixCopilot(argv.slice(argv.indexOf("fix-copilot") + 1));
  }

  if (argv[0] === "doctor" || (argv[0] === "init" && argv[1] === "doctor")) {
    const rest = argv[0] === "doctor" ? argv.slice(1) : argv.slice(2);
    const { doctorMain } = await import("./lib/doctor/index.mjs");
    process.exitCode = await doctorMain(rest, { cwd: CWD, pkgRoot: PKG_ROOT });
    return;
  }

  if (argv[0] === "delivery-tracking" || (argv[0] === "init" && argv[1] === "delivery-tracking")) {
    return runDeliveryTracking(argv.slice(argv.indexOf("delivery-tracking") + 1));
  }

  const args = parseArgs(argv);

  // Guard: don't silently fall back to a full-catalog install when arguments
  // were passed but couldn't be parsed (a typo'd flag, or a flag+value smashed
  // into one shell token). A loud error beats the wrong install.
  if (args.usageErrors.length) {
    for (const e of args.usageErrors) console.error(`\n  ! ${e}`);
    console.error("");
    process.exit(1);
  }
  if (args.unknown.length) {
    console.error(`\n  ! Unrecognized argument(s): ${args.unknown.map((t) => `"${t}"`).join(", ")}`);
    console.error(`    Known flags: --agents <list> | --skills <list> | --factory <id> | --target <list> | --exclude <list> | --all | --update | --symlink | --yes`);
    console.error(`    Pass each flag and its value as SEPARATE tokens (e.g. \`--factory feature-development\`, not \`"--factory feature-development"\`).`);
    console.error(`    To install the entire catalog on purpose, use --all.\n`);
    process.exit(1);
  }

  // Guard: an install into the home directory or into this package is a
  // mistake, never a choice. Refuse before anything is written.
  const unsafeRoot = unsafeProjectRoot();
  if (unsafeRoot) {
    console.error(`\n  ! Refusing to install into ${unsafeRoot}.`);
    console.error(`    The installer writes into the current directory, which must be the project you want to set up.`);
    console.error(`    cd into that project and run the same command again.\n`);
    process.exit(1);
  }

  // The previous install record. Its exclusions apply unless --exclude is given.
  // A lock that exists but cannot be read holds choices this run cannot see: its exclusions are not applied, the delivery
  // hooks are left exactly as they are (unless --no-delivery-tracking asks), and the file is not overwritten.
  const prevLock = readLock(CWD);
  const lockUnreadable = !prevLock && existsSync(join(CWD, LOCK_FILE));
  if (lockUnreadable) {
    console.error(`  ! ${LOCK_FILE} cannot be read (not JSON, or not a v1 lock): its remembered exclusions and delivery-tracking choice were not applied,`);
    console.error(`    the delivery hooks were left as they are, and the file was not rewritten. To fix: repair or delete it, then run init again.`);
  }
  // The advice printed by earlier versions. On an installed project it means "switch tracking off", not "install everything".
  if (args.noDeliveryTracking && prevLock && argv.every((a) => ["init", "--no-delivery-tracking", "--yes"].includes(a))) return runDeliveryTracking(["off"]);
  // Read before anything is copied: afterwards a manual removal looks like a first install.
  const trackingBefore = trackingState(CWD);
  args.excluded = args.exclude ?? (prevLock && Array.isArray(prevLock.excluded) ? prevLock.excluded : []);

  const catalog = loadCatalog();

  console.log("\n  sdlc-skills — SDLC agents and skills for AI coding assistants\n");
  if (args.excluded.length) {
    const from = args.exclude ? "--exclude" : `${LOCK_FILE}; --exclude "" clears it`;
    console.log(`  Excluded: ${args.excluded.join(", ")} (from ${from})`);
    const unknown = args.excluded.filter((id) => !itemKnown(catalog.index, "agents", id) && !itemKnown(catalog.index, "skills", id) && !registryEntry(catalog.registry, id));
    if (unknown.length) console.error(`  ! --exclude names no known agent or skill: ${unknown.join(", ")}`);
  }
  console.log(
    `  Catalog: ${catalog.agents.length} agent(s), ${catalog.skills.length} skill(s)`
  );

  if (catalog.agents.length === 0 && catalog.skills.length === 0) {
    console.log(
      "\n  ! This repo has no agents or skills yet. Nothing to install.\n"
    );
    return;
  }

  // A --factory expands into the agent/skill selection before resolution, so
  // each factory agent's declared skills auto-resolve through the normal path.
  let factory = null;
  let factoryPlan = null;
  if (args.factory) {
    factory = loadFactory(args.factory);
    factoryPlan = await applyFactory(factory, args, catalog);
  }

  const { targets, agentsSelection, skillsSelection, externalSkills } =
    await interactivePick(catalog, args);

  // Fold in the factory's extra skills (team-wide extras + skills declared by
  // local agents), partitioned into monorepo copies vs external clones.
  if (factoryPlan && factoryPlan.extraSkillIds.length) {
    const { monorepo, external, unknown } = partitionSkillIds(
      factoryPlan.extraSkillIds,
      catalog.skills,
      catalog.registry,
      catalog.index
    );
    for (const id of monorepo) if (!skillsSelection.includes(id)) skillsSelection.push(id);
    for (const e of external) if (!externalSkills.some((x) => x.id === e.id)) externalSkills.push(e);
    if (unknown.length) {
      console.log(
        `\n  ! Factory skills not in skills.json (skipped):\n    ${unknown.join(", ")}`
      );
    }
  }

  // Per-role skill overlays: drop skills a `remove` orphaned (no agent needs
  // them after overlays), and surface `add` skills that aren't authored yet.
  if (factoryPlan && factoryPlan.droppable && factoryPlan.droppable.size) {
    for (let i = skillsSelection.length - 1; i >= 0; i--)
      if (factoryPlan.droppable.has(skillsSelection[i])) skillsSelection.splice(i, 1);
    for (let i = externalSkills.length - 1; i >= 0; i--)
      if (factoryPlan.droppable.has(externalSkills[i].id)) externalSkills.splice(i, 1);
  }
  // Skill ids named in --exclude (or the lock) are skipped wherever they came from.
  if (args.excluded.length) {
    const ex = new Set(args.excluded);
    for (let i = skillsSelection.length - 1; i >= 0; i--)
      if (ex.has(skillsSelection[i].slice(skillsSelection[i].indexOf("/") + 1))) skillsSelection.splice(i, 1);
    for (let i = externalSkills.length - 1; i >= 0; i--)
      if (ex.has(externalSkills[i].id)) externalSkills.splice(i, 1);
  }
  if (factoryPlan && factoryPlan.pendingAdds && factoryPlan.pendingAdds.length) {
    console.log(
      `\n  ! Skill overlay adds not yet in the catalog (pending content — author + register to enable):\n    ${factoryPlan.pendingAdds.join(", ")}`
    );
  }

  console.log("");
  let installed = 0;
  let skipped = 0;

  // Interactive selection (opt-in). The MCP-server picker runs for the QA/test
  // factories too; the specialist/connector menus only when quality-architect is in.
  const qaInRoster =
    (agentsSelection || []).includes("quality-architect") ||
    (factoryPlan && (factoryPlan.localAgents || []).includes("quality-architect"));
  const interactiveApplies = qaInRoster || (args.factory && INTERACTIVE_FACTORIES.has(args.factory));
  let qaPick = null;
  if (args.interactive && interactiveApplies) {
    if (!process.stdin.isTTY) {
      console.log("\n  ! --interactive needs a terminal — proceeding with defaults.");
    } else {
      qaPick = await runInteractive(qaInRoster);
    }
  } else if (args.interactive) {
    console.log("\n  ! --interactive applies to the quality-architect agent or the test-automation / manual-qa / quality-engineering factories — ignoring.");
  }

  // Roster before this run installs anything: role-filtered factory blocks are
  // refreshed below only when it changes.
  const rosterBefore = installedRoleNames(CWD).join(",");

  // Resolve where each standalone-selected agent/skill physically lives.
  const agentSrc = {};
  for (const name of agentsSelection || []) agentSrc[name] = resolveItem(catalog.index, "agents", name);
  const skillSrc = {};
  for (const name of skillsSelection || []) skillSrc[name] = resolveItem(catalog.index, "skills", name);
  for (const [name, r] of [...Object.entries(agentSrc), ...Object.entries(skillSrc)]) {
    if (r && r.ambiguousAcross.length) {
      console.log(`  • "${name}" exists in ${r.ambiguousAcross.join(", ")} — using ${r.factory}. Qualify as <factory>/${r.name} to pick another.`);
    }
  }

  // Several factories may own one id, and every copy installs to one folder.
  const existsNote = (kind, name) =>
    (catalog.index[kind][name] || []).filter((o) => o.factory).length > 1 ? "exists, maybe another factory's copy; use --update to replace it" : "exists; use --update";

  // The overlay each factory role gets once its agent is copied. Adds are
  // limited to the ones that resolved into the effective set at plan time
  // (pending adds — skills that don't exist yet — never reach the file). Known
  // before the copy, so an update recognizes this run's own rendering.
  if (factoryPlan && factoryPlan.overlays) {
    for (const role of Object.keys(factoryPlan.overlays)) {
      const planOv = factoryPlan.overlays[role] || {};
      const eff = new Set(factoryPlan.effectiveByAgent[role] || []);
      agentOverlaysThisRun.set(role, { remove: planOv.remove || [], add: (planOv.add || []).filter((s) => eff.has(s)) });
    }
  }

  // Which factory each agent file written by this run came from, per host (the lock's `roles`).
  const roles = {}, { version } = packageInfo(PKG_ROOT);
  const wroteRole = (target, name, factoryId) => { (roles[target.id] ||= {})[name] = factoryId ? { factory: factoryId, version } : null; };

  for (const t of targets) {
    console.log(`  → ${t.label} (${t.dir}/)`);
    for (const name of agentsSelection) {
      const r = agentSrc[name];
      const res = copyItem("agents", r.name, t, args.update, catalog.registry, r.dir);
      if (res.status === "installed") { console.log(`      ✓ agent  ${r.name}`); installed++; wroteRole(t, r.name, r.factory); }
      else if (res.status === "exists") { console.log(`      — agent  ${r.name} (${existsNote("agents", r.name)})`); skipped++; }
      else { console.log(`      ! agent  ${r.name} (missing)`); }
    }
    if (factoryPlan) {
      for (const name of factoryPlan.localAgents) {
        const r = copyItem(
          "agents",
          name,
          t,
          args.update,
          catalog.registry,
          factory.dir
        );
        if (r.status === "installed") {
          console.log(`      ✓ agent  ${name} (factory-local)`);
          installed++;
          wroteRole(t, name, factory.id);
        } else if (r.status === "exists") {
          console.log(`      — agent  ${name} (${existsNote("agents", name)})`);
          skipped++;
        } else {
          console.log(`      ! agent  ${name} (missing in factory)`);
        }
      }
      for (const name of factoryPlan.localSkills) {
        const r = copyItem(
          "skills",
          name,
          t,
          args.update,
          catalog.registry,
          factory.dir
        );
        if (r.status === "installed") {
          console.log(`      ✓ skill  ${name} (factory-local)`);
          installed++;
        } else if (r.status === "exists") {
          console.log(`      — skill  ${name} (${existsNote("skills", name)})`);
          skipped++;
        } else if (r.status === "shared") {
          console.log(`      — skill  ${name} (uses the .claude/skills copy)`);
        } else {
          console.log(`      ! skill  ${name} (missing in factory)`);
        }
      }
    }
    // Apply per-role skill overlays to the installed agents (capability tuning).
    for (const [role, overlay] of agentOverlaysThisRun) {
      if (applySkillOverlay(t, role, overlay, catalog.registry)) {
        const ov = factoryPlan.overlays[role];
        const bits = [];
        if (ov.add && ov.add.length) bits.push(`+${ov.add.join(",")}`);
        if (ov.remove && ov.remove.length) bits.push(`-${ov.remove.join(",")}`);
        console.log(`      ↻ skills  ${role} (${bits.join(" ")})`);
      }
    }
    for (const name of skillsSelection) {
      const r = skillSrc[name];
      const res = copyItem("skills", r.name, t, args.update, catalog.registry, r.dir);
      if (res.status === "installed") { console.log(`      ✓ skill  ${r.name}`); installed++; }
      else if (res.status === "exists") { console.log(`      — skill  ${r.name} (${existsNote("skills", r.name)})`); skipped++; }
      else if (res.status === "shared") console.log(`      — skill  ${r.name} (uses the .claude/skills copy)`);
      else { console.log(`      ! skill  ${r.name} (missing)`); }
    }
    for (const entry of externalSkills) {
      const r = installExternalSkill(entry, t.dir, args.symlink, args.update);
      if (r.status === "installed") {
        console.log(`      ✓ skill  ${r.name} (external: ${entry.repo}${args.symlink ? ", symlinked" : ""})`);
        installed++;
      } else if (r.status === "exists") {
        console.log(`      — skill  ${r.name} (exists; use --update)`);
        skipped++;
      } else if (r.status === "shared") {
        console.log(`      — skill  ${r.name} (uses the .claude/skills copy)`);
      } else {
        console.log(`      ! skill  ${entry.id} (external fetch failed)`);
      }
    }
    // Codex agents were written before these skills; settle their enablement.
    if (t.id === "codex") finalizeCodexAgents();
  }

  // Apply interactive QA picks: trim quality-architect to the chosen
  // specialists/connectors, then write the selected MCP servers.
  if (qaPick) {
    if (qaPick.removeSet.size) {
      for (const t of targets) trimInstalledAgentSkills(t, "quality-architect", qaPick.removeSet);
      console.log(`\n  → quality-architect tuned (dropped: ${[...qaPick.removeSet].join(", ")})`);
    }
    if (qaPick.mcpIds.length) {
      console.log(`\n  → MCP servers`);
      writeMcpSelections(targets, qaPick.mcpIds);
    }
  }

  // Non-interactive MCP install (--mcp a,b,c), independent of the QA picker.
  if (args.mcp && args.mcp.length) {
    console.log(`\n  → MCP servers`);
    writeMcpSelections(targets, args.mcp);
  }

  // Core hooks (per-role memory + lean .agents/*.md context injection) land in
  // each selected runtime's native hook format. Every install, not just factories.
  // A bare `--mcp` run is MCP-only — the user just wants the server configs, not a
  // full project wiring — so skip the per-role memory/context hooks in that case.
  const mcpOnly =
    args.mcp && args.mcp.length && args.agents === null && args.skills === null && !args.all && !args.factory;
  if (!mcpOnly && existsSync(join(PKG_ROOT, "hooks"))) {
    console.log(`\n  → hooks (memory + project-context injection)`);
    installCoreHooks(targets);
  }

  // Other factories' hooks are never touched by this install — flag the ones
  // that now lag behind the package so their fixes don't strand silently.
  try {
    for (const [id, files] of checkSiblingBundleHooks(targets)) {
      console.log(`  ℹ factory '${id}': installed hooks differ from this package's version (${files.join(", ")}) — a stale fix or a local patch; refresh with: init --factory ${id} --update`);
    }
  } catch { /* advisory only — never blocks an install */ }

  // Briefing overlays land once in .agents/ (IDE-neutral), not per target.
  if (factory && (Object.keys(factory.briefings).length || (factory._resolvedBriefings && Object.keys(factory._resolvedBriefings).length))) {
    console.log(`\n  → .agents/memory/ (shared, all IDEs)`);
    const b = installBriefings(factory);
    installed += b.installed;
    skipped += b.skipped;
  }

  // Team instructions splice once into root context files (idempotent).
  if (factory && factory.instructions) {
    console.log(`\n  → project root (team instructions)`);
    installInstructions(factory);
  }

  // --update refreshes every factory block already in the project, and adds to
  // an existing CLAUDE.md the blocks AGENTS.md carries and it lacks. A plain run
  // that changed the installed roster refreshes only the blocks filtered by
  // roster (instructions with <!-- roles: --> markers), so an added role gets
  // its sections back without touching any other block.
  const rosterChanged = installedRoleNames(CWD).join(",") !== rosterBefore;
  if (args.update || rosterChanged) {
    const refreshed = refreshInstalledFactoryBlocks({ skip: factory ? factory.id : null, onlyRoleFiltered: !args.update });
    if (refreshed.length) {
      console.log(`\n  → project root (installed factory instructions)`);
      for (const r of refreshed) {
        const mark = r.status === "refreshed" || r.status === "added" ? "✓" : r.status === IMPORTS_AGENTS ? "—" : "!";
        console.log(`      ${mark} instructions ${r.file} ${r.id} (${r.status})`);
      }
    }
  }

  // Seed reference files into the project (idempotent; IDE-neutral).
  if (factory && factory.seed && Object.keys(factory.seed).length) {
    console.log(`\n  → project (seed reference files)`);
    const s = installSeed(factory, args.update);
    installed += s.installed;
    skipped += s.skipped;
  }

  // Hooks merge into each Claude target's settings.json (idempotent).
  if (factory && factory.hooks) {
    console.log(`\n  → hooks (settings.json)`);
    installHooks(factory, targets);
  }

  const mainCheckout = linkedWorktreeMain(CWD);
  if (!mcpOnly && skillsSelection.includes("delivery-monitor")) protectRecords(CWD, PKG_ROOT, mainCheckout);

  // Delivery tracking, after every other settings.json writer of this run.
  const wantsTracking = !mcpOnly && targets.some((t) => t.id === "claude");
  const tracking = !wantsTracking && !args.noDeliveryTracking ? { ok: true, lock: null } : applyTracking({
    cwd: CWD, pkgRoot: PKG_ROOT, before: trackingBefore, asked: args.noDeliveryTracking ? "off" : null, lock: prevLock?.delivery_tracking ?? null, lockUnreadable,
    bringsMonitor: skillsSelection.includes("delivery-monitor"),
    byDefault: tracksByDefault([...new Set([...(prevLock?.factories ?? []), ...(factory ? [factory.id] : [])])]),
    linkedMain: mainCheckout,
  });
  if (args.noDeliveryTracking && !tracking.ok && !mainCheckout) process.exitCode = 1;

  // The install record, written last: only a run that got this far is recorded.
  if (!lockUnreadable) writeLock(
    CWD,
    mergeLock(prevLock, {
      package: packageInfo(PKG_ROOT),
      installed_at: new Date().toISOString(),
      targets: targets.map((t) => t.id),
      factories: factory ? [factory.id] : [],
      excluded: args.exclude,
      delivery_tracking: tracking.lock,
      roles,
    })
  );

  // A full-catalog run copies this package's skills only: name the external ones
  // its agents declare that are not on disk, so the gap is not silent.
  if (args.skills === null || args.skills.join() === "all") {
    const excluded = new Set(args.excluded);
    const needed = inferSkillsFromAgents(agentsSelection, catalog.skills, catalog.registry, catalog.index).external
      .map((e) => e.id)
      .filter((id) => !excluded.has(id) && !externalSkills.some((e) => e.id === id));
    for (const t of targets) {
      const missing = needed.filter((id) => !existsSync(join(CWD, t.dir, "skills", id, "SKILL.md")) && !codexUsesClaudeSkill(t.dir, id));
      const broken = missing.map((id) => `${t.dir}/skills/${id}`).filter((dir) => existsSync(join(CWD, dir)));
      if (missing.length)
        console.log(
          `\n  ! ${t.label}: the agents in this run declare external skills that are not installed:\n    ${missing.join(", ")}` +
            `\n    To add them, run init with: --skills ${missing.join(",")} --target ${t.id}` +
            (broken.length ? `\n    First delete the folders without a SKILL.md: ${broken.join(", ")}` : "")
        );
    }
  }

  // Scout always writes .agents/profile.md; without it the project is not mapped yet.
  const scoutPending =
    [...agentsSelection, ...(factoryPlan ? factoryPlan.localAgents : [])].some((a) => a.split("/").pop() === "scout") &&
    targets.some((t) => ["scout/AGENT.md", "scout.agent.md", "scout.toml"].some((f) => existsSync(join(CWD, t.dir, "agents", f)))) &&
    !existsSync(join(CWD, ".agents", "profile.md"));
  const launchNames = targets.map((t) => t.label).join(", ");
  console.log(
    `\n  Done: ${installed} installed, ${skipped} skipped.` +
      (installed > 0
        ? `\n  Launch ${launchNames} in this project to use them.`
        : "") +
      (scoutPending
        ? "\n  Next: ask the scout agent to map this project, so the team knows its stack, commands and rules."
        : "") +
      "\n"
  );
}

// Detect "run as the main module" robustly. npx/npm invoke the `init` bin
// through a symlink in node_modules/.bin/, so process.argv[1] is the symlink
// path while import.meta.url resolves to the realpath of this file — a direct
// string compare fails there and main() would silently never run. Resolve both
// through realpath before comparing.
function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  const self = fileURLToPath(import.meta.url);
  if (entry === self) return true;
  try {
    return realpathSync(entry) === realpathSync(self);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  // One way out for a run that reached the install: the summary of kept items
  // is printed last, whether the run completed or failed part-way.
  main().then(printKeptSummary, (err) => {
    console.error("Install failed:", err.message);
    printKeptSummary();
    process.exit(1);
  });
}
