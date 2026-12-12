// STDLIB ONLY. Report-time figures for EPAM Level 4 requirements R1, R2, R7, R8, R9, from data already recorded. `assess()` reads
// only: it writes nothing and gives no pass/fail verdict (`report --assess` imports Codex runs before it calls it).
//
// Steps: every key of the dispatch store (sub-agent `claude:<session>:<agent>`, main segment `claude:<session>:main.<8hex|unbound>`,
// Codex `codex:<thread>:<launch tool_use_id | none>`) whose `started_at` in the store falls in [since, until).
// Deliverables: three sets of merged PRs.
//   P = PRs merged into the default branch in the period.
//   L = P (without housekeeping) linked to a done plan item: a done event whose `git_sha` (or `pr`) names the PR, else the tool's own PR linker
//       (`acceptPr`: item branch alias, plan branch_map, ref in the title, gated by branch_prefix), only against plans whose
//       source_epoch (and close, for a closed plan) covers the merge. gh is asked for PRs merged since the period start; a list
//       cut at gh's limit that does not reach back to it makes R1 and R9 "no data".
//       A mission is done when its own done event exists, or it has a non-cancelled task and every such task is done.
//   Housekeeping = a PR in P whose title starts with a type word (HOUSEKEEPING_TYPES plus the profile's housekeepingTypes, then
//       `:` or `(`) and that no done event
//       names (meta.pr or git_sha). One linked only by branch or title is housekeeping too. It is left out of P, so out of R1's
//       denominator, L and R9.
//   A = L with at least one recorded step on the PR's own item (a mission PR: the mission and its tasks) that carries a model and
//       a cost: a sub-agent step `taskCosts` assigns to that task, or a Codex run whose launch named it. Plan-level steps (a bound
//       main segment, a Codex launch at plan level) count for R2, not for A.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { attributeSpend, loadRunsChecked } from './attribution.mjs';
import { BUDGET_EVENTS, budgetedItem, stepLimits } from './budget.mjs';
import { launchToolOf } from './codex-import.mjs';
import { costOf, loadPricesChecked } from './cost.mjs';
import { isMainKey, readDispatches, reduce } from './dispatches.mjs';
import { resolveObservations } from './events.mjs';
import { git } from './git.mjs';
import { cliError, deliveryDir, profilePath, resolveOwnerRepo, sha256 } from './paths.mjs';
import { PR_LIMIT, acceptPr, readMergedPrs } from './pr-backfill.mjs';
import { validRoster } from './roster.mjs';
import { spendReport } from './spend.mjs';
import { taskCosts, taskKey } from './task-costs.mjs';
import { coverage } from './transcript-backfill.mjs';

export const NO_DATA = 'no data';
export const HOUSEKEEPING_TYPES = ['chore', 'docs', 'ci'];
export const HOUSEKEEPING_TYPE = /^[a-z][a-z0-9-]*$/i;
/** The default types plus a project's own (`housekeepingTypes` in profile.json), each once, lower-cased. */
export function housekeepingTypes(prof) {
  const extra = prof?.housekeepingTypes ?? [];
  if (!Array.isArray(extra) || !extra.every((t) => typeof t === 'string' && HOUSEKEEPING_TYPE.test(t))) throw cliError('USAGE', 'profile.json: housekeepingTypes must be an array of words (letters, digits, -)');
  return [...new Set([...HOUSEKEEPING_TYPES, ...extra].map((t) => t.toLowerCase()))];
}
export const DELIVERABLE_METHOD = 'deliverable = PR merged into the default branch (EPAM does not define deliverable)';
export const BUDGET_METHOD = 'budget in USD = tokens × list price per model and token kind';
const COUNTERS = ['input', 'output', 'cache_write', 'cache_write_1h', 'cache_read'];
const HEURISTIC = new Set(['branch-only', 'branch-plan', 'brief-only', 'brief-plan']);
const round = (n) => Math.round(n * 1e6) / 1e6;
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const share = (n, d) => (d ? n / d : NO_DATA);
const CLI = 'node .claude/skills/delivery-monitor/scripts/delivery.mjs';
/** The same gh runner pr-backfill uses; `exec` replaces it in tests. */
const ghExec = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, timeout: 60000 });

export function checkedPeriod(since, until) {
  for (const [name, v] of Object.entries({ since, until })) if (v != null && !Number.isFinite(Date.parse(v))) throw cliError('USAGE', `${name} must be an ISO date`);
  if (since && until && Date.parse(since) >= Date.parse(until)) throw cliError('USAGE', 'since must precede until');
  return { since: since ? new Date(since).toISOString() : null, until: until ? new Date(until).toISOString() : null };
}
/** A start inside [since, until); a step with no start counts only when there is no window (the `spend` rule). */
const within = (p, at) => (at ? (!p.since || Date.parse(at) >= Date.parse(p.since)) && (!p.until || Date.parse(at) < Date.parse(p.until)) : !p.since && !p.until);
const tokensOf = (usage) => Object.values(usage ?? {}).reduce((n, u) => n + COUNTERS.reduce((m, k) => m + (u?.[k] ?? 0), 0), 0);
const modelsOf = (usage) => Object.entries(usage ?? {}).filter(([, u]) => COUNTERS.some((k) => (u?.[k] ?? 0) > 0)).map(([m]) => m).sort();
const rosterOf = (run) => new Set(validRoster(run?.roster) ? run.roster.agents : []);
function profile(repo) {
  try { return JSON.parse(readFileSync(profilePath(repo), 'utf8')) ?? {}; } catch (e) { if (e.code === 'ENOENT') return {}; throw cliError('USAGE', `profile.json unreadable (${e.code ?? e.message})`); }
}

/** The merged PRs: given (`prs`), from a JSON file (`prsJson`, the CLI's --prs-json), else `gh pr list` asked for PRs merged since
 * the period start. A gh failure gives "no data", and so does a list at gh's limit: it may be cut, and a short P must never give a
 * number. A file that cannot be read or parsed is a usage error. */
function mergedPrs(repo, { prs, prsJson, exec, since }) {
  if (Array.isArray(prs)) return { prs, source: 'PR list given by the caller' };
  if (prsJson) {
    let list; try { list = JSON.parse(readFileSync(resolve(repo, prsJson), 'utf8')); } catch (e) { throw cliError('USAGE', `--prs-json ${prsJson}: ${e.code ?? e.message}`); }
    if (!Array.isArray(list)) throw cliError('USAGE', '--prs-json must hold a JSON array');
    return { prs: list, source: `--prs-json ${prsJson}` };
  }
  const search = since ? `merged:>=${since.slice(0, 10)}` : null;
  let list;
  try { list = readMergedPrs(repo, { exec, search }); }
  catch (e) { return { prs: null, reason: `gh unavailable: ${String(e.message).split('\n')[0]}` }; }
  if (list.length >= PR_LIMIT) return { prs: null, reason: `PR list truncated: gh returned ${list.length} PRs, its --limit ${PR_LIMIT}; pass a complete list with --prs-json` };
  return { prs: list, source: `gh pr list --state merged${search ? ` --search "${search}"` : ''}`, gh: true };
}
/** The default branch: the option, gh (only when gh gave the PRs), origin/HEAD, the one integration_ref every plan shares, else main. */
function defaultBranch(repo, { given, gh, exec, runs }) {
  if (given) return { name: given, source: 'option' };
  if (gh) {
    try { const j = JSON.parse(exec('gh', ['repo', 'view', '--json', 'defaultBranchRef'], repo)); if (typeof j?.defaultBranchRef?.name === 'string' && j.defaultBranchRef.name) return { name: j.defaultBranchRef.name, source: 'gh repo view' }; } catch { /* next source */ }
  }
  const head = git(repo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (head) return { name: head.replace(/^[^/]+\//, ''), source: 'origin/HEAD' };
  const refs = [...new Set(runs.map((r) => r.source_epoch?.integration_ref).filter((x) => typeof x === 'string' && x))];
  if (refs.length === 1) return { name: refs[0], source: 'plan integration_ref' };
  return { name: 'main', source: 'assumed (no origin/HEAD, no single plan integration_ref)' };
}

export const stepKind = (key) => (isMainKey(key) ? 'main' : key.startsWith('codex:') ? 'codex' : 'sub-agent');
/** Who owns a stored step, the way its cost goes. A main segment: the plan whose run id hashes to its 8 hex (none for
 * `main.unbound`). A sub-agent: the tasks `taskCosts` gives its cost to (`items`), and its plan (attribution's, a heuristic
 * plan-level guess left out). A Codex run: the plan of the launch whose tool_use_id its key names, and the launch's task when the
 * launch named one (none for `codex:*:none`). `factory`: a sub-agent with a roster role in its plan, a bound main segment, a
 * launch-linked Codex run. Built once from the inputs `assess` reads; `effort.mjs` reuses it so time follows cost. */
export function stepOwnership({ runs, resolved, doc, tc }) {
  const byRun = new Map(runs.map((r) => [r.run, r])), byHex = new Map(runs.map((r) => [sha256(r.run).slice(0, 8), r]));
  const itemOf = (plan, id) => byRun.get(plan)?.items.find((i) => i.item_id === id) ?? null;
  const spendKey = new Map(doc.keys.map((k) => [k.dispatch_key, k])), tcKey = new Map(tc.keys.map((k) => [k.dispatch_key, k]));
  const launches = new Map();
  for (const o of resolved.active) { const tool = launchToolOf(o); if (tool) launches.set(tool, o); }
  const owner = (key, s) => {
    const kind = stepKind(key), out = { plan: null, item: null, items: [], factory: false };
    if (kind === 'sub-agent') {
      const k = tcKey.get(key), d = spendKey.get(key)?.attribution;
      const plans = (d && HEURISTIC.has(d.evidence) ? (k?.plans ?? []).filter((p) => p !== d.plan) : k?.plans ?? []).filter((p) => byRun.has(p));
      out.items = (k?.owners ?? []).map((tk) => { const [plan, item_id] = tk.split('\u0000'); return { plan, item_id, ref: itemOf(plan, item_id)?.ref ?? null }; });
      out.plan = plans[0] ?? out.items[0]?.plan ?? null;
      out.item = out.items.length === 1 ? out.items[0].ref : null;
      out.factory = plans.some((p) => rosterOf(byRun.get(p)).has(s.agent_type));
    } else if (kind === 'main') {
      const run = byHex.get(String(s.agent_id).slice('main.'.length)) ?? null;
      out.plan = run?.run ?? null; out.factory = Boolean(run);
    } else {
      const launch = s.agent_id !== 'none' ? launches.get(s.agent_id) ?? null : null, run = launch ? byRun.get(launch.plan) : null;
      out.factory = Boolean(run); out.plan = run?.run ?? null;
      if (run && launch.level === 'task' && launch.item_id) { out.item = launch.ref; out.items = [{ plan: run.run, item_id: launch.item_id, ref: launch.ref }]; }
    }
    return out;
  };
  return { byRun, itemOf, spendKey, tcKey, launches, owner };
}

/** `{ period, rows: { R1, R2, R7, R8, R9 }, steps }`. Each row: `{ value, numerator, denominator, method, sources, misses }`, plus
 * `reason` when the value is "no data" and row-specific detail (R2 `by_kind`, R7 `missing_from_store`, R8 `limits`/`crossings`,
 * R9 `outside`). Options: `prs` (array) or `prsJson` (file) instead of gh; `exec` (gh runner, tests); `defaultBranch`; `env`
 * (Claude config location for transcript coverage). Throws PRICES-INVALID or ATTRIBUTION-UNAVAILABLE as `taskCosts` does, and USAGE
 * for a profile limit that is not a positive number. */
export function assess(repo, { since = null, until = null, prs = null, prsJson = null, exec = ghExec, defaultBranch: branchOption = null, env = process.env } = {}) {
  const period = checkedPeriod(since, until), owner = resolveOwnerRepo(repo);
  const prices = loadPricesChecked(repo).prices;
  const resolved = resolveObservations(repo), stored = reduce(readDispatches(repo));
  const doc = attributeSpend(repo, spendReport(repo));
  const tc = taskCosts(repo, { resolved, enriched: doc });
  const { runs } = loadRunsChecked(repo);
  const prof = profile(repo); // its own USAGE when unreadable
  const hkTypes = housekeepingTypes(prof), hkTitle = new RegExp(`^(?:${hkTypes.join('|')})[:(]`, 'i');
  const isHousekeeping = (title) => typeof title === 'string' && hkTitle.test(title);
  let limits; try { limits = stepLimits(prof); } catch (e) { throw cliError('USAGE', `profile.json: ${e.message} (must be a positive number of USD)`); }
  const own = stepOwnership({ runs, resolved, doc, tc }), { byRun, itemOf, spendKey, tcKey, launches } = own;
  const crossedKeys = new Set(resolved.active.filter((o) => BUDGET_EVENTS.includes(o.event)).map((o) => o.source_record_id));
  const rel = (p) => { const r = relative(owner, p); return r && !r.startsWith('..') ? r : p; };
  const ledgerSources = [...new Set([...doc.inputs.map((i) => rel(i.path)), rel(deliveryDir(repo)) + '/plans/'])].sort();

  // ---------- steps ----------
  const steps = [];
  let noStart = 0; // left out of a windowed period: a step with no recorded start cannot be placed in it
  for (const [key, s] of stored) {
    if (!within(period, s.started_at)) { if (!s.started_at) noStart++; continue; }
    const kind = stepKind(key);
    const priced = costOf(s.usage, prices), sp = spendKey.get(key), models = modelsOf(s.usage), tokens = tokensOf(s.usage);
    const cost_usd = round(sp?.usd ?? priced.cost_usd), unpriced_models = priced.unpriced;
    const traced = models.length > 0 && tokens > 0 && !unpriced_models.length && !sp?.unpriced;
    const step = { kind, key, role: s.agent_type ?? null, models, cost_usd, unpriced_models, tokens, started_at: s.started_at, last_at: s.last_at,
      ...own.owner(key, s), traced, limit: null, crossed: false };
    if (kind === 'sub-agent') {
      const k = tcKey.get(key);
      const ranged = step.items.length > 0 && k.budget_eligible !== false && step.items.map((i) => itemOf(i.plan, i.item_id)).every(budgetedItem);
      if (ranged) {
        step.limit = { kind: 'plan-range', items: step.items.map((i) => ({ ...i, high_usd: itemOf(i.plan, i.item_id).estimate.high })) };
        step.crossed = crossedKeys.has(key);
      } else { step.limit = { kind: 'default-dispatch', usd: limits.dispatchUsd }; step.crossed = cost_usd > limits.dispatchUsd; }
    } else if (kind === 'main') {
      step.limit = { kind: 'default-session', usd: limits.sessionUsd }; step.crossed = cost_usd > limits.sessionUsd;
    } else {
      step.limit = { kind: 'default-dispatch', usd: limits.dispatchUsd }; step.crossed = cost_usd > limits.dispatchUsd;
    }
    steps.push(step);
  }
  const startOf = (s) => (s.started_at ? Date.parse(s.started_at) : -Infinity); // a step with no start appears only with no window
  steps.sort((a, b) => (startOf(a) - startOf(b)) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const N = steps.length, noSteps = 'no step started in the period', noStartNote = `; left out: ${noStart} step${noStart === 1 ? '' : 's'} with no recorded start`;

  // ---------- R2 ----------
  const by_kind = Object.fromEntries(['sub-agent', 'main', 'codex'].map((k) => [k, { factory: 0, all: 0 }]));
  for (const s of steps) { by_kind[s.kind].all++; if (s.factory) by_kind[s.kind].factory++; }
  const factory = steps.filter((s) => s.factory).length, sub = by_kind['sub-agent'];
  const subShare = sub.all ? `${sub.factory}/${sub.all} (${(100 * sub.factory / sub.all).toFixed(1)}%)` : 'none (no sub-agent step)';
  const R2 = { value: share(factory, N), numerator: factory, denominator: N, by_kind, no_start: noStart,
    method: `step = a sub-agent, main-session segment or Codex run started in the period; factory step = a sub-agent with a roster role inside a registered plan, a main segment bound to a registered plan, or a Codex run linked to a launch from a bound session; outside: main.unbound, codex:*:none and sub-agents with no plan or role; sub-agent-only share ${subShare}${noStartNote}`,
    sources: ledgerSources, misses: steps.filter((s) => !s.factory).map((s) => ({ key: s.key, kind: s.kind, role: s.role, reason: s.kind === 'main' ? 'main segment not bound to a registered plan' : s.kind === 'codex' ? 'Codex run not linked to a launch from a bound session' : s.plan ? 'role not on the plan roster' : 'not inside a registered plan' })),
    ...(N ? {} : { reason: noSteps }) };

  // ---------- R7 ----------
  let missing = null, coverageProblem = null;
  try { missing = coverage(repo, { env }).missing_from_store; } catch (e) { coverageProblem = String(e.message).split('\n')[0]; }
  const traced = steps.filter((s) => s.traced).length;
  const R7 = { value: share(traced, N), numerator: traced, denominator: N, no_start: noStart, missing_from_store: missing, ...(coverageProblem ? { missing_from_store_problem: coverageProblem } : {}),
    method: `traced = model, tokens and cost recorded (a step with an unpriced model is missing its cost; role not required); missing_from_store = ${missing ?? 'unknown'} steps whose transcripts exist but never reached the store (all time, transcript coverage as doctor reads it; recover with ${CLI} backfill --transcripts)${noStartNote}`,
    sources: [...ledgerSources, 'Claude project transcripts (coverage only)'], misses: steps.filter((s) => !s.traced).map((s) => ({ key: s.key, kind: s.kind, reason: !s.models.length || !s.tokens ? 'no model or tokens recorded' : `unpriced: ${s.unpriced_models.join(', ') || 'legacy cost unpriced'}` })),
    ...(N ? {} : { reason: noSteps }) };

  // ---------- R8 ----------
  const bucket = (kind, usd) => { const xs = steps.filter((s) => s.limit.kind === kind); return { ...(usd != null ? { usd } : {}), steps: xs.length, tokens: xs.reduce((n, s) => n + s.tokens, 0), cost_usd: round(xs.reduce((n, s) => n + s.cost_usd, 0)) }; };
  const ranged = bucket('plan-range'), dispatch = bucket('default-dispatch', limits.dispatchUsd), session = bucket('default-session', limits.sessionUsd);
  const crossings = steps.filter((s) => s.crossed).map((s) => ({ key: s.key, kind: s.kind, limit: s.limit.kind, ...(s.limit.usd != null ? { limit_usd: s.limit.usd } : { items: s.limit.items }), cost_usd: s.cost_usd, tokens: s.tokens }));
  const nDefault = dispatch.steps + session.steps;
  const R8 = { value: N ? { plan_range: ranged.steps / N, default: nDefault / N } : NO_DATA, numerator: { plan_range: ranged.steps, default: nDefault }, denominator: N,
    limits: { plan_range: { ...ranged, enforced: 'checked by the best-effort budget guard (fails open, not a ceiling)' }, default_dispatch: { ...dispatch, enforced: 'report only' }, default_session: { ...session, enforced: 'report only' } }, crossings,
    method: `${BUDGET_METHOD}; two shares, never merged: steps under a plan task range (checked by the best-effort budget guard, which fails open and is not a ceiling; crossed = the guard recorded budget_exceeded or budget_stopped for that dispatch) and steps under a default limit (budgetDefaultUsd ${limits.dispatchUsd} per sub-agent or Codex run, budgetSessionUsd ${limits.sessionUsd} per main segment; checked here, a step costing strictly more crosses)`,
    sources: [...ledgerSources, rel(profilePath(repo))], misses: [], ...(N ? {} : { reason: noSteps }) };

  // ---------- R1, R9 ----------
  const got = mergedPrs(repo, { prs, prsJson, exec, since: period.since });
  let R1, R9;
  if (!got.prs) {
    const none = (method) => ({ value: NO_DATA, numerator: null, denominator: null, reason: got.reason, method, sources: [`gh pr list --state merged --limit ${PR_LIMIT}`], misses: [] });
    R1 = none(DELIVERABLE_METHOD); R9 = { ...none('R9 = |A| ÷ |L|'), outside: [] };
  } else {
    const branch = defaultBranch(repo, { given: branchOption, gh: got.gh, exec, runs });
    // A PR whose merge time cannot be read, or that names no base branch, cannot be placed in P: counted, never silently dropped.
    const dropped = { merged_at: 0, base: 0 };
    const P = got.prs.filter((p) => {
      if (!object(p) || typeof p.mergedAt !== 'string' || !Number.isFinite(Date.parse(p.mergedAt))) { dropped.merged_at++; return false; }
      if (typeof p.baseRefName !== 'string' || !p.baseRefName) { dropped.base++; return false; }
      return within(period, new Date(p.mergedAt).toISOString()) && p.baseRefName === branch.name;
    }).sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt) || a.number - b.number);
    const droppedNote = `; dropped from P: ${dropped.merged_at} with no valid mergedAt, ${dropped.base} with no baseRefName`;
    const doneEvents = resolved.active.filter((o) => o.event === 'done' && o.item_id != null && byRun.has(o.plan));
    const isDone = new Set(doneEvents.map((o) => taskKey(o.plan, o.item_id)));
    const children = (run, id) => run.items.filter((i) => i.parent_item_id === id && i.level === 'task' && !i.cancelled);
    // A mission is done when every non-cancelled task is done, and it has at least one.
    const allTasksDone = (run, it) => { const kids = children(run, it.item_id); return kids.length > 0 && kids.every((c) => isDone.has(taskKey(run.run, c.item_id))); };
    const done = (run, it) => isDone.has(taskKey(run.run, it.item_id)) || (it.level === 'mission' && allTasksDone(run, it));
    const sameSha = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));
    // Codex runs with a model and a cost, by the task their launch named. Like a sub-agent step, any start counts: the PR's own
    // work can begin before the period.
    const codexOn = new Map();
    for (const [key, x] of stored) {
      if (!key.startsWith('codex:') || x.agent_id === 'none') continue;
      const launch = launches.get(x.agent_id), c = costOf(x.usage, prices);
      if (launch?.item_id && byRun.has(launch.plan) && modelsOf(x.usage).length && !c.unpriced.length && c.cost_usd > 0) { const tk = taskKey(launch.plan, launch.item_id); codexOn.set(tk, [...(codexOn.get(tk) ?? []), key]); }
    }
    // A sub-agent step `taskCosts` assigns to the task, priced, with a model.
    const stepOn = (tk) => [...(tc.tasks.get(tk)?.keys ?? []).filter((info) => { const k = tcKey.get(info.dispatch_key); return !info.unpriced && k?.usd > 0 && Object.keys(k.vector ?? {}).length > 0; }).map((info) => info.dispatch_key), ...(codexOn.get(tk) ?? [])];
    // A plan takes a PR by branch or title only when the merge falls in the plan's time: its source_epoch [from, until), as
    // derivePrObservations gates it, and, for a closed plan, before it closed (updated_at, as attribution's runsInScope reads it).
    // Without this a plan from months ago takes any later PR whose title names one of its refs.
    const ofItsTime = (run, p) => {
      const at = Date.parse(p.mergedAt), from = Date.parse(run.source_epoch?.from ?? ''), until = Date.parse(run.source_epoch?.until ?? ''), closed = run.status === 'closed' ? Date.parse(run.updated_at ?? '') : NaN;
      return !(at < from) && !(at >= until) && !(at >= closed);
    };
    const link = (p) => {
      const sha = p.mergeCommit?.oid ?? null;
      const byEvent = doneEvents.filter((o) => (o.meta?.pr != null && o.meta.pr === p.number) || sameSha(o.meta?.git_sha, sha));
      if (byEvent.length) return { how: 'done event', items: [...new Map(byEvent.map((o) => [taskKey(o.plan, o.item_id), { run: byRun.get(o.plan), it: itemOf(o.plan, o.item_id) }])).values()].filter((x) => x.it) };
      const hits = [], notes = [];
      for (const run of runs) {
        if (!ofItsTime(run, p)) continue;
        // The PR's base is the default branch, so it is the integration branch for every plan whatever the plan recorded.
        const a = acceptPr({ ...run, source_epoch: { ...(run.source_epoch ?? {}), integration_ref: branch.name } }, p);
        if (!a.item) continue;
        if (done(run, a.item)) hits.push({ run, it: a.item }); else notes.push(`${run.run} ${a.item.ref} is not done`);
      }
      return { how: 'branch or title (acceptPr)', items: hits, note: hits.length ? null : notes.join('; ') || 'no plan of its time has an item matching its branch or title, and no done event names it' };
    };
    const L = [], A = [], outside = [], missesL = [], housekeeping = [];
    const sinceArg = period.since ? ` --since ${period.since}` : '';
    for (const p of P) {
      const l = link(p), base = { pr: p.number, title: p.title ?? null, head: p.headRefName ?? null, merged_at: new Date(p.mergedAt).toISOString(), url: p.url ?? null };
      if (isHousekeeping(p.title) && l.how !== 'done event') { housekeeping.push(base); continue; }
      if (!l.items.length) {
        outside.push({ ...base, reason: l.note, backfill: [`${CLI} backfill --pr --plan <run> [--from-json prs.json]`, `${CLI} backfill --git --plan <run> --head <sha>`] });
        continue;
      }
      L.push(p);
      const own = l.items.flatMap(({ run, it }) => [it, ...(it.level === 'mission' ? children(run, it.item_id) : [])].map((x) => taskKey(run.run, x.item_id)));
      const found = [...new Set(own.flatMap(stepOn))];
      const first = l.items[0];
      const entry = { ...base, plan: first.run.run, item_id: first.it.item_id, ref: first.it.ref, linked_by: l.how };
      if (found.length) A.push({ ...entry, steps: found });
      else missesL.push({ ...entry, reason: 'no recorded step with model and cost on its own item', backfill: [`${CLI} backfill --transcripts${sinceArg}`, `${CLI} backfill --codex`] });
    }
    housekeeping.sort((a, b) => a.pr - b.pr);
    const inP = P.length - housekeeping.length;
    const housekeepingNote = `; left out of P: ${housekeeping.length} housekeeping PRs (title type ${hkTypes.slice(0, -1).join(', ')} or ${hkTypes.at(-1)}, and no done event names it)`;
    const prSource = [got.source, `default branch ${branch.name} (${branch.source})`];
    const emptyP = P.length ? `every PR merged into ${branch.name} in the period is housekeeping` : `no PR merged into ${branch.name} in the period`;
    R1 = { value: share(A.length, inP), numerator: A.length, denominator: inP,
      method: `${DELIVERABLE_METHOD}; R1 = |A| ÷ |P|: A = PRs linked to a done plan item with at least one recorded step (model and cost) on that item${housekeepingNote}${droppedNote}`, dropped, housekeeping,
      sources: [...prSource, ...ledgerSources], misses: [...missesL, ...outside].sort((a, b) => a.pr - b.pr), ...(inP ? {} : { reason: emptyP }) };
    R9 = { value: share(A.length, L.length), numerator: A.length, denominator: L.length,
      method: 'R9 = |A| ÷ |L|: L = PRs merged into the default branch linked to a done plan item (done event git_sha or pr, else branch alias, branch_map or ref in the title of a plan whose source_epoch, and close for a closed plan, covers the merge); A = those with at least one recorded step (model and cost) on the PR\'s own item; plan-level steps do not count' + droppedNote, dropped, housekeeping,
      sources: [...prSource, ...ledgerSources], misses: missesL, outside, ...(L.length ? {} : { reason: inP ? 'no PR in the period is linked to a done plan item' : emptyP }) };
  }
  return { period, rows: { R1, R2, R7, R8, R9 }, steps };
}
