// STDLIB ONLY. Human and agent time for EPAM Level 4 requirement R3 ("human involvement under 30% of effort"), summed at report
// time from the step records. Reads only: it writes nothing and reads no transcript.
//
// Inputs, all from the dispatch store: on each main-session segment `claude:<session>:main.<8hex|unbound>`, `human` (one
// [prev, t] pair per human message or command, prev = the record before it) and `agent` (assistant stretches, gap at most 300 s);
// on each sub-agent `claude:<session>:<agent>` and Codex run `codex:<thread>:<launch|none>`, its [started_at, last_at].
//   human time at cap c: each [prev, t] becomes [max(prev, t − c), t] (a long pause counts as at most c of reading and typing).
//   Every interval is clipped to [since, until): a session spanning a period boundary is split, not selected by its start.
//   human_s and agent_clock_s: intervals merged on the clock across all sessions, so parallel sessions and a duplicated interval
//   never count twice. agent_hours_s: each step's own time merged, then added up over steps (parallel agents add up).
//   share at cap c = human ÷ (human + agent clock); "no data" when there is agent time but no human event (a transcript with no
//   human marker must never read as 0% human). human_events: distinct times t of human messages or commands in the period.
// Ownership follows cost (`stepOwnership`, the mapping `assess` uses): a main segment → its plan; a sub-agent → the tasks
// `taskCosts` gives its cost to, each 1/n of its hours when n tasks share it (as cost is split), its span on each task's clock;
// a sub-agent with a plan and no task → the plan; a Codex run → its launch's plan and task. Unbound segments, `codex:*:none` and
// sub-agents with no plan count in the period and in no plan (`outside_plans`).
import { attributeSpend, loadRunsChecked } from './attribution.mjs';
import { NO_DATA, checkedPeriod, stepKind, stepOwnership } from './assess.mjs';
import { readDispatches, reduce } from './dispatches.mjs';
import { resolveObservations } from './events.mjs';
import { spendReport } from './spend.mjs';
import { taskCosts } from './task-costs.mjs';

export const CAPS = [120, 300, 900];
export const HEADLINE_CAP = 300;
export const EFFORT_METHOD = 'human time = each human message\'s gap since the previous record, capped at 120, 300 (headline) or 900 s; '
  + 'agent time = main-session assistant stretches (gap ≤ 300 s) plus each sub-agent\'s and Codex run\'s start to end; '
  + 'every interval clipped to [since, until); human and agent clock time merged on the clock across sessions (parallel sessions count once); '
  + 'agent hours = each step\'s own time added up over steps (parallel agents add up); share = human ÷ (human + agent clock); '
  + 'per plan, time follows cost: a main segment → its plan, a sub-agent → the tasks its cost goes to (1/n of its hours each when shared), '
  + 'a Codex run → its launch\'s task; unbound segments and unlinked Codex runs count in the period only; recorded as time intervals only, never a person';

/** [a, b] in ms clipped to [lo, hi); null when nothing is left. */
const clip = ([a, b], lo, hi) => { const x = Math.max(a, lo), y = Math.min(b, hi); return y > x ? [x, y] : null; };
/** Intervals merged on the clock: overlapping or touching intervals become one, so a duplicate adds nothing. */
function union(list) {
  const out = [];
  for (const [a, b] of [...list].sort((p, q) => p[0] - q[0] || p[1] - q[1])) {
    const last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b); else out.push([a, b]);
  }
  return out;
}
const seconds = (list) => union(list).reduce((n, [a, b]) => n + (b - a), 0) / 1000;
export const NO_HUMAN_EVENTS = 'no human events recorded in the period';
/** The human share, or "no data" with its reason: no time at all, or agent time with no human event behind it. */
const shareOf = (h, a, events) => (events === 0 ? NO_DATA : h + a > 0 ? h / (h + a) : NO_DATA);
const shareReason = (h, a, events) => (h + a <= 0 ? 'no human or agent time recorded in the period' : events === 0 ? NO_HUMAN_EVENTS : null);
/** Appends `xs` to `list` one by one: a spread of a very large array overflows the call stack. */
const append = (list, xs) => { for (const x of xs) list.push(x); };
const pairs = (v) => (Array.isArray(v) ? v.map(([a, b]) => [Date.parse(a), Date.parse(b)]).filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && a <= b) : []);

/** `{ period, shares: {120, 300, 900}, share_reason, human_events, human_s, human_s_by_cap, agent_clock_s, agent_hours_s, by_plan,
 * outside_plans, steps_without_span, method }`. `share_reason` says why the shares are "no data" (null when they are figures). `human_s` and each plan's `human_s` are at cap 300. `by_plan`: run id → `{ human_s, agent_clock_s,
 * agent_hours_s, share, items: [{ item_id, ref, agent_clock_s, agent_hours_s }] }`; plans' clock times are each merged on their own
 * and do not add up to the period's. When prices or attribution cannot be read, `by_plan` is null with `by_plan_unavailable`. */
export function effortRollup(repo, { since = null, until = null } = {}) {
  const period = checkedPeriod(since, until);
  const lo = period.since ? Date.parse(period.since) : -Infinity, hi = period.until ? Date.parse(period.until) : Infinity;
  const stored = reduce(readDispatches(repo));
  let owner = null, by_plan_unavailable = null;
  try {
    const resolved = resolveObservations(repo), doc = attributeSpend(repo, spendReport(repo));
    owner = stepOwnership({ runs: loadRunsChecked(repo).runs, resolved, doc, tc: taskCosts(repo, { resolved, enriched: doc }) }).owner;
  } catch (e) {
    if (e.code !== 'PRICES-INVALID' && e.code !== 'ATTRIBUTION-UNAVAILABLE') throw e;
    by_plan_unavailable = String(e.message).split('\n')[0];
  }
  const human = Object.fromEntries(CAPS.map((c) => [c, []])), clock = [];
  let hours = 0, withoutSpan = 0;
  // Human events by their time, so an interval stored twice (a re-read, a second snapshot) is one event.
  const events = new Set(), plans = new Map(), outside = { human: [], clock: [], hours: 0, events: new Set() };
  const plan = (run) => { if (!plans.has(run)) plans.set(run, { human: [], clock: [], hours: 0, events: new Set(), items: new Map() }); return plans.get(run); };
  for (const [key, s] of stored) {
    const kind = stepKind(key);
    let agent;
    if (kind === 'main') agent = union(pairs(s.agent).map((iv) => clip(iv, lo, hi)).filter(Boolean));
    else {
      const a = Date.parse(s.started_at ?? ''), b = Date.parse(s.last_at ?? '');
      if (!Number.isFinite(a) || !Number.isFinite(b) || a > b) { withoutSpan++; continue; }
      const c = clip([a, b], lo, hi); agent = c ? [c] : [];
    }
    const own = seconds(agent), humanPairs = pairs(s.human);
    // A human event is counted by its time t; its first message pairs with itself and adds an event but no time.
    const times = humanPairs.filter(([, t]) => t >= lo && t < hi).map(([, t]) => t);
    const capped = Object.fromEntries(CAPS.map((c) => [c, humanPairs.map(([p, t]) => clip([Math.max(p, t - c * 1000), t], lo, hi)).filter(Boolean)]));
    if (!agent.length && !capped[CAPS.at(-1)].length && !times.length) continue; // the widest cap holds every narrower one
    for (const c of CAPS) append(human[c], capped[c]);
    append(clock, agent); hours += own; for (const t of times) events.add(t);
    if (!owner) continue;
    const o = owner(key, s), headline = capped[HEADLINE_CAP];
    const into = (bucket) => { append(bucket.clock, agent); append(bucket.human, headline); for (const t of times) bucket.events.add(t); };
    if (o.items.length) {
      const n = o.items.length;
      for (const run of new Set(o.items.map((i) => i.plan))) into(plan(run));
      for (const i of o.items) {
        const p = plan(i.plan); p.hours += own / n;
        if (!p.items.has(i.item_id)) p.items.set(i.item_id, { item_id: i.item_id, ref: i.ref, clock: [], hours: 0 });
        const it = p.items.get(i.item_id); append(it.clock, agent); it.hours += own / n;
      }
    } else if (o.plan) { const p = plan(o.plan); into(p); p.hours += own; }
    else { into(outside); outside.hours += own; }
  }
  const agent_clock_s = seconds(clock), human_s_by_cap = Object.fromEntries(CAPS.map((c) => [c, seconds(human[c])]));
  const by_plan = owner ? Object.fromEntries([...plans.keys()].sort().map((run) => {
    const p = plans.get(run), h = seconds(p.human), a = seconds(p.clock);
    return [run, { human_s: h, human_events: p.events.size, agent_clock_s: a, agent_hours_s: p.hours, share: shareOf(h, a, p.events.size), share_reason: shareReason(h, a, p.events.size),
      items: [...p.items.values()].sort((x, y) => (x.item_id < y.item_id ? -1 : x.item_id > y.item_id ? 1 : 0)).map((it) => ({ item_id: it.item_id, ref: it.ref, agent_clock_s: seconds(it.clock), agent_hours_s: it.hours })) }];
  })) : null;
  return {
    period, shares: Object.fromEntries(CAPS.map((c) => [c, shareOf(human_s_by_cap[c], agent_clock_s, events.size)])),
    share_reason: shareReason(human_s_by_cap[HEADLINE_CAP], agent_clock_s, events.size), human_events: events.size,
    human_s: human_s_by_cap[HEADLINE_CAP], human_s_by_cap, agent_clock_s, agent_hours_s: hours,
    by_plan, ...(by_plan_unavailable ? { by_plan_unavailable } : {}),
    outside_plans: owner ? { human_s: seconds(outside.human), human_events: outside.events.size, agent_clock_s: seconds(outside.clock), agent_hours_s: outside.hours } : null,
    steps_without_span: withoutSpan, method: EFFORT_METHOD,
  };
}
