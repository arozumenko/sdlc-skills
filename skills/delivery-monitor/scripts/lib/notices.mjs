// STDLIB ONLY. Cost notices: a step passed its limit, work goes on, and the agent, the orchestrating session and the user are told
// once each. One small file per notice and one empty file per listener told, made with exclusive create, so of parallel hooks
// only one makes the notice and only one speaks. Local state of this computer, ignored by git (`.pending-*`), not evidence:
// the report compares the shared records itself. The files stay, so a resumed agent does not warn again.
import { existsSync, mkdirSync, readFileSync, linkSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalBudgetItem } from './budget.mjs';
import { deliveryDir, nowIso, sha256 } from './paths.mjs';

export const STEP_BUDGET_MODES = ['warn', 'off'];
/** The profile problem with a stepBudget value, or null (used by `profile set`). */
export const stepBudgetProblem = (v) => (STEP_BUDGET_MODES.includes(v) ? null : `profile.stepBudget must be one of ${STEP_BUDGET_MODES.map((m) => `"${m}"`).join(', ')}`);
export function stepBudgetMode(profile) {
  const v = profile?.stepBudget ?? 'warn', bad = stepBudgetProblem(v);
  if (bad) throw new Error(bad);
  return v;
}

const PREFIX = '.pending-notice-', STATUS_DAYS = 7;
const pathOf = (repo, id) => join(deliveryDir(repo), `${PREFIX}${sha256(id)}.json`);
const markOf = (repo, id, listener) => join(deliveryDir(repo), `${PREFIX}${sha256(id)}.${listener}`);
/** True for the one caller that made the file. A file with content appears whole or not at all, by a link from a temporary one;
 * where the file system has no links it is written in place. */
function create(path, text) {
  const once = (make) => { try { make(); return true; } catch (e) { if (e.code === 'EEXIST') return false; throw e; } };
  const direct = () => once(() => writeFileSync(path, text, { flag: 'wx' }));
  if (!text) return direct();
  const tmp = `${path}.${process.pid}.tmp`;
  try { writeFileSync(tmp, text); return once(() => linkSync(tmp, path)); }
  catch (e) { if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(e.code)) throw e; return direct(); }
  finally { rmSync(tmp, { force: true }); }
}
const KINDS = ['run', 'task', 'main', 'unpriced'];
/** A notice counts only when it can be shown: nobody is marked as told about one that cannot. */
const isNotice = (n) => { try { return typeof n.id === 'string' && KINDS.includes(n.kind) && Boolean(noticeText(n)); } catch { return false; } };
/** Every notice that can be read and shown; a damaged one is passed over, so it cannot take the others with it. */
function readNotices(repo) {
  const dir = deliveryDir(repo), out = [];
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir).filter((n) => n.startsWith(PREFIX) && n.endsWith('.json')).sort()) {
    try { const n = JSON.parse(readFileSync(join(dir, f), 'utf8')); if (isNotice(n)) out.push(n); } catch { /* not readable */ }
  }
  return out;
}

/** A damaged file does not count, so the step gets its notice again. */
export const hasNotice = (repo, id) => { try { return isNotice(JSON.parse(readFileSync(pathOf(repo, id), 'utf8'))); } catch { return false; } };
/** `n`: {id, kind: 'run'|'task'|'main'|'unpriced', session, cost_usd, minimum, tokens, limit_usd, …}. False when it was made before. */
export function addNotice(repo, n, { now = Date.now() } = {}) {
  mkdirSync(deliveryDir(repo), { recursive: true });
  if (existsSync(pathOf(repo, n.id)) && !hasNotice(repo, n.id)) dropNotice(repo, n.id);
  return create(pathOf(repo, n.id), JSON.stringify({ v: 1, at: nowIso(now), ...n }));
}
export const dropNotice = (repo, id) => rmSync(pathOf(repo, id), { force: true });
/** The id of a task's notice: the one it already has, also under an id it had before a rename, else a new one. */
export function taskNoticeId(repo, run, item) {
  const id = `task:${run.run}:${item.item_id}`;
  if (hasNotice(repo, id)) return id;
  return readNotices(repo).find((n) => n.kind === 'task' && n.run === run.run && canonicalBudgetItem(run, n.item_id) === item.item_id)?.id ?? id;
}
/** True once per notice for the running agent, also when a damaged notice is made again. */
export const tellAgent = (repo, id) => create(markOf(repo, id, 'agent'), '');
/** The notices of a session that `listener` ('session' or 'user') was not told; from now on it was. */
export function takeNotices(repo, session, listener) {
  return readNotices(repo).filter((n) => n.session === session && n.kind !== 'unpriced' && create(markOf(repo, n.id, listener), ''));
}
/** What `status` shows: notices of the last 7 days that neither the session nor the user was told, and runs that could not be compared. */
export function openNotices(repo, { now = Date.now() } = {}) {
  return readNotices(repo).filter((n) => Date.parse(n.at) >= now - STATUS_DAYS * 86_400_000 && !['session', 'user'].some((l) => existsSync(markOf(repo, n.id, l))));
}

const usd = (n) => `USD ${n.toFixed(2)}`;
export function noticeText(n) {
  const cost = n.minimum ? `at least ${usd(n.cost_usd)} (a model has no price)` : usd(n.cost_usd), about = n.of ?? n.kind;
  if (about === 'task') return `task ${n.ref} of ${n.run}: all its runs together cost ${cost}, ${n.high_usd === undefined || n.high_usd === n.limit_usd ? '' : `warning set at ${usd(n.limit_usd)}, `}planned up to ${usd(n.high_usd ?? n.limit_usd)}`;
  if (about === 'main') return `main session, on ${n.plan ? `plan ${n.plan}` : 'no plan'}: cost ${cost}, limit ${usd(n.limit_usd)}`;
  return `${n.role ?? 'unnamed'} agent ${n.agent_id}: this run cost ${cost}, limit ${usd(n.limit_usd)}`;
}
