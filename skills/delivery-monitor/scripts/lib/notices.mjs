// STDLIB ONLY. The store of cost notices: one small file per notice and one empty file per listener told, made with exclusive
// create, so of parallel hooks only one makes the notice and only one speaks. Local state of this computer, ignored by git
// (`.pending-*`), not evidence: the report compares the shared records itself. The files stay, so a resumed agent does not warn again.
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalBudgetItem } from './budget.mjs';
import { deliveryDir, nowIso, sha256 } from './paths.mjs';

const VERSION = 1, PREFIX = '.pending-notice-', STATUS_DAYS = 7;
const pathOf = (repo, id) => join(deliveryDir(repo), `${PREFIX}${sha256(id)}.json`);
const markOf = (repo, id, listener) => join(deliveryDir(repo), `${PREFIX}${sha256(id)}.${listener}`);
/** The file appears whole or not at all: it is written aside and linked into place. True for the one caller that made it. */
function createWhole(path, text) {
  const aside = `${path}.${process.pid}.tmp`;
  try { writeFileSync(aside, text); linkSync(aside, path); return true; } catch (e) { if (e.code === 'EEXIST') return false; throw e; } finally { rmSync(aside, { force: true }); }
}
function readNotices(repo) {
  const dir = deliveryDir(repo), out = [];
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir).filter((n) => n.startsWith(PREFIX) && n.endsWith('.json')).sort()) {
    try { const n = JSON.parse(readFileSync(join(dir, f), 'utf8')); if (n?.v === VERSION) out.push(n); } catch { /* not one of ours */ }
  }
  return out;
}

export const hasNotice = (repo, id) => existsSync(pathOf(repo, id));
/** `notice`: {id, kind: 'run'|'task'|'main', session, cost_usd, minimum, limit_usd, …}. False when it was made before. */
export function addNotice(repo, notice, { now = Date.now() } = {}) {
  mkdirSync(deliveryDir(repo), { recursive: true });
  return createWhole(pathOf(repo, notice.id), JSON.stringify({ v: VERSION, at: nowIso(now), ...notice }));
}
/** The id of a task's notice: the one it already has, also under an id it had before a rename, else a new one. */
export function taskNoticeId(repo, run, item) {
  const id = `task:${run.run}:${item.item_id}`;
  if (hasNotice(repo, id)) return id;
  return readNotices(repo).find((n) => n.kind === 'task' && n.run === run.run && canonicalBudgetItem(run, n.item_id) === item.item_id)?.id ?? id;
}
/** The notices of a session that `listener` ('session' or 'user') was not told; from now on it was. One whose mark cannot be
 * written is left out: it stays open, and `status` shows it. */
export function takeNotices(repo, session, listener) {
  const claim = (n) => { try { writeFileSync(markOf(repo, n.id, listener), '', { flag: 'wx' }); return true; } catch { return false; } };
  return readNotices(repo).filter((n) => n.session === session && claim(n));
}
/** The notices of the last 7 days that neither the session nor the user was told. */
export function openNotices(repo, { now = Date.now() } = {}) {
  return readNotices(repo).filter((n) => Date.parse(n.at) >= now - STATUS_DAYS * 86_400_000 && !['session', 'user'].some((l) => existsSync(markOf(repo, n.id, l))));
}
