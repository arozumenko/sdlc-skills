// STDLIB ONLY. Occurrence selection (spec D6, with ledger-conflict carry-over) and per-item timelines with rollups (spec §5, §6.9; M1 subset).
import { SOURCE_RANK, factKey } from './events.mjs';
import { estimateStatus, mergeCatalogue } from './plan.mjs';
import { itemMapper, staysWithId } from './renames.mjs';

const START_STAGES = new Set([undefined, null, 'build']);
// Stages that cannot be the first work on a task: something was built before a review, and reviewed before a fix round.
const UNSTARTED_STAGES = new Set(['review', 'fix']);
/** A hook `dispatch_ended` whose agent was sent other tasks after its first brief (`meta.agent.crossed`: their item ids). */
export const carriesCrossing = (o) => o.event === 'dispatch_ended' && o.meta?.agent?.crossed != null;
/** Mark an item's cost total as not the whole cost of its work, and keep the reason (`cost_gaps`) for the reader to count. */
export function markCostGap(it, why) { it.cost_incomplete = true; if (!it.cost_gaps.includes(why)) it.cost_gaps.push(why); }
const TERMINAL = new Set(['done', 'cancelled']);
const DEFERRED = new Set(['review_requested', 'review_returned', 'review_approved', 'review_history', 'scope_declared', 'gate_observed', 'outcome_observed']);
const FINISH = new Set(['done', 'cancelled']);
/** How many reopens came before this finish, or finishes before this reopen, in `history` of the same item. Every finish of an item
 * has the same transition id, and so has every reopen; two of them are rivals only when this number is the same. */
export function episodeOf(o, history) {
  const other = FINISH.has(o.event) ? (x) => x.event === 'reopened' : o.event === 'reopened' ? (x) => FINISH.has(x.event) : null;
  return other && o.at ? history.filter((x) => other(x) && x.at <= o.at).length : 0;
}
/** The occurrence a record is about. */
function occurrenceKeys(observations) {
  const turns = new Map(), of = (o) => JSON.stringify([o.plan, o.item_id ?? '']);
  for (const o of observations) if (o.status === 'active' && (FINISH.has(o.event) || o.event === 'reopened')) { const k = of(o); (turns.get(k) ?? turns.set(k, []).get(k)).push(o); }
  return (o) => JSON.stringify([o.plan, o.item_id ?? '', o.transition_id, o.basis, episodeOf(o, turns.get(of(o)) ?? [])]);
}
// Replay order: by time, then transition id — except that at the same instant a defect_fixed comes after every other event, so
// a fix recorded with its defect's own clock (a batch without `at`, a date-only export) attaches to it instead of preceding it.
const replayOrder = (a, b) => a.at.localeCompare(b.at) || (a.event === 'defect_fixed') - (b.event === 'defect_fixed') || a.transition_id.localeCompare(b.transition_id);

/** F8: `ledgerConflicts` is `resolveObservations().conflicts[]` — one entry per still-disputed
 * observation_id, each carrying the *union* of its conflicting variants (one per disagreeing
 * record), not a single occurrence key. A downstream reader that only inspected the first variant
 * would quarantine one disputed occurrence and silently let a lower-ranked record win the other —
 * which one depended on file/arrival order. We flatten every variant's own
 * (plan, item_id, transition_id, basis) key here, at its own source rank, so every occurrence any
 * variant disputes is blocked, regardless of position within `variants[]` or entry order. */
export function selectOccurrences(observations, ledgerConflicts = []) {
  const groups = new Map(), key = occurrenceKeys(observations);
  for (const o of observations) { if (o.status !== 'active') continue; const k = key(o); (groups.get(k) ?? groups.set(k, []).get(k)).push(o); }

  const conflictRank = new Map(); // occurrence key -> best (lowest) SOURCE_RANK among all variants disputing it
  const conflictIds = new Map(); // occurrence key -> [observation_id...] whose variants disputed it
  for (const c of ledgerConflicts) {
    for (const v of c.variants ?? []) {
      const k = key(v);
      const r = SOURCE_RANK[v.source] ?? 99;
      conflictRank.set(k, Math.min(conflictRank.get(k) ?? 99, r));
      const ids = conflictIds.get(k) ?? []; ids.push(c.observation_id); conflictIds.set(k, ids);
    }
  }

  const occurrences = [], conflicts = [];
  for (const [k, recs] of groups) {
    const best = Math.min(...recs.map((r) => SOURCE_RANK[r.source] ?? 99));
    const f = recs[0];
    if ((conflictRank.get(k) ?? 99) <= best) {
      conflicts.push({ item_id: f.item_id, transition_id: f.transition_id, basis: f.basis, reason: 'ledger-conflict', sources: [...new Set([...recs.map((r) => r.observation_id), ...(conflictIds.get(k) ?? [])])] });
      continue;
    }
    const top = recs.filter((r) => (SOURCE_RANK[r.source] ?? 99) === best);
    if (new Set(top.map(factKey)).size > 1) { conflicts.push({ item_id: f.item_id, transition_id: f.transition_id, basis: f.basis, reason: 'equal-rank-disagreement', sources: top.map((r) => r.observation_id) }); continue; }
    const w = top[0];
    occurrences.push({ item_id: w.item_id, ref: w.ref, level: w.level, plan: w.plan, event: w.event, at: w.at, basis: w.basis, transition_id: w.transition_id, source: w.source, raw: w.raw ?? null, estimate: w.estimate, meta: w.meta ?? {},
      provenance: recs.map((r) => ({ source: r.source, observation_id: r.observation_id, at: r.at, path: r._at?.path ?? null, line: r._at?.line ?? null })) });
  }
  // A disputed key with no surviving local record at all (every candidate for it was itself part of
  // the conflict) still surfaces as its own conflict, once per key regardless of how many variants
  // or ledger entries named it.
  const seenKeys = new Set(groups.keys());
  for (const c of ledgerConflicts) for (const v of c.variants ?? []) {
    const k = key(v);
    if (seenKeys.has(k)) continue;
    seenKeys.add(k);
    conflicts.push({ item_id: v.item_id, transition_id: v.transition_id, basis: v.basis, reason: 'ledger-conflict', sources: [c.observation_id] });
  }

  occurrences.sort(replayOrder);
  return { occurrences, conflicts, counts: { occurrences: occurrences.length, conflicts: conflicts.length } };
}

export const estimateOriginal = (es) => es.find((e) => e.status === 'accepted')?.estimate ?? null;
export function estimateLatest(es, before) {
  const orig = estimateOriginal(es); if (!orig) return null;
  const ok = es.filter((e) => e.status === 'accepted' && e.estimate.unit === orig.unit && (!before || e.at < before));
  return ok.length ? ok[ok.length - 1].estimate : null;
}

const newItem = (i) => ({ item_id: i.item_id, ref: i.ref, level: i.level, parent_item_id: i.parent_item_id ?? null, class: i.class ?? null, role: i.role ?? null, story: i.story ?? null, sequence: i.sequence ?? null,
  type: i.type ?? null, area: i.area ?? null, novel: i.novel ?? null, effort_class: i.effort_class ?? null, cost_usd: null, cost_by_model: {}, cost_agents: 0, cost_incomplete: false, cost_gaps: [], last_done_at: null, last_done_basis: null, last_reopen_at: null,
  version_added: i.version_added ?? 1, cancelled_in_plan: Boolean(i.cancelled), created_at: null, created_basis: null, created_sha: null, created_source: null, estimates: [], estimate_original: null, estimate_latest: null,
  scope_since: i.scope_since ?? null, membership_since: i.membership_since ?? null, first_completion: null, current_scope: null, started_at: null, start_basis: null, start_source: null, first_commit_at: null,
  first_commit_source: null, done_at: null, done_basis: null, done_sha: null, done_source: null, landing_at: null, cancelled_at: null, state: 'planned', dispatch_count: 0, proxy_dispatches: 0, rework_count: 0,
  deferred_events: 0, reopened: false, fix_spans: [], hook_spans: [], blocked_spans: [], defects: [], children: [], child_summary: { done: 0, cancelled: 0, open: 0, unknown: 0, cancelled_scope: 0 }, flags: [], seen: false });

function reduceTimelineSnapshot({ occurrences, plan, end }) {
  const endIso = new Date(end).toISOString();
  const items = new Map(plan.items.map((i) => [i.item_id, newItem(i)]));
  for (const i of items.values()) if (i.parent_item_id && items.has(i.parent_item_id)) items.get(i.parent_item_id).children.push(i.item_id);
  const counts = { unregistered: 0, deferredEvents: 0, deferredEpisodes: 0, invalidChains: 0, parentIncomplete: 0, awaitingLanding: 0, clockSkew: 0, strayUnblocked: 0, orphanDefectFixes: 0, nonTaskBlocks: 0 };
  const idIn = itemMapper(plan.run_items ? { ...plan, items: plan.run_items } : plan, plan.items);
  const explicitDone = new Map(), crossedIds = new Set(); let crossingUnreadable = false;
  for (const o of occurrences) {
    if (o.at >= endIso) continue;
    // Read before anything can skip the record: the dispatch may be unattributed, or its own cost malformed. A marker that is
    // not a list of this run's item ids cannot say which tasks miss cost, so no task of the run is trusted.
    if (carriesCrossing(o)) { const cx = Array.isArray(o.meta.agent.crossed) ? o.meta.agent.crossed.map(idIn) : null; if (Array.isArray(cx) && cx.every((id) => typeof id === 'string' && items.has(id))) for (const id of cx) crossedIds.add(id); else crossingUnreadable = true; }
    const it = items.get(staysWithId(o) ? o.item_id : idIn(o.item_id)); if (!it) { counts.unregistered++; continue; }
    it.seen = true;
    const terminal = TERMINAL.has(it.state);
    switch (o.event) {
      case 'created': if (!it.created_at) { it.created_at = o.at; it.created_basis = o.basis; it.created_sha = o.meta.git_sha ?? null; it.created_source = o.source; } break;
      case 'estimated': it.estimates.push({ revision: o.meta.estimate_revision ?? it.estimates.length, at: o.at, estimate: o.estimate, status: o.meta.acceptance === 'stale-acceptance' ? 'unaccepted' : estimateStatus(o.estimate) }); break;
      case 'dispatched':
        it.dispatch_count++;
        // F12: only an occurrence with basis 'observed' can start the cycle — scope/gate/receipt
        // proxies (and any other non-observed basis) are activity evidence only; they are counted
        // separately in `proxy_dispatches` and must never upgrade to a measured start.
        if (o.basis !== 'observed') { it.proxy_dispatches++; }
        else if (START_STAGES.has(o.meta.stage) && !it.started_at && !terminal && it.level === 'task') { it.started_at = o.at; it.start_basis = 'observed'; it.start_source = o.source; }
        // A Codex launch (`meta.launch`) has no `dispatch_ended`: its run is imported from Codex's rollout, so it opens no span.
        if (o.source === 'hook' && !o.meta.launch) { const sp = { from: o.at, to: null, agent: o.agentId ?? null, stage: o.meta.stage ?? null }; it.hook_spans.push(sp); if (o.meta.stage === 'fix') it.fix_spans.push(sp); }
        if (it.state === 'planned') it.state = 'in_progress';
        break;
      case 'first_commit': if (!it.first_commit_at) { it.first_commit_at = o.at; it.first_commit_source = o.source; } if (it.state === 'planned') it.state = 'in_progress'; break;
      case 'done':
        // Review fix: a non-task `done` only counts as landing evidence when it is itself
        // basis === 'observed' — a scope/gate/receipt-proxy "done" is not a witnessed landing and
        // must not set landing_at or become the explicit completion the rollup below reads.
        if (it.level !== 'task') { if (o.basis === 'observed' && (!it.scope_since || o.at >= it.scope_since) && !explicitDone.has(it.item_id)) { explicitDone.set(it.item_id, o); it.landing_at = o.at; } break; }
        if (it.state === 'cancelled' && !it.reopened) { if (!it.flags.includes('invalid-chain')) { it.flags.push('invalid-chain'); counts.invalidChains++; } break; }
        // F12: `done_basis` reflects the occurrence's own basis (a proxy `done` stays a proxy) —
        // it is never hard-coded to 'observed', so downstream consumers can tell measured
        // completions from proxy evidence instead of every task done being promoted silently.
        if (!it.done_at) { it.done_at = o.at; it.done_basis = o.basis; it.done_sha = o.meta.git_sha ?? null; it.done_source = o.source; } it.state = 'done'; it.last_done_at = o.at; it.last_done_basis = o.basis; break;
      case 'cancelled':
        if (it.state === 'done' && !it.reopened) { if (!it.flags.includes('invalid-chain')) { it.flags.push('invalid-chain'); counts.invalidChains++; } break; }
        if (!it.cancelled_at) it.cancelled_at = o.at; if (it.state !== 'done') it.state = 'cancelled'; break;
      case 'reopened': it.last_reopen_at = o.at; if (!it.reopened) { it.reopened = true; it.flags.push('deferred-episode'); counts.deferredEpisodes++; } break;
      // Research-09: the hook (fix dispatch) and `backfill --git` ("address review N" commit) both
      // witness the same rework episode. A git rework whose commit falls inside a hook fix-dispatch
      // span (open or closed) for this item is that episode, not a second one — counted once.
      case 'rework_observed': if (!(o.source === 'git' && it.fix_spans.some((sp) => o.at >= sp.from && (sp.to == null || o.at <= sp.to)))) it.rework_count++; break;
      case 'dispatch_ended': {
        const sp = it.hook_spans.find((x) => x.to == null && (x.agent == null || x.agent === (o.agentId ?? null))); if (sp) sp.to = o.at;
        // Effort: this item's share of the dispatch's dollar cost (split across the items the dispatch was attributed to).
        // A dispatch with no cost (recorded before pricing, or by an older hook) or with a malformed one makes the item's total
        // incomplete: it is kept for display but never trained on or scored, so a rollout never mistakes part of a task for all of it.
        const ag = o.meta.agent;
        // The agent was later sent other tasks: this item carries their cost and they miss it (see the per-task pass below).
        if (ag?.crossed != null) markCostGap(it, 'crossed-into-another-task');
        const valid = ag && Number.isFinite(ag.cost_usd) && ag.cost_usd >= 0 && Number.isInteger(ag.split) && ag.split >= 1;
        if (!valid) { markCostGap(it, 'no-cost-recorded'); break; }
        {
          const share = ag.cost_usd / ag.split;
          it.cost_usd = (it.cost_usd ?? 0) + share; it.cost_agents++;
          if (ag.unpriced_models?.length) markCostGap(it, 'unpriced-model');
          // Zero-token host rows (`<synthetic>`) do not make a dispatch multi-model.
          const models = Object.entries(ag.usage ?? {}).filter(([, u]) => Object.values(u ?? {}).some((v) => v > 0)).map(([m]) => m); if (models.length === 1) it.cost_by_model[models[0]] = (it.cost_by_model[models[0]] ?? 0) + share;
          else if (models.length) it.cost_by_model.mixed = (it.cost_by_model.mixed ?? 0) + share;
        }
        break;
      }
      // A block is a span: `blocked` opens one unless one is already open, `unblocked` closes it. An `unblocked` with nothing open
      // cannot say when the block began, so it is ignored and counted rather than guessed into a span. time_blocked is a task
      // figure: a block record on a mission/campaign/case still opens its span (open items show it) and is counted apart.
      case 'blocked': if (it.level !== 'task') counts.nonTaskBlocks++; if (!it.blocked_spans.some((sp) => sp.to == null)) it.blocked_spans.push({ from: o.at, to: null }); break;
      case 'unblocked': { if (it.level !== 'task') counts.nonTaskBlocks++; const sp = it.blocked_spans.find((x) => x.to == null); if (sp) sp.to = o.at; else counts.strayUnblocked++; break; }
      // Defects describe the item that caused them; they never move its state. One entry per defect id (the CLI keeps the id
      // unique per item); a fix with no found on this item (retracted, or written by another producer) is counted, not attached.
      case 'defect_found': if (!it.defects.some((d) => d.defect === o.meta.defect)) it.defects.push({ defect: o.meta.defect, found_at: o.at, found_stage: o.meta.found_stage ?? null, severity: o.meta.severity ?? null, found_by: o.meta.found_by ?? null, fixed_at: null, fixed_sha: null }); break;
      case 'defect_fixed': { const d = it.defects.find((x) => x.defect === o.meta.defect); if (d && !d.fixed_at) { d.fixed_at = o.at; d.fixed_sha = o.meta.git_sha ?? null; } else if (!d) counts.orphanDefectFixes++; break; }
      default: if (DEFERRED.has(o.event)) { it.deferred_events++; counts.deferredEvents++; }
    }
  }
  // A hooked dispatch that never ended has an unmeasured share: the item's cost total is incomplete.
  for (const it of items.values()) if (it.hook_spans.some((sp) => sp.to == null)) markCostGap(it, 'dispatch-not-ended');
  // A task named in another dispatch's `crossed` list is incomplete too, and so is a task whose earliest hooked dispatch (by
  // start time) is a review or a fix round: the build is taken to have run where the hook did not record it (an unbound
  // session, or a builder outside Claude Code). Gate, merge and unclassified dispatches can be a task's own first work and
  // are not treated as a gap.
  for (const it of items.values()) {
    if (it.level !== 'task') continue;
    if (crossingUnreadable) markCostGap(it, 'crossing-unreadable');
    if (crossedIds.has(it.item_id)) markCostGap(it, 'crossed-into-another-task');
    const first = it.hook_spans.reduce((a, sp) => (a == null || sp.from < a.from ? sp : a), null);
    if (first && UNSTARTED_STAGES.has(first.stage)) markCostGap(it, 'first-dispatch-review-or-fix');
  }
  for (const it of items.values()) { it.estimates.sort((a, b) => a.revision - b.revision); it.estimate_original = estimateOriginal(it.estimates); }
  for (const level of ['mission', 'campaign']) {
    for (const it of items.values()) {
      if (it.level !== level) continue;
      const all = it.children.map((id) => items.get(id));
      const kids = all.filter((k) => !k.cancelled_in_plan);
      // F11 (part 2): the descendant-start derivation reads from every child, including
      // scope-cancelled ones — a `cancelled_in_plan` child's own `started_at` (set while it was
      // still in scope) must still be able to establish the parent's earliest historical start.
      // Only the "all terminal"/child_summary accounting below is restricted to non-scope-cancelled
      // (`kids`) children.
      const starts = all.map((k) => k.started_at).filter(Boolean).sort();
      it.started_at = starts[0] ?? null; it.start_basis = starts.length ? 'derived-child' : null;
      const s = { done: 0, cancelled: 0, open: 0, unknown: 0, cancelled_scope: all.length - kids.length };
      // F10: a child quarantined as `invalid-chain` is excluded from measurement entirely — its
      // `state` still reflects whichever terminal it reached first, but that terminal is not
      // trustworthy evidence of delivery or cancellation. Count it as open so it can never, by
      // itself, complete or all-cancel its parent.
      for (const k of kids) {
        if (k.flags.includes('invalid-chain')) { s.open++; continue; }
        if (k.state === 'done') s.done++; else if (k.state === 'cancelled') s.cancelled++; else if (k.seen || k.children.some((c) => items.get(c).seen)) s.open++; else s.unknown++;
      }
      it.child_summary = s;
      const allTerminal = kids.length > 0 && s.open === 0 && s.unknown === 0;
      const lastTerminal = kids.map((k) => k.done_at ?? k.cancelled_at).filter(Boolean).sort().pop() ?? null;
      const explicit = explicitDone.get(it.item_id);
      // F11 (part 1) + minor: all-terminal scope with zero *delivered* children is cancelled —
      // landing evidence never turns wholly cancelled throughput. Likewise, a parent whose entire
      // child set is scope-cancelled (`kids.length === 0`) has nothing left it could ever deliver,
      // so an explicit landing over an empty required-scope closes it as cancelled rather than
      // stalling it as PARENT-INCOMPLETE forever. Both checks run before the explicit-landing/done
      // branch below, so an explicit mission/campaign `done` can no longer paper over a child set
      // with nothing delivered.
      if ((allTerminal && s.done === 0) || (kids.length === 0 && explicit)) { it.state = 'cancelled'; it.cancelled_at = lastTerminal ?? explicit?.at ?? null; }
      else if (allTerminal && (explicit || level === 'campaign')) { it.state = 'done'; it.done_at = [explicit?.at, lastTerminal, it.membership_since].filter(Boolean).sort().pop(); it.done_basis = explicit ? explicit.basis : 'derived-child'; it.done_sha = explicit?.meta?.git_sha ?? null; }
      else if (allTerminal) { it.flags.push('awaiting-landing'); it.state = 'in_progress'; counts.awaitingLanding++; }
      else if (explicit) { it.flags.push('PARENT-INCOMPLETE'); it.state = 'in_progress'; it.done_at = null; counts.parentIncomplete++; }
      // Review fix: `kids.some((k) => k.seen)` fired on a bare `created`-only occurrence (`seen` is
      // set the moment ANY occurrence lands, not just a non-planned one) and wrongly promoted a
      // register-only parent to `in_progress`. Promotion now requires real progress — an observed
      // descendant start, or a child that has itself moved past `planned` (in_progress/done/cancelled).
      else if (it.state === 'planned' && (starts.length > 0 || kids.some((k) => k.state !== 'planned'))) it.state = 'in_progress';
      if (s.cancelled > 0 && s.done > 0) it.flags.push('partial-cancelled');
      if (it.state !== 'planned') it.seen = true;
    }
  }
  for (const it of items.values()) {
    it.estimate_latest = estimateLatest(it.estimates, it.started_at); delete it.seen;
    // Research-09 split of the task cycle: agent time = union of the hook's dispatch spans up to the
    // merge; review wait = merge − the last dispatch that ended before it (the human/lead part).
    // Both null unless the hook witnessed the task (a CLI-only task has no spans, never a guess).
    it.agent_span_s = null; it.review_wait_s = null;
    if (it.level === 'task' && it.done_at && it.hook_spans.length) {
      const doneT = Date.parse(it.done_at);
      const closed = it.hook_spans.filter((sp) => sp.to && Date.parse(sp.to) <= doneT).map((sp) => [Date.parse(sp.from), Date.parse(sp.to)]).sort((a, b) => a[0] - b[0]);
      if (closed.length) {
        let total = 0, [cs, ce] = closed[0];
        for (const [a, b] of closed.slice(1)) { if (a <= ce) ce = Math.max(ce, b); else { total += ce - cs; [cs, ce] = [a, b]; } }
        total += ce - cs;
        it.agent_span_s = total / 1000; it.review_wait_s = (doneT - Math.max(...closed.map(([, b]) => b))) / 1000;
      }
    }
    it.blocked_since = it.blocked_spans.find((sp) => sp.to == null)?.from ?? null;
    // Over a measured task cycle (observed start → done): time blocked = union of block spans clipped to the cycle (an open span
    // ends at done). Null when the task has no block record at all — most orchestrators never record blocks, so 0 would be a
    // false claim. Flow efficiency = agent time ÷ cycle time, capped at 1; the orchestrator's own work is not a dispatch, so it
    // is a lower bound on the share of the cycle spent working.
    it.blocked_s = null; it.flow_efficiency = null;
    if (it.level === 'task' && it.start_basis === 'observed' && it.started_at && it.done_at) {
      const s0 = Date.parse(it.started_at), s1 = Date.parse(it.done_at), cycle = (s1 - s0) / 1000;
      if (cycle >= 0 && it.blocked_spans.length) {
        const clipped = it.blocked_spans.map((sp) => [Math.max(s0, Date.parse(sp.from)), Math.min(s1, sp.to ? Date.parse(sp.to) : s1)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
        let total = 0, end = -Infinity;
        for (const [a, b] of clipped) { if (b <= end) continue; total += b - Math.max(a, end); end = b; }
        it.blocked_s = total / 1000;
      }
      if (cycle > 0 && it.agent_span_s != null) it.flow_efficiency = Math.min(1, it.agent_span_s / cycle);
    }
  }
  return { items, counts };
}

/** Membership is effective-time data; first registration describes historical v1 scope.
 * Later versions apply at their explicit at, including keep-missing behavior. */
function catalogueAt(plan, at) {
  const versions = [...(plan.versions ?? [])].sort((a, b) => a.version - b.version);
  if (!versions.length) return plan.items;
  let rows = [], scopeSince = new Map(), membershipSince = new Map();
  const descendants = (items, parent) => {
    const ids = new Set([parent]);
    for (let pass = 0; pass < items.length; pass++) for (const i of items) if (!i.cancelled && ids.has(i.parent_item_id)) ids.add(i.item_id);
    ids.delete(parent); return ids;
  };
  for (let n = 0; n < versions.length; n++) {
    const v = versions[n]; if (n > 0 && new Date(v.at).toISOString() > at) break;
    const next = mergeCatalogue(rows, v.items, { keepMissing: Boolean(v.keep_missing) });
    if (n > 0) for (const parent of next.filter((i) => i.level !== 'task')) {
      const before = descendants(rows, parent.item_id), after = descendants(next, parent.item_id);
      if ([...after].some((id) => !before.has(id)) || [...before].some((id) => !after.has(id))) membershipSince.set(parent.item_id, new Date(v.at).toISOString());
      if ([...after].some((id) => !before.has(id))) scopeSince.set(parent.item_id, new Date(v.at).toISOString());
    }
    rows = next;
  }
  // A renamed task is one row: the row its earlier id left behind is not a second task.
  const idIn = itemMapper(plan, rows);
  return rows.filter((i) => idIn(i.item_id) === i.item_id).map((i) => ({ ...i, scope_since: scopeSince.get(i.item_id) ?? null, membership_since: membershipSince.get(i.item_id) ?? null }));
}

/** The last snapshot only, replayed with no end: the cost outputs (`cost_gaps`, `hook_spans`) of every item, without the
 * per-boundary first-completion replay that `buildTimelines` adds for clocks. */
const NO_END = '9999-12-31T23:59:59.999Z';
export const costTimeline = ({ occurrences, plan }) => reduceTimelineSnapshot({ occurrences: [...occurrences].sort(replayOrder), plan: { ...plan, run_items: plan.items, items: catalogueAt(plan, '9999-12-31T23:59:59.998Z') }, end: NO_END }).items;

export function buildTimelines({ occurrences, plan, end }) {
  const endIso = new Date(end).toISOString();
  const ordered = [...occurrences].sort(replayOrder);
  const boundaries = [...new Set([...ordered.map((o) => o.at), ...(plan.versions ?? []).slice(1).map((v) => new Date(v.at).toISOString())])].filter((t) => t < endIso).sort();
  const first = new Map();
  // Pure replay of readable evidence, not an additional ledger or transaction.
  for (const at of boundaries) {
    const cut = new Date(Date.parse(at) + 1).toISOString();
    const snap = reduceTimelineSnapshot({ occurrences: ordered.filter((o) => o.at <= at), plan: { ...plan, run_items: plan.items, items: catalogueAt(plan, at) }, end: cut });
    for (const it of snap.items.values()) if (it.state === 'done' && !first.has(it.item_id)) {
      first.set(it.item_id, { started_at: it.started_at, start_basis: it.start_basis, start_source: it.start_source, done_at: it.done_at, done_basis: it.done_basis, done_sha: it.done_sha, done_source: it.done_source, landing_at: it.landing_at, children: [...it.children] });
    }
  }
  const endpoint = new Date(Date.parse(endIso) - 1).toISOString();
  const result = reduceTimelineSnapshot({ occurrences: ordered, plan: { ...plan, run_items: plan.items, items: catalogueAt(plan, endpoint) }, end: endIso });
  for (const it of result.items.values()) {
    it.current_scope = { state: it.state, started_at: it.started_at, done_at: it.done_at, landing_at: it.landing_at, child_summary: { ...it.child_summary }, pending: it.level !== 'task' && it.state !== 'done' && it.state !== 'cancelled' };
    it.first_completion = first.get(it.item_id) ?? null;
    if (it.first_completion) {
      // Compatibility clocks ALWAYS describe first delivery; state/children describe the endpoint.
      const { children, ...clocks } = it.first_completion; Object.assign(it, clocks);
      if (it.level !== 'task' && it.current_scope.pending) it.flags.push('scope-pending-after-first-completion');
    }
    it.estimate_latest = estimateLatest(it.estimates, it.started_at);
  }
  return result;
}
