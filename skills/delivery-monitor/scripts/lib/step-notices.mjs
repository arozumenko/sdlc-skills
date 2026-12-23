// STDLIB ONLY. Which step gets a cost notice, and its words. A planned task is compared with its range, for all its runs together;
// any other agent run and each main-session segment with a default limit. No decision about a call is made here, and the hooks
// keep each call in its own error boundary.
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { budgetProfile, overLimit, stepBudgetMode, stepLimits } from './budget.mjs';
import { costOf, loadPricesChecked } from './cost.mjs';
import { readDispatches, reduce } from './dispatches.mjs';
import { addNotice, hasNotice, taskNoticeId } from './notices.mjs';
import { deliveryDir, sha256 } from './paths.mjs';
import { incrementalUsage } from './transcript-usage.mjs';

export const noticesOn = (repo) => stepBudgetMode(budgetProfile(repo)) === 'warn';

/** Makes the notice when its cost is over its limit. Returns it when it was made now, else null. */
const noticeOver = (repo, notice, now) => (overLimit(notice.cost_usd, notice.limit_usd) && addNotice(repo, notice, { now }) ? notice : null);
/** The dollars of the models that have a price; `minimum` when a model has none or the price table is damaged. */
function priced(repo, usage) {
  const { prices, problem } = loadPricesChecked(repo), { cost_usd, unpriced } = costOf(usage, prices);
  return { cost_usd, minimum: Boolean(problem) || unpriced.length > 0 };
}

/** A planned task over its range, whoever recorded the crossing. `task`: {run, item, cost, profile}. */
export function noticeTask(repo, { task: { run, item, cost, profile }, session, agent = null, now }) {
  const limit_usd = item.estimate.high * profile.budgetSoftMultiplier;
  if (!overLimit(cost, limit_usd)) return null;
  return noticeOver(repo, { id: taskNoticeId(repo, run, item), kind: 'task', session, agent_id: agent, run: run.run, item_id: item.item_id, ref: item.ref,
    cost_usd: cost, minimum: false, limit_usd, high_usd: item.estimate.high }, now);
}
/** An agent at a tool call or at its stop: its planned task when it has one, else this run. `usage()` gives the run's usage so far;
 * it is not asked for again once the run has its notice. */
export function noticeAgent(repo, { task, session, agent, role, usage, now }) {
  if (task) return noticeTask(repo, { task, session, agent, now });
  const id = `run:${agent}`;
  if (hasNotice(repo, id)) return null;
  return noticeOver(repo, { id, kind: 'run', session, agent_id: agent, role, ...priced(repo, usage()), limit_usd: stepLimits(budgetProfile(repo)).dispatchUsd }, now);
}
/** A main-session segment, from its stored records. */
export function noticeMain(repo, { session, key, plan, now }) {
  const id = `main:${key}`;
  if (hasNotice(repo, id)) return;
  const usage = reduce(readDispatches(repo, { key })).get(key)?.usage ?? {};
  noticeOver(repo, { id, kind: 'main', session, plan, ...priced(repo, usage), limit_usd: stepLimits(budgetProfile(repo)).sessionUsd }, now);
}

/** Where a running agent's transcript was read up to; of no use once the agent has stopped. */
export const runCursorPath = (repo, session, agent) => join(deliveryDir(repo), `.pending-step-${sha256(`claude:${session}:${agent}`)}.json`);
/** The usage of a running agent so far, reading only what its transcript gained since the last call. */
export function runningUsage(repo, { session, agent, path }) {
  const file = runCursorPath(repo, session, agent), aside = `${file}.${process.pid}.tmp`;
  let before = {}; try { before = JSON.parse(readFileSync(file, 'utf8')) ?? {}; } catch { /* the first call: read from the start */ }
  const { cursor, usage } = incrementalUsage(path, before);
  try { writeFileSync(aside, JSON.stringify(cursor)); renameSync(aside, file); } finally { rmSync(aside, { force: true }); }
  return usage;
}

const usd = (n) => `USD ${n.toFixed(2)}`;
export function noticeText(n) {
  const cost = n.minimum ? `at least ${usd(n.cost_usd)} (a model has no price)` : usd(n.cost_usd);
  if (n.kind === 'main') return `main session, on ${n.plan ? `plan ${n.plan}` : 'no plan'}: cost ${cost}, limit ${usd(n.limit_usd)}`;
  if (n.kind === 'run') return `${n.role ?? 'unnamed'} agent ${n.agent_id}: this run cost ${cost}, limit ${usd(n.limit_usd)}`;
  const warning = n.high_usd === n.limit_usd ? '' : `warning set at ${usd(n.limit_usd)}, `;
  return `task ${n.ref} of ${n.run}: all its runs together cost ${cost}, ${warning}planned up to ${usd(n.high_usd)}`;
}
const lines = (list) => list.map((n) => `- ${noticeText(n)}`).join('\n');
export const agentText = (n) => `Cost warning from the delivery monitor: ${noticeText(n)}. Your work goes on; nothing is stopped. Mention this in your final report.`;
export const sessionText = (list) => `Cost warning from the delivery monitor. Nothing is stopped; take it into account when you plan the next steps. The user is told separately:\n${lines(list)}`;
export const userText = (list) => `Cost warning (work was not stopped):\n${lines(list)}`;
