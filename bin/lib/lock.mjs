// The install record: .agents/sdlc-skills.lock.json in the consumer project.
// Written at the end of every successful install or update. It says which
// package version (and commit, for a git checkout) installed the project, for
// which targets and factories, and keeps the choices a later run must repeat:
// the excluded agent/skill ids and the delivery-tracking state
// (its values are explained in delivery-tracking.mjs).
//
//   { "v": 1, "package": { "name", "version", "commit" }, "installed_at",
//     "targets": [], "factories": [], "delivery_tracking": "on|off|n/a",
//     "excluded": [], "roles": { "<host>": { "<role>": { "factory", "version" } } } }
//
// `roles` names the factory and version each installed agent file came from. A run writes only the roles it wrote to disk.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join, dirname } from "path";
import { execFileSync } from "child_process";

export const LOCK_FILE = join(".agents", "sdlc-skills.lock.json");

/** The lock in `cwd`, or null when there is none or it is not a v1 lock. */
export function readLock(cwd) {
  const path = join(cwd, LOCK_FILE);
  if (!existsSync(path)) return null;
  try {
    const lock = JSON.parse(readFileSync(path, "utf8"));
    return lock && typeof lock === "object" && lock.v === 1 ? lock : null;
  } catch {
    return null;
  }
}

export function writeLock(cwd, lock) {
  const path = join(cwd, LOCK_FILE);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(lock, null, 2) + "\n");
}

const union = (a, b) => [...new Set([...(a || []), ...(b || [])])];

/** `prev` with the roles this run wrote; a role written from no factory (null) leaves the record. */
function mergeRoles(prev, run) {
  const out = {};
  for (const host of union(Object.keys(prev || {}), Object.keys(run || {}))) {
    out[host] = Object.fromEntries(Object.entries({ ...prev?.[host], ...run?.[host] }).filter(([, from]) => from));
  }
  return out;
}

/**
 * The lock after this run. `run` carries this run's package, installed_at,
 * targets and factories, and `excluded` / `delivery_tracking` as set by this
 * run's flags, or null when no flag set them. Targets and factories add to the
 * previous lock's; excluded and delivery_tracking come from the previous lock
 * unless this run set them.
 */
export function mergeLock(prev, run) {
  const p = prev || {};
  return {
    v: 1,
    package: run.package,
    installed_at: run.installed_at,
    targets: union(p.targets, run.targets),
    factories: union(p.factories, run.factories),
    delivery_tracking: run.delivery_tracking ?? p.delivery_tracking ?? "n/a",
    excluded: [...(run.excluded ?? p.excluded ?? [])],
    roles: mergeRoles(p.roles, run.roles),
  };
}

/**
 * name and version from pkgRoot/package.json; commit from `git rev-parse HEAD`
 * only when pkgRoot itself is a git checkout (a package unpacked by npx inside
 * some other repository must not report that repository's commit). The lock
 * is a record, so an unreadable package.json gives a null version, never an
 * error.
 */
export function packageInfo(pkgRoot) {
  let pkg = {};
  try {
    pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")) || {};
  } catch {
    /* no or broken package.json: version stays null */
  }
  let commit = null;
  if (existsSync(join(pkgRoot, ".git"))) {
    // Drop variables that would point git at another repository.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR)$/.test(k)));
    try {
      const out = execFileSync("git", ["-C", pkgRoot, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env }).trim();
      if (/^[0-9a-f]{40,64}$/.test(out)) commit = out;
    } catch {
      /* not readable as a checkout: no commit */
    }
  }
  return { name: pkg.name || "sdlc-skills", version: pkg.version || null, commit };
}
