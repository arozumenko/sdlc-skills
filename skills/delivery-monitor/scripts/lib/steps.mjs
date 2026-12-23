// STDLIB ONLY. The recorded steps of a period with their cost, tokens, owner in a plan and budget limit. Reads only.
//
// A step is one key of the dispatch store: a sub-agent `claude:<session>:<agent>`, a main-session segment
// `claude:<session>:main.<8hex|unbound>`, or a Codex run `codex:<thread>:<launch tool_use_id | none>`. It is in the period its start is in.
import { readFileSync } from 'node:fs';
import { attributeSpend, loadRunsChecked } from './attribution.mjs';
import { BUDGET_EVENTS, budgetedItem, overLimit, stepLimits } from './budget.mjs';
import { launchToolOf } from './codex-import.mjs';
import { costOf, loadPricesChecked } from './cost.mjs';
import { isMainKey, readDispatches, reduce } from './dispatches.mjs';
import { resolveObservations } from './events.mjs';
import { cliError, profilePath, sha256 } from './paths.mjs';
import { spendReport } from './spend.mjs';
import { underCurrentIds } from './renames.mjs';
import { taskCosts } from './task-costs.mjs';

export const NO_DATA = 'no data';
export const HOUSEKEEPING_TYPES = ['chore', 'docs', 'ci'];
export const HOUSEKEEPING_TYPE = /^[a-z][a-z0-9-]*$/i;
/** The default types plus a project's own (`housekeepingTypes` in profile.json), each once, lower-cased. */
export function housekeepingTypes(prof) {
  const extra = prof?.housekeepingTypes ?? [];
  if (!Array.isArray(extra) || !extra.every((t) => typeof t === 'string' && HOUSEKEEPING_TYPE.test(t))) throw cliError('USAGE', 'profile.json: housekeepingTypes must be an array of words (letters, digits, -)');
  return [...new Set([...HOUSEKEEPING_TYPES, ...extra].map((t) => t.toLowerCase()))];
}
const COUNTERS = ['input', 'output', 'cache_write', 'cache_write_1h', 'cache_read'];
const HEURISTIC = new Set(['branch-only', 'branch-plan', 'brief-only', 'brief-plan']);
const round = (n) => Math.round(n * 1e6) / 1e6;

export function checkedPeriod(since, until) {
  for (const [name, v] of Object.entries({ since, until })) if (v != null && !Number.isFinite(Date.parse(v))) throw cliError('USAGE', `${name} must be an ISO date`);
  if (since && until && Date.parse(since) >= Date.parse(until)) throw cliError('USAGE', 'since must precede until');
  return { since: since ? new Date(since).toISOString() : null, until: until ? new Date(until).toISOString() : null };
}
/** A start inside [since, until); a step with no start counts only when there is no window (the `spend` rule). */
const within = (p, at) => (at ? (!p.since || Date.parse(at) >= Date.parse(p.since)) && (!p.until || Date.parse(at) < Date.parse(p.until)) : !p.since && !p.until);
const tokensOf = (usage) => Object.values(usage ?? {}).reduce((n, u) => n + COUNTERS.reduce((m, k) => m + (u?.[k] ?? 0), 0), 0);
const modelsOf = (usage) => Object.entries(usage ?? {}).filter(([, u]) => COUNTERS.some((k) => (u?.[k] ?? 0) > 0)).map(([m]) => m).sort();
export function readProfile(repo) {
  try { return JSON.parse(readFileSync(profilePath(repo), 'utf8')) ?? {}; } catch (e) { if (e.code === 'ENOENT') return {}; throw cliError('USAGE', `profile.json unreadable (${e.code ?? e.message})`); }
}


export const stepKind = (key) => (isMainKey(key) ? 'main' : key.startsWith('codex:') ? 'codex' : 'sub-agent');
/** Who owns a stored step, the way its cost goes. A main segment: the plan whose run id hashes to its 8 hex (none for
 * `main.unbound`). A sub-agent: the tasks `taskCosts` gives its cost to (`items`), and its plan (attribution's, a heuristic
 * plan-level guess left out). A Codex run: the plan of the launch whose tool_use_id its key names, and the launch's task when the
 * launch named one (none for `codex:*:none`). `effort.mjs` uses the same owner, so time follows cost. */
export function stepOwnership({ runs, resolved, doc, tc }) {
  const byRun = new Map(runs.map((r) => [r.run, r])), byHex = new Map(runs.map((r) => [sha256(r.run).slice(0, 8), r]));
  const itemOf = (plan, id) => byRun.get(plan)?.items.find((i) => i.item_id === id) ?? null;
  const spendKey = new Map(doc.keys.map((k) => [k.dispatch_key, k])), tcKey = new Map(tc.keys.map((k) => [k.dispatch_key, k]));
  const launches = new Map();
  const now = new Map(runs.map((r) => [r.run, underCurrentIds(r, resolved.active.filter((o) => o.plan === r.run && launchToolOf(o)))]));
  for (const o of [...resolved.active.filter((x) => launchToolOf(x) && !now.has(x.plan)), ...[...now.values()].flat()]) launches.set(launchToolOf(o), o);
  const owner = (key, s) => {
    const kind = stepKind(key), out = { plan: null, item: null, items: [] };
    if (kind === 'sub-agent') {
      const k = tcKey.get(key), d = spendKey.get(key)?.attribution;
      const plans = (d && HEURISTIC.has(d.evidence) ? (k?.plans ?? []).filter((p) => p !== d.plan) : k?.plans ?? []).filter((p) => byRun.has(p));
      out.items = (k?.owners ?? []).map((tk) => { const [plan, item_id] = tk.split('\u0000'); return { plan, item_id, ref: itemOf(plan, item_id)?.ref ?? null }; });
      out.plan = plans[0] ?? out.items[0]?.plan ?? null;
      out.item = out.items.length === 1 ? out.items[0].ref : null;
    } else if (kind === 'main') {
      const run = byHex.get(String(s.agent_id).slice('main.'.length)) ?? null;
      out.plan = run?.run ?? null;
    } else {
      const launch = s.agent_id !== 'none' ? launches.get(s.agent_id) ?? null : null, run = launch ? byRun.get(launch.plan) : null;
      out.plan = run?.run ?? null;
      if (run && launch.level === 'task' && launch.item_id) { out.item = launch.ref; out.items = [{ plan: run.run, item_id: launch.item_id, ref: launch.ref }]; }
    }
    return out;
  };
  return { byRun, itemOf, spendKey, tcKey, launches, owner };
}

/** `{ period, steps, no_start, only_in_events, unread, limits }`. A step: kind, key, role, models, tokens, cost_usd, `traced` (model, tokens and cost are all
 * recorded), its plan and tasks, the limit it ran under and whether it crossed it. `no_start`: steps left out because no start is
 * recorded. `only_in_events`: steps that ended in the events and have no record of their own, so not in `steps`. `unread`: lines that cannot be read, and the keys of agent stops of the period that left no record. `limits`: the steps under a plan task's range (the budget guard checks those), and under the profile's defaults, which are
 * only compared here. Throws PRICES-INVALID or ATTRIBUTION-UNAVAILABLE as `taskCosts` does, and USAGE for a limit that is not a positive number. */
export function periodSteps(repo, { since = null, until = null } = {}) {
  const period = checkedPeriod(since, until), prices = loadPricesChecked(repo).prices;
  const resolved = resolveObservations(repo), raw = readDispatches(repo), stored = reduce(raw);
  const doc = attributeSpend(repo, spendReport(repo)), tc = taskCosts(repo, { resolved, enriched: doc }), { runs } = loadRunsChecked(repo);
  let limits; try { limits = stepLimits(readProfile(repo)); } catch (e) { throw e.exit ? e : cliError('USAGE', `profile.json: ${e.message} (must be a positive number of USD)`); }
  const own = stepOwnership({ runs, resolved, doc, tc }), { itemOf, spendKey, tcKey } = own;
  const crossedKeys = new Set(resolved.active.filter((o) => BUDGET_EVENTS.includes(o.event)).map((o) => o.source_record_id));
  const steps = [];
  let noStart = 0;
  for (const [key, s] of stored) {
    if (!within(period, s.started_at)) { if (!s.started_at) noStart++; continue; }
    const kind = stepKind(key);
    const priced = costOf(s.usage, prices), sp = spendKey.get(key), models = modelsOf(s.usage), tokens = tokensOf(s.usage);
    const cost_usd = round(sp?.usd ?? priced.cost_usd), unpriced_models = priced.unpriced;
    const traced = models.length > 0 && tokens > 0 && !unpriced_models.length && !sp?.unpriced;
    const step = { kind, key, role: s.agent_type ?? null, phase: s.stage ?? 'other', models, cost_usd, unpriced_models, tokens, torn: s.torn, started_at: s.started_at, last_at: s.last_at,
      ...own.owner(key, s), traced, limit: null, crossed: false };
    if (kind === 'sub-agent') {
      const k = tcKey.get(key);
      const ranged = step.items.length > 0 && k.budget_eligible !== false && step.items.map((i) => itemOf(i.plan, i.item_id)).every(budgetedItem);
      if (ranged) {
        step.limit = { kind: 'plan-range', items: step.items.map((i) => ({ ...i, high_usd: itemOf(i.plan, i.item_id).estimate.high })) };
        step.crossed = crossedKeys.has(key);
      } else { step.limit = { kind: 'default-dispatch', usd: limits.dispatchUsd }; step.crossed = overLimit(cost_usd, limits.dispatchUsd); }
    } else if (kind === 'main') {
      step.limit = { kind: 'default-session', usd: limits.sessionUsd }; step.crossed = overLimit(cost_usd, limits.sessionUsd);
    } else {
      step.limit = { kind: 'default-dispatch', usd: limits.dispatchUsd }; step.crossed = overLimit(cost_usd, limits.dispatchUsd);
    }
    steps.push(step);
  }
  const startOf = (s) => (s.started_at ? Date.parse(s.started_at) : -Infinity); // a step with no start appears only with no window
  steps.sort((a, b) => (startOf(a) - startOf(b)) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const bucket = (kind, usd) => { const xs = steps.filter((s) => s.limit.kind === kind); return { ...(usd != null ? { usd } : {}), steps: xs.length, tokens: xs.reduce((n, s) => n + s.tokens, 0), cost_usd: round(xs.reduce((n, s) => n + s.cost_usd, 0)) }; };
  const closed = new Map(); for (const s of raw.snapshots) closed.set(s.dispatch_key, Math.max(closed.get(s.dispatch_key) ?? -Infinity, Date.parse(s.captured_at)));
  const lost = [...raw.gaps].filter((k) => within(period, raw.gapTimes.get(k)) && !((closed.get(k) ?? -Infinity) > Date.parse(raw.gapTimes.get(k))));
  const only = doc.keys.filter((k) => !stored.has(k.dispatch_key) && within(period, k.started_at));
  return { period, steps, no_start: noStart, only_in_events: { steps: only.length, cost_usd: round(only.reduce((n, k) => n + k.usd, 0)), without_cost: only.filter((k) => k.unpriced).length }, unread: { malformed_steps: raw.malformed, malformed_events: resolved.counts.malformed + resolved.counts.unknownVersion, stops_without_record: lost }, limits: { plan_range: bucket('plan-range'), default_dispatch: bucket('default-dispatch', limits.dispatchUsd), default_session: bucket('default-session', limits.sessionUsd),
    not_comparable: steps.filter((s) => s.unpriced_models.length && !s.crossed).length,
    crossed: steps.filter((s) => s.crossed).map((s) => ({ step: s.key, limit: s.limit.kind, limit_usd: s.limit.usd ?? s.limit.items.reduce((n, i) => n + i.high_usd, 0), cost_usd: s.cost_usd })) } };
}
