// STDLIB ONLY. `report --runs`: one row per sub-agent dispatch, Codex run or agy run, with the model it was served, its effort, wall time,
// tokens, cost and its task's fix rounds. Ownership, cost and fix rounds come from the same code as `report --assess` and `report`.
import { attributeSpend, loadRunsChecked } from './attribution.mjs';
import { checkedPeriod, modelsOf, stepKind, stepOwnership, tokensOf, within } from './assess.mjs';
import { readDispatches, reduce } from './dispatches.mjs';
import { resolveObservations } from './events.mjs';
import { nowIso } from './paths.mjs';
import { spendReport } from './spend.mjs';
import { mappedOccurrences, taskCosts } from './task-costs.mjs';
import { costTimeline, selectOccurrences } from './timeline.mjs';

/** `{ generated_at, since, runs }`: each run `spend` charges, started at or after `since` (any start when null), oldest first. The orchestrating
 * session is a step, not a run, and is left out. A run's `cost_usd` is `spend`'s, null when a model it used is unpriced (`unpriced`),
 * never 0. `effort` is null when the run stated none. `tasks`: its task owners, each with its fix rounds at report time (the
 * timeline's rework count). Throws PRICES-INVALID or ATTRIBUTION-UNAVAILABLE as `taskCosts` does. */
export function runsReport(repo, { since = null, now = Date.now() } = {}) {
  const period = checkedPeriod(since, null);
  const resolved = resolveObservations(repo), stored = reduce(readDispatches(repo));
  const doc = attributeSpend(repo, spendReport(repo)), tc = taskCosts(repo, { resolved, enriched: doc });
  const own = stepOwnership({ runs: loadRunsChecked(repo).runs, resolved, doc, tc });
  const { occurrences } = selectOccurrences(resolved.active, resolved.conflicts), timelines = new Map();
  const fixRounds = (plan, itemId) => {
    const run = own.byRun.get(plan);
    if (run && !timelines.has(plan)) timelines.set(plan, costTimeline({ occurrences: mappedOccurrences(run, occurrences).occ, plan: run }));
    return timelines.get(plan)?.get(itemId)?.rework_count ?? null;
  };
  // A Claude dispatch with no stored snapshot is known from its hook events: role, stage and effort from them, its end from the latest
  // `dispatch_ended`, and its usage from one allocation (a dispatch split over several items carries the same usage on each).
  const hooked = new Map();
  for (const o of resolved.active) {
    if (o.source !== 'hook' || !['dispatched', 'dispatch_ended'].includes(o.event) || !/^claude:[^:]+:[^:]+$/.test(o.source_record_id)) continue;
    const h = hooked.get(o.source_record_id) ?? hooked.set(o.source_record_id, { role: null, stage: null, effort: null, last_at: null, usage: null }).get(o.source_record_id);
    h.role ??= o.role ?? null; h.stage ??= o.meta?.stage ?? null; h.effort ??= o.meta?.effort ?? null;
    const u = o.event === 'dispatch_ended' ? o.meta?.agent?.usage : null;
    if (o.event === 'dispatch_ended' && (!h.last_at || o.at > h.last_at)) h.last_at = o.at;
    if (u && typeof u === 'object' && (h.usage == null || tokensOf(u) > tokensOf(h.usage))) h.usage = u; // a recorded zero is 0, not unknown
  }
  const runs = [];
  // Every run `spend` charges: a stored snapshot, or a Claude dispatch known only from its hook allocations (what neither holds is null).
  for (const key of new Set([...stored.keys(), ...doc.keys.map((k) => k.dispatch_key)])) {
    const kind = stepKind(key), s = stored.get(key), sp = own.spendKey.get(key), started_at = s?.started_at ?? sp?.started_at ?? null;
    if (kind === 'main' || !within(period, started_at)) continue;
    const h = s ? null : hooked.get(key), usage = s?.usage ?? h?.usage ?? null, last_at = s?.last_at ?? h?.last_at ?? null;
    const owner = own.owner(key, s ?? { agent_type: h?.role ?? null }), unpriced = !sp || sp.unpriced;
    const launch = s ? own.launchOf(key, s) : null, wall = Date.parse(last_at) - Date.parse(started_at);
    runs.push({ host: kind === 'sub-agent' ? 'claude' : kind, key, role: s?.agent_type ?? h?.role ?? null, stage: launch?.meta.launch.stage ?? s?.stage ?? h?.stage ?? null, plan: owner.plan,
      tasks: owner.items.map((i) => ({ ...i, fix_rounds: fixRounds(i.plan, i.item_id) })), models: usage ? modelsOf(usage) : [], effort: s?.effort ?? h?.effort ?? null,
      started_at, last_at, wall_s: Number.isFinite(wall) ? wall / 1000 : null, tokens: usage ? tokensOf(usage) : null, cost_usd: unpriced ? null : sp.usd, unpriced });
  }
  const startOf = (r) => (r.started_at ? Date.parse(r.started_at) : -Infinity);
  runs.sort((a, b) => startOf(a) - startOf(b) || (a.key < b.key ? -1 : 1));
  return { generated_at: nowIso(now), since: period.since, runs };
}

const wallText = (s) => (s == null ? '—' : s < 60 ? `${Math.round(s)} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.round(s / 360) / 10} h`);
const cell = (s) => String(s).replace(/\|/g, '\\|');
/** Markdown table. A Claude run that stated no effort ran at its session's default; a Codex or agy run with none stated shows `—`. */
export function renderRuns(doc) {
  const L = [`# Runs started ${doc.since ? `since ${doc.since}` : 'at any time'}`, '', `${doc.runs.length} run${doc.runs.length === 1 ? '' : 's'}; cost at current prices, fix rounds per task at ${doc.generated_at}.`, ''];
  const ci = doc.codex_import;
  if (ci) L.push(ci.error ? `Codex import failed (${ci.error}); the table uses the runs already in the store.`
    : `Codex import: imported=${ci.imported ?? 0} skipped=${ci.skipped ?? 0}${['unreadable', 'unsupported'].map((k) => (ci[k] ? ` ${k}=${ci[k]}` : '')).join('')}`, '');
  // Shown once there is something to say, so a project with no agy launch keeps its table as it was.
  const ai = doc.agy_import ?? {}, agyCounts = ['missing', 'unreadable', 'conflict', 'untracked'].map((k) => (ai[k] ? ` ${k}=${ai[k]}` : '')).join('');
  if (ai.error) L.push(`agy import failed (${ai.error}); the table uses the runs already in the store.`, '');
  else if (ai.imported || ai.skipped || agyCounts) L.push(`agy import: imported=${ai.imported ?? 0} skipped=${ai.skipped ?? 0}${agyCounts}`, '');
  if (!doc.runs.length) return `${L.join('\n')}\n`;
  L.push('| started | host | role | stage | task | model | effort | wall | tokens | cost | fix rounds |', '|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of doc.runs) {
    L.push(`| ${[r.started_at ?? '—', r.host, r.role ?? '—', r.stage ?? '—', r.tasks.map((t) => t.ref ?? t.item_id).join(', ') || '—', r.models.join(', ') || '—',
      r.effort ?? (r.host === 'claude' ? 'default' : '—'), wallText(r.wall_s), r.tokens?.toLocaleString('en-US') ?? '—', r.unpriced ? 'unpriced' : `$${Number(r.cost_usd.toPrecision(4))}`,
      r.tasks.map((t) => t.fix_rounds ?? '—').join(', ') || '—'].map(cell).join(' | ')} |`);
  }
  return `${L.join('\n')}\n`;
}
