// Delivery tracking: whether delivery-monitor's Claude hooks (SubagentStop, Stop, PreToolUse) are wired in a project.
// Wired hooks mean "on". The lock remembers the user's choice for later installs:
//   "on"   wired by an install or by the user; "on" without hooks means the user removed them by hand
//   "off"  the user asked for off
//   "n/a"  nobody decided: no monitor, a factory that does not track by default, or an install from a linked worktree
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { spawnSync, execFileSync } from "child_process";

const SETTINGS = ["settings.json", "settings.local.json"];
const UPDATE = "npx --allow-git=all github:arozumenko/sdlc-skills init --skills delivery-monitor --target claude --update";
export const COMMAND = "npx --allow-git=all github:arozumenko/sdlc-skills init delivery-tracking";

/**
 * What a run does to the hooks: `action` is "wire", "unwire" or "keep"; `lock` is the value to record, or null when the
 * lock cannot be written. `asked` is the user's explicit "on" or "off" in this run, else null: an explicit request is carried
 * out even with an unreadable lock, only without one the hooks stay as they are.
 */
export function decideTracking({ asked, lock, lockUnreadable, wired, hadMonitor, bringsMonitor, byDefault }) {
  const record = (value) => (lockUnreadable ? null : value);
  if (asked) return { action: asked === "off" ? "unwire" : "wire", lock: record(asked) };
  const keep = { action: "keep", lock: record(lock ?? "n/a") };
  if (lockUnreadable || lock === "off" || !bringsMonitor) return keep;
  if (wired) return { action: "wire", lock: "on" };
  if (lock === "on") return hadMonitor ? { ...keep, removedByHand: true } : { action: "wire", lock: "on" };
  return byDefault ? { action: "wire", lock: "on" } : keep;
}

/** The settings files in `claudeDir` that hold a hook entry of the monitor (the `_delivery` marker). One that names the marker but
 * cannot be parsed counts: its hooks come back once it is repaired, so "off" has to report it. */
function wiredFiles(claudeDir) {
  return SETTINGS.filter((name) => {
    let text = null;
    try {
      text = readFileSync(join(claudeDir, name), "utf8");
      const hooks = JSON.parse(text).hooks || {};
      return Object.values(hooks).some((list) => Array.isArray(list) && list.some((e) => e && e._delivery));
    } catch (e) {
      return e.code !== "ENOENT" && (text == null || text.includes('"_delivery"'));
    }
  });
}

/** The project before a run writes anything: `applyTracking` cannot tell a manual removal from a first install after it. */
export function trackingState(cwd, claudeDir = ".claude") {
  return {
    claudeDir,
    wiredIn: wiredFiles(join(cwd, claudeDir)),
    hadMonitor: existsSync(join(cwd, claudeDir, "skills", "delivery-monitor", "hooks", "dispatch-hook.mjs")),
  };
}

function telemetryRemote(cwd) {
  const dir = join(cwd, ".agents", "telemetry");
  if (!existsSync(join(dir, ".git"))) return false;
  try {
    return execFileSync("git", ["-C", dir, "remote"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20000 }).trim() !== "";
  } catch {
    return false;
  }
}

/** Keeps the step records out of git wherever the monitor is installed: a host without its hooks can still import records. The
 * records of a linked worktree are in the main checkout, `linkedMain`, which an install elsewhere does not change. */
export function protectRecords(cwd, pkgRoot, linkedMain = null, log = console.log) {
  if (linkedMain) {
    if (!existsSync(join(linkedMain, ".agents", "telemetry", "delivery", ".gitignore"))) log(`\n  delivery-monitor: git may pick up its step records in ${linkedMain}; after merging, run install-hooks.mjs --ignore-only of the installed skill in the main checkout`);
    return;
  }
  const r = spawnSync(process.execPath, [join(pkgRoot, "skills", "delivery-monitor", "scripts", "install-hooks.mjs"), "--ignore-only", "--repo", cwd], { cwd, encoding: "utf8", timeout: 60000 });
  if (r.status !== 0) log(`\n  ! delivery-monitor: git may pick up its step records, the ignore lines were not written (${(r.stderr || r.error?.message || `exit ${r.status}`).trim().split("\n")[0]})`);
}

/**
 * Decides and changes the hooks, says what happened through `log`, and returns `lock`, the value to record (null: keep it), and
 * `ok`, false when the hooks are not in the state this run wanted.
 * `linkedMain` is the main checkout when `cwd` is a linked worktree: its settings belong to another checkout, so nothing is
 * wired. The hook installer that runs is always this package's own copy, never the one found in the project.
 */
export function applyTracking({ cwd, pkgRoot, before, asked = null, lock = null, lockUnreadable = false, bringsMonitor, byDefault, linkedMain = null, log = console.log }) {
  const skillDir = `${before.claudeDir}/skills/delivery-monitor`;
  const installed = existsSync(join(cwd, skillDir, "hooks", "dispatch-hook.mjs"));
  const decision = decideTracking({ asked, lock, lockUnreadable, wired: before.wiredIn.length > 0, hadMonitor: before.hadMonitor, bringsMonitor: bringsMonitor && installed, byDefault });
  const say = (text) => log(`\n  ${text}`);

  if (decision.action === "keep") {
    if (decision.removedByHand) say(`delivery tracking: its hooks were removed by hand, so they stay removed; to switch it on: ${COMMAND} on`);
    else if (lock === "off" && before.wiredIn.length) say(`delivery tracking: off, but its hooks are wired in ${before.claudeDir}/${before.wiredIn.join(", ")}; to remove them: ${COMMAND} off`);
    return { ok: true, lock: decision.lock };
  }
  if (linkedMain) {
    say(`delivery tracking: hooks in ${linkedMain} not changed from this linked worktree; run there: ${COMMAND} ${decision.action === "wire" ? "on" : "off"}`);
    return { ok: false, lock: asked === "off" ? decision.lock : null };
  }
  const hookInstaller = (...flags) => {
    const script = join(pkgRoot, "skills", "delivery-monitor", "scripts", "install-hooks.mjs");
    const r = spawnSync(process.execPath, [script, ...flags, "--skill-dir", skillDir, "--repo", cwd], { cwd, encoding: "utf8", timeout: 60000 });
    if (r.status === 0) return null;
    return (r.stderr || "").trim().split("\n")[0].replace(/^[A-Z-]+\((.*)\)$/, "$1") || (r.error ? r.error.message : `exit ${r.status}`);
  };
  const localFlag = (name) => (name === "settings.local.json" ? ["--local"] : []);

  if (decision.action === "unwire") {
    let ok = true;
    for (const name of before.wiredIn) {
      const failed = hookInstaller("--remove", ...localFlag(name));
      if (failed) {
        ok = false;
        say(`! delivery tracking: off, but its hooks are still in ${before.claudeDir}/${name} (${failed}); delete the entries marked _delivery`);
      } else say(`delivery tracking: off (hooks removed from ${before.claudeDir}/${name})`);
    }
    return { ok, lock: decision.lock };
  }
  if (!installed) {
    say(`! delivery tracking: not switched on, delivery-monitor is not installed in ${skillDir}`);
    return { ok: false, lock: null };
  }
  // Versions that had this file commit and push the whole telemetry folder from their hooks. An update can leave one in place
  // when it holds local changes.
  const pushes = existsSync(join(cwd, skillDir, "scripts", "lib", "sync.mjs"));
  if (pushes) {
    say(`! delivery tracking: hooks not changed, the installed delivery-monitor is an older version that commits and pushes .agents/telemetry; update it first: ${UPDATE}`);
    return { ok: asked !== "on", lock: null };
  }
  for (const name of before.wiredIn.length ? before.wiredIn : [SETTINGS[0]]) {
    const failed = hookInstaller(...localFlag(name));
    if (failed) {
      say(`! delivery tracking: not wired (${failed}); to try again: ${COMMAND} on`);
      return { ok: false, lock: null };
    }
  }
  say(`delivery tracking: on (writes cost and step records to .agents/telemetry/delivery; to switch off: ${COMMAND} off)`);
  if (telemetryRemote(cwd)) say("delivery tracking: the monitor no longer commits or pushes .agents/telemetry; another telemetry tool that is switched on still can");
  return { ok: true, lock: decision.lock };
}
