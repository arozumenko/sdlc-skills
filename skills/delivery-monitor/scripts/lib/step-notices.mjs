// STDLIB ONLY. When a step makes a cost notice: an agent at a tool call and at its stop, a main-session segment at each turn.
// Measures and records only; no decision about a call is made here. The caller keeps each function in its own error boundary.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { budgetProfile, overLimit, stepLimits } from './budget.mjs';
import { costOf, loadPricesChecked } from './cost.mjs';
import { addNotice, dropNotice, hasNotice, noticeText, stepBudgetMode, taskNoticeId } from './notices.mjs';
import { loadRunsChecked } from './attribution.mjs';
import { deliveryDir, sessionPath, sha256 } from './paths.mjs';
import { incrementalUsage } from './transcript-usage.mjs';

const tokensOf = (usage) => Object.values(usage).reduce((n, u) => n + Object.values(u).reduce((a, b) => a + b, 0), 0);
/** The dollars of the models that have a price; `minimum` when one has none or the price table is damaged. */
function priced(repo, usage) {
  const { prices, problem } = loadPricesChecked(repo), c = costOf(usage, prices);
  return { cost_usd: c.cost_usd, minimum: Boolean(problem) || c.unpriced.length > 0, tokens: tokensOf(usage) };
}
/** Whether steps are warned about at all; an invalid setting throws. */
export const noticesOn = (repo) => stepBudgetMode(budgetProfile(repo)) === 'warn';
const cursorPath = (repo, session, agent) => join(deliveryDir(repo), `.pending-step-${sha256(`claude:${session}:${agent}`)}.json`);

/** A planned task over its range, whoever recorded the crossing. The notice made now, or null. */
export function noticeTask(repo, { run, item, cost, profile, session, agent = null, now }) {
  const limit_usd = item.estimate.high * profile.budgetSoftMultiplier;
  if (!overLimit(cost, limit_usd)) return null;
  const n = { id: taskNoticeId(repo, run, item), kind: 'task', session, agent_id: agent, run: run.run, item_id: item.item_id, ref: item.ref, cost_usd: cost, minimum: false, limit_usd, high_usd: item.estimate.high };
  return addNotice(repo, n, { now }) ? n : null;
}
function plansUnreadable(repo, session) {
  let plan; try { ({ plan } = JSON.parse(readFileSync(sessionPath(repo, 'claude', session), 'utf8'))); } catch { return false; }
  if (typeof plan !== 'string') return false;
  try { loadRunsChecked(repo); return false; } catch { return true; }
}
/** Makes the notice of a cost over its limit; true when it was made now. A `final` cost under it with an unknown part is noted as not
 * comparable, until the known part crosses after all. */
function settle(repo, n, { now, final }) {
  const open = `unpriced:${n.id}`;
  if (!overLimit(n.cost_usd, n.limit_usd)) { if (final && n.minimum) addNotice(repo, { ...n, id: open, kind: 'unpriced', of: n.kind }, { now }); return false; }
  const made = addNotice(repo, n, { now }); dropNotice(repo, open);
  return made;
}
/** Any other agent run against the default limit. `usage`: the whole run, known at its stop; without it, what the transcript
 * gained since the last call is read. Once there is a notice the agent is not measured again. Nothing is compared when the
 * session is on a plan and the plans cannot be read: the range of a task may apply instead. The caller at a tool call knows
 * that from the failed check; at the stop it is asked here. */
export function noticeRun(repo, { session, agent, role, path, usage = null, now }) {
  const id = `run:${agent}`, stopped = usage !== null;
  if (stopped) rmSync(cursorPath(repo, session, agent), { force: true });
  if (hasNotice(repo, id) || (stopped && plansUnreadable(repo, session))) return null;
  if (!stopped) {
    const file = cursorPath(repo, session, agent); let cursor;
    try { cursor = JSON.parse(readFileSync(file, 'utf8')) ?? {}; } catch { cursor = {}; /* first call, or a file cut short: read from the start */ }
    ({ cursor, usage } = incrementalUsage(path, cursor));
    const tmp = `${file}.${process.pid}.tmp`;
    try { writeFileSync(tmp, JSON.stringify(cursor)); renameSync(tmp, file); } catch (e) { rmSync(tmp, { force: true }); throw e; }
  }
  const n = { id, kind: 'run', session, agent_id: agent, role, ...priced(repo, usage), limit_usd: stepLimits(budgetProfile(repo)).dispatchUsd };
  return settle(repo, n, { now, final: stopped }) ? n : null;
}
/** One segment of the main session: `usage` is its total so far. */
export function noticeMain(repo, { session, key, plan, usage, now }) {
  const n = { id: `main:${key}`, kind: 'main', session, plan, ...priced(repo, usage), limit_usd: stepLimits(budgetProfile(repo)).sessionUsd };
  settle(repo, n, { now, final: true });
}
const lines = (list) => list.map((n) => `- ${noticeText(n)}`).join('\n');
export const agentText = (n) => `Cost warning from the delivery monitor: ${noticeText(n)}. Your work goes on; nothing is stopped. Mention this in your final report.`;
export const sessionText = (list) => `Cost warning from the delivery monitor. Nothing is stopped; take it into account when you plan the next steps. The user is told separately:\n${lines(list)}`;
export const userText = (list) => `Cost warning (work was not stopped):\n${lines(list)}`;
