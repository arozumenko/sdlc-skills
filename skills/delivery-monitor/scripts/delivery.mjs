#!/usr/bin/env node
// STDLIB ONLY. delivery-monitor CLI (spec §6.5). Thin dispatcher over scripts/lib/*.
import { realpathSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliError, currentSession, isInputError, deliveryDir, nowIso, profilePath, sha256, resolveOwnerRepo } from './lib/paths.mjs';
import { snapshot, writeBinding } from './lib/history.mjs';
import { hasNotice, noticeText, openNotices, stepBudgetProblem, taskNoticeId } from './lib/notices.mjs';
import { noticesOn } from './lib/step-notices.mjs';
import { NONE_BOUND_BY, cliPath, planLinkProblem } from './lib/plan-link.mjs';
import { planCheck } from './lib/plan-check.mjs';
import { DEFECT_EVENTS, DEFECT_SEVERITIES, DEFECT_STAGES, EVENTS, appendObservation, factKey, makeObservation, readRaw, resolveObservations } from './lib/events.mjs';
import { assignIds, canonicalHash, estimateStatus, extractPlanBlock, listRuns, loadRun, mergeCatalogue, planDelta, registrationObservations, runIdOf, saveRun, toCatalogue, validateIds, validatePlan, validateSupersedes } from './lib/plan.mjs';
import { composeRenames, itemMapper, reusedId, underCurrentIds } from './lib/renames.mjs';
import { importTasksMarkdown } from './lib/plan-markdown.mjs';
import { commitTime, firstCommitContaining, git, relPath } from './lib/git.mjs';
import { deriveGitObservations } from './lib/git-backfill.mjs';
import { PR_LIMIT, derivePrObservations, readMergedPrs } from './lib/pr-backfill.mjs';
import { disputedText, knownFactories, planAgents, planFactories, planParticipants, rosterNews, rosterNewsText, versionFactories } from './lib/plan-agents.mjs';
import { assemble, renderMarkdown, renderHtml, renderStatus, renderBudgetCoverage, budgetCheckText, SCHEMA } from './lib/report.mjs';
import { HOUSEKEEPING_TYPE } from './lib/steps.mjs';
import { traceReport } from './lib/trace.mjs';
import { renderTrace } from './lib/trace-text.mjs';
import { declareLink } from './lib/declare.mjs';
import { episodeOf } from './lib/timeline.mjs';
import { doctorReport, hookRel, skillRootOf } from './install-hooks.mjs';
import { CALIBRATION_FILE, buildCalibration, collect, fillEstimates, readCalibration } from './lib/calibrate.mjs';
import { loadPricesChecked, pricesAge, pricesStaleText } from './lib/cost.mjs';
import { renderSpend, spendReport, statusSpend } from './lib/spend.mjs';
import { attributeSpend, renderAttribution } from './lib/attribution.mjs';
import { BUDGET_GUARD_NOTE, budgetCheckState, budgetSummary, canonicalBudgetItem } from './lib/budget.mjs';
import { tombstone } from './lib/dispatches.mjs';
import { backfillTranscripts, coverage } from './lib/transcript-backfill.mjs';
import { backfillLinks } from './lib/links-backfill.mjs';
import { linksList, renderLinksList } from './lib/links-list.mjs';
import { defaultCodexDir, importCodex } from './lib/codex-import.mjs';

export const SKILL_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI_EVENTS = ['dispatched', 'done', 'cancelled', 'blocked', 'unblocked', 'reopened', 'review_requested', 'review_returned', 'review_approved', 'first_commit', 'defect_found', 'defect_fixed'];
const TERMINAL_HISTORY_EVENTS = ['done', 'cancelled', 'reopened'];
const out = (io, s) => io.stdout.write(`${s}\n`);
const isoOrThrow = (s, flag) => { if (Number.isNaN(Date.parse(s))) throw cliError('USAGE', `invalid ${flag} ${s}`); return new Date(s).toISOString(); };
/** A bare `--flag` with no argument (parseArgs sets it to boolean true) is user input, not a crash —
 * fail it as USAGE before it reaches path.resolve/Number/Date.parse, some of which throw plain
 * TypeErrors (not cliError) on a boolean and would otherwise fall through to INTERNAL/exit 1. */
const requireValue = (f, name) => { if (f[name] === true) throw cliError('USAGE', `--${name} requires a value`); return f[name]; };
/** plan register --from <file> must reject a directory (EISDIR would otherwise reach INTERNAL). */
const requireFile = (path) => { if (!existsSync(path)) throw cliError('USAGE', `no such file ${path}`); if (!statSync(path).isFile()) throw cliError('USAGE', `${path} is not a file`); };

export function parseArgs(argv) {
  const o = { cmd: argv[0] ?? null, sub: null, positional: [], flags: {} };
  const rest = argv.slice(1);
  if (rest[0] && !rest[0].startsWith('--') && ['plan', 'session', 'profile', 'history'].includes(o.cmd)) o.sub = rest.shift();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('--')) { const v = rest[i + 1]; if (v === undefined || v.startsWith('--')) o.flags[a.slice(2)] = true; else { o.flags[a.slice(2)] = v; i++; } }
    else o.positional.push(a);
  }
  return o;
}

export function resolveRun(repo, flag) {
  if (flag) { const r = loadRun(repo, flag); if (!r) throw cliError('NO-PLAN', `no registered run ${flag}`); return r; }
  const open = listRuns(repo).filter((r) => r.status === 'open');
  if (!open.length) throw cliError('NO-PLAN', 'no open plan in this repo — run plan register');
  if (open.length > 1) throw cliError('AMBIGUOUS-PLAN', `pass --plan: ${open.map((r) => r.run).join(',')}`);
  return open[0];
}
export function resolveRef(run, ref, { allowCancelled = false } = {}) {
  const hit = run.items.filter((i) => i.ref === ref || i.item_id === ref);
  if (hit.length !== 1) throw cliError('USAGE', `unknown ref ${ref} in ${run.run}`);
  if (hit[0].cancelled && !allowCancelled) throw cliError('USAGE', `${ref} is cancelled in the current plan version; pass --allow-cancelled`);
  return hit[0];
}

/** history = the item's current occurrences sorted by at ([{event, at}]); returns null when ok, else the reason.
 * M1 rules only: done after cancelled (no later reopened) is invalid, cancelled after done (no later
 * reopened) is invalid, reopened is invalid unless the item is currently terminal. Re-submitting the
 * SAME event that already produced the current terminal state (a retry or a --revision correction) is
 * the same occurrence, not a transition, and is always valid — the fold below only ever reaches a
 * "done"/"cancelled" state via that same event, so `event === state` never trips the guards. */
export function validateTransition(history, event) {
  // Defect and block events describe the item, they never move it: allowed in any state (a defect is usually found after done).
  if (DEFECT_EVENTS.includes(event) || event === 'blocked' || event === 'unblocked') return null;
  let state = 'open';
  for (const h of history) { if (TERMINAL_HISTORY_EVENTS.includes(h.event) && h.event !== 'reopened') state = h.event; else if (h.event === 'reopened') state = 'open'; }
  if (event === 'done' && state === 'cancelled') return 'done after cancelled without reopened';
  if (event === 'cancelled' && state === 'done') return 'cancelled after done without reopened';
  if (event === 'reopened' && state === 'open') return 'reopened when the item is not terminal';
  return null;
}

/** The defect pair stays in order: a fix closes a defect this item already has (an active defect_found with the same id, not
 * later than the fix), and a defect_found (or its correction) may not move past an active fix of the same defect — either way
 * the replay would leave an orphan fix and a defect open forever. */
function validateDefectPair(observations, item, rec) {
  const pair = (event) => observations.find((o) => o.item_id === item.item_id && o.event === event && o.status === 'active' && o.meta?.defect === rec.meta.defect);
  if (rec.event === 'defect_found') {
    const fixed = pair('defect_fixed');
    return fixed && rec.at > fixed.at ? `defect_found ${rec.meta.defect} (${rec.at}) would follow its defect_fixed (${fixed.at}) — correct or retract the fix first` : null;
  }
  const found = pair('defect_found');
  if (!found) return `defect_fixed ${rec.meta.defect} has no defect_found on this item — record the defect on the item that caused it first`;
  if (rec.at < found.at) return `defect_fixed ${rec.meta.defect} (${rec.at}) precedes its defect_found (${found.at})`;
  return null;
}

/** Sorted {event, at} occurrences for the M1 state machine (done/cancelled/reopened only). */
function itemHistory(observations, item) {
  return observations.filter((o) => o.item_id === item.item_id && TERMINAL_HISTORY_EVENTS.includes(o.event)).sort((a, b) => a.at.localeCompare(b.at)).map((o) => ({ event: o.event, at: o.at }));
}
/** F10.3: the terminal state an item is currently in, from the same history validateTransition folds over. */
function terminalState(observations, item) {
  let state = 'open';
  for (const h of itemHistory(observations, item)) { if (h.event === 'done' || h.event === 'cancelled') state = h.event; else if (h.event === 'reopened') state = 'open'; }
  return state;
}

function emitRegistration(repo, io, { run, delta, token, at, createdAtOf, now, active, records = null }) {
  for (const i of [...delta.created, ...delta.estimated.map((e) => e.item)]) i.estimate_revision = active.filter((o) => o.plan === run.run && o.item_id === i.item_id && o.event === 'estimated').length;
  const recs = records ?? registrationObservations({ run, version: run.version, delta, token, at, createdAtOf, now });
  let conflicts = 0;
  for (const r of recs) { const res = appendObservation(repo, r, { now }); out(io, `${res.result} ${res.observation_id}`); if (res.result === 'ID-CONFLICT') conflicts++; }
  return conflicts;
}

/** The top of the worktree or checkout the command runs in, which may have an install of its own. */
const checkoutOf = (repo) => git(repo, ['rev-parse', '--show-toplevel']) ?? repo;
/** `--roster` and `--agents` say which agents the caller expects; they do not choose them. */
function requireAgents(plan, expected) {
  if (!expected) return;
  const asked = [...new Set(String(expected).split(',').map((s) => s.trim()).filter(Boolean))].sort(), now = [...planAgents(plan)].sort();
  if (asked.join() !== now.join()) throw cliError('USAGE', `roster must equal installed participating-factory union: ${now.join(',') || 'none'}`);
}
function cmdPlanRegister(repo, f, io, now) {
  const file = requireValue(f, 'from') ? resolve(repo, f.from) : null, token = f.id;
  if (!file || !token) throw cliError('USAGE', 'plan register needs --from <file> --id <token>');
  requireFile(file);
  const text = readFileSync(file, 'utf8');
  let obj = extractPlanBlock(text);
  if (!obj) {
    if (!f.campaign || !f.run || !f['observation-start']) throw cliError('USAGE', 'markdown import needs --campaign --run --observation-start');
    const { plan: imported, warnings } = importTasksMarkdown(text, { campaign_id: f.campaign, run_id: f.run, version: Number(f.version ?? 1), observation_start: isoOrThrow(f['observation-start'], '--observation-start'), integration_ref: f['integration-ref'] ?? 'main' });
    for (const w of warnings) io.stderr.write(`WARN ${w}\n`);
    obj = imported;
    if (!f.yes) { out(io, '```json delivery-plan'); out(io, JSON.stringify(obj, null, 2)); out(io, '```'); out(io, `DRY-RUN ${runIdOf(obj)} v${obj.version} — re-run with --yes to register`); return 0; }
  }
  const checkout = checkoutOf(repo);
  let errs = validatePlan(obj, { factories: knownFactories(repo, { checkout }) }); if (errs.length) throw cliError('SCHEMA-INVALID', errs[0]);
  const full = assignIds(obj); errs = validateIds(full); if (errs.length) throw cliError('SCHEMA-INVALID', errs[0]);
  // The retry digest is taken from the plan as written, before calibrated estimates are filled in, so a retry is recognised
  // even though the fill stamps the current time.
  const runId = runIdOf(full), digest = sha256(`${token}\n${canonicalHash(full)}`);
  const prev = loadRun(repo, runId);
  const { active } = resolveObservations(repo);

  // 1. Identical retry → re-emit the saved observations verbatim (they SKIP against the ledger).
  // F9: this must SKIP even after the run has moved on to a later version, since events.mjs's
  // semantic identity deliberately excludes meta.version — replaying the byte-identical saved
  // records is unaffected by any intervening re-cut.
  const req = prev?.requests?.[token];
  if (req && req.digest === digest) {
    const ver = prev.versions.find((v) => v.version === req.version);
    const before = prev.versions.filter((v) => v.version < req.version).sort((a, b) => b.version - a.version)[0];
    const delta = planDelta(before?.items ?? [], ver.items, { keepMissing: req.keep_missing });
    const conflicts = emitRegistration(repo, io, { run: prev, delta, token, at: req.at, createdAtOf: (i) => req.created[i.item_id] ?? null, now, active, records: req.observations });
    out(io, `PLAN ${runId} v${req.version} (retry) items=${prev.items.length}`);
    if (conflicts) throw cliError('ID-CONFLICT', `${conflicts} registration observation(s) conflict`);
    bindCaller(repo, runId, f, io, now, 'retry');
    return 0;
  }
  if (req) throw cliError('ID-CONFLICT', `registration token ${token} reused with different input`);

  // 2. New request.
  if (prev && full.version <= prev.version) throw cliError('USAGE', `version must exceed ${prev.version} for ${runId}`);
  if (prev && full.version > 1 && !f.at) throw cliError('USAGE', 're-cut requires --at <effective iso>');
  // R2/F16: supersedes is a within-run re-cut mapping — supersedes.run must equal this run's own id
  // (the predecessor version of the SAME run). validateSupersedes checks the predecessor match, that
  // every mapping key/value exists, injectivity, and that non-identity entries are genuine 1:1
  // renames (not a merge/split in disguise). Any violation is user input that cannot be registered
  // as declared → MIGRATION-REQUIRED, never silently ignored.
  if (full.supersedes) {
    const supErrs = validateSupersedes(full, prev?.items ?? []);
    if (supErrs.length) throw cliError('MIGRATION-REQUIRED', supErrs[0]);
  }
  // Rebuild only for a new, writing registration. Retries never even read the table.
  let calibrationNote = f['no-calibrate'] ? 'CALIBRATION disabled (--no-calibrate)' : null;
  if (!f['no-calibrate'] && !f['dry-run']) {
    try { rebuildCalibration(repo, { now }); }
    catch (e) {
      if (e.code === 'NO-EVENTS') calibrationNote = `CALIBRATION none: ${e.reason}`;
      else if (e.code === 'PRICES-INVALID') {
        io.stderr.write(`WARN PRICES-INVALID ${e.problem}; calibration not rebuilt\n`);
        calibrationNote = 'CALIBRATION none: prices invalid; calibration not rebuilt';
      } else if (e.code === 'ATTRIBUTION-UNAVAILABLE') {
        io.stderr.write(`WARN ATTRIBUTION-UNAVAILABLE ${e.reason}; calibration not rebuilt\n`);
        calibrationNote = 'CALIBRATION none: attribution unavailable; calibration not rebuilt';
      } else throw e;
    }
  }
  const calib = f['no-calibrate'] ? null : readCalibration(repo);
  const fill = fillEstimates(full, calib, { now, prevItems: prev?.items ?? [], renameMap: full.supersedes?.item_map ?? null });
  const next = toCatalogue(full, { version: full.version });

  const renameMap = full.supersedes
    ? Object.fromEntries(Object.entries(full.supersedes.item_map ?? {}).filter(([oldId, newId]) => oldId !== newId))
    : null;

  const reused = prev && reusedId(prev, renameMap, next);
  if (reused) throw cliError('ITEM-ID-REUSED', `${reused.id} is an earlier id of ${reused.now}, so its history belongs to that task; give the new task another ref or item_id`);

  const at = f.at ? isoOrThrow(requireValue(f, 'at'), '--at') : nowIso(now);
  const sourceHead = git(repo, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const rel = relPath(repo, file); const tracked = git(repo, ['ls-files', '--error-unmatch', rel]) != null;
  const created = {};
  const createdAtOf = (i) => {
    if (f['created-at']) return (created[i.item_id] = { at: isoOrThrow(f['created-at'], '--created-at') });
    if (!tracked || !sourceHead) return null;
    const c = firstCommitContaining(repo, sourceHead, rel, i.ref); if (c) created[i.item_id] = c; return c;
  };
  const keepMissing = Boolean(f['keep-missing']);
  const rawDelta = planDelta(prev?.items ?? [], next, { keepMissing, renameMap });
  // F10.3: removing delivered scope never cancels its history — an item already `done` when it drops
  // out of the catalogue is counted as scope_removed_delivered, not emitted as a `cancelled` fact.
  const known = prev ? underCurrentIds(prev, active) : active;
  const scopeRemovedDelivered = rawDelta.cancelled.filter((i) => terminalState(known, i) === 'done');
  const delta = { ...rawDelta, cancelled: rawDelta.cancelled.filter((i) => terminalState(known, i) !== 'done') };

  if (f['dry-run']) { out(io, `DRY-RUN ${runId} v${full.version} created=${delta.created.length} estimated=${delta.estimated.length} cancelled=${delta.cancelled.length} scope_removed_delivered=${scopeRemovedDelivered.length}`); return 0; }
  const factories = f.factories ? String(f.factories).split(',') : [full.factory];
  if (!factories.includes(full.factory)) throw cliError('USAGE', 'participating factories must include plan factory');
  const taking = planParticipants(repo, factories, { checkout }); requireAgents(taking, f.roster);
  // F10.3 (continuation): mergeCatalogue (plan.mjs, unmodified) has no notion of ledger state, so it
  // marks every item missing from `next` as `cancelled: true`. Patch the delivered-removed subset
  // back to `cancelled: false, removed_delivered: true` here — that keeps resolveRef accepting them
  // (it only refuses `cancelled` items) and, on the *next* re-cut, keeps planDelta's own
  // `if (old.cancelled) reopened.push(i)` check from firing when the item is re-added (old.cancelled
  // is false), so a re-add never mints a spurious `reopened` for an item whose true state is `done`.
  // An item present in `next` again gets a fresh row straight from `next` with no `removed_delivered`
  // field, so the flag is naturally cleared once the item is back in scope.
  const mergedItems = mergeCatalogue(prev?.items ?? [], next, { keepMissing, renameMap });
  const removedDeliveredIds = new Set(scopeRemovedDelivered.map((i) => i.item_id));
  for (const i of mergedItems) if (removedDeliveredIds.has(i.item_id)) { i.cancelled = false; i.removed_delivered = true; }
  const renames = composeRenames(prev, renameMap, mergedItems);
  const rec = {
    run: runId, campaign_id: full.campaign_id, run_id: full.run_id, version: full.version, factory: full.factory, status: 'open',
    registered_at: prev?.registered_at ?? nowIso(now), updated_at: nowIso(now), observation_start: full.observation_start, source_epoch: full.source_epoch, mission_kind: full.mission_kind, branch_map: full.branch_map ?? null, branch_prefix: full.branch_prefix ?? null,
    source: { path: file, rel, sha256: sha256(text), head: sourceHead }, canonical_sha256: canonicalHash(full), ...taking,
    ...(Object.keys(renames).length ? { budget_item_map: renames } : {}),
    import: full.import ?? null, supersedes: full.supersedes ?? null, items: mergedItems,
    versions: [...(prev?.versions ?? []), { version: full.version, at, keep_missing: keepMissing, canonical_sha256: canonicalHash(full), items: next, ...versionFactories(taking, prev?.versions ?? []) }],
    requests: { ...(prev?.requests ?? {}) },
  };
  mkdirSync(deliveryDir(repo), { recursive: true });
  for (const i of delta.created) created[i.item_id] = createdAtOf(i) ?? { at: nowIso(now) };
  for (const i of [...delta.created, ...delta.estimated.map((e) => e.item)]) i.estimate_revision = active.filter((o) => o.plan === runId && o.item_id === i.item_id && o.event === 'estimated').length;
  const observations = registrationObservations({ run: rec, version: full.version, delta, token, at, createdAtOf: (i) => created[i.item_id], now });
  rec.requests[token] = { digest, version: full.version, at, source_head: sourceHead, keep_missing: keepMissing, created, observations };
  saveRun(repo, rec, hist(io, 'register', now));
  const conflicts = emitRegistration(repo, io, { run: rec, delta, token, at, createdAtOf: (i) => created[i.item_id], now, active, records: observations });
  const st = next.map((i) => estimateStatus(i.estimate));
  out(io, `PLAN ${runId} v${full.version} items=${next.length} created=${delta.created.length} estimated=${delta.estimated.length} stale-acceptance=${delta.estimated.filter((e) => e.stale).length} cancelled=${delta.cancelled.length} reopened=${delta.reopened.length} accepted=${st.filter((s) => s === 'accepted').length} unaccepted=${st.filter((s) => s === 'unaccepted').length} unestimated=${st.filter((s) => s === 'none').length} scope_removed_delivered=${scopeRemovedDelivered.length}`);
  if (calibrationNote) out(io, calibrationNote);
  if (calib || fill.kept) out(io, `CALIBRATED filled=${fill.filled} kept=${fill.kept} planner=${fill.planner} no-cell=${fill.no_cell} samples=${calib?.cal.samples ?? 0} (${calib ? `${CALIBRATION_FILE} ${calib.sha256.slice(0, 12)}` : 'no calibration table'})`);
  if (conflicts) throw cliError('ID-CONFLICT', `${conflicts} registration observation(s) conflict with existing records`);
  // The hooks skip an agent that no plan admits, and stay silent about it.
  const { disputed, without } = rosterNews(repo, { checkout })(rec);
  if (disputed.length) io.stderr.write(`WARN ROSTER-DISPUTED: ${disputedText(disputed)} ${disputed.length === 1 ? 'is left out of the plan: its work is' : 'are left out of the plan: their work is'} not recorded on it. Repair the install record, or give ${disputed.length === 1 ? 'it' : 'each'} to one factory in it or in the profile, then run \`plan roster --plan ${runId}\`.\n`);
  if (without.length) io.stderr.write(`WARN ROSTER-EMPTY: no agent of ${without.join(', ')} is installed in this project. The plan is registered; the dispatch hook records ${planAgents(rec).size ? 'none of its dispatches' : 'no dispatch'} and the budget guard checks none until agents are installed and \`plan roster\` is run again.\n`);
  bindCaller(repo, runId, f, io, now, 'register');
  return 0;
}

/** Shared ledger-to-table pipeline. No samples and invalid prices leave the saved table untouched. */
function rebuildCalibration(repo, { now, halfLife, write = true }) {
  const prices = loadPricesChecked(repo);
  if (prices.problem) {
    const error = cliError('PRICES-INVALID', `${prices.problem}; dispatches priced while it was broken are recorded as unpriced and left out`);
    error.problem = prices.problem;
    throw error;
  }
  const { samples, landed, left_out } = collect(repo, { now });
  const leftOut = `${landed - samples.length} of ${landed}`, why = Object.entries(left_out).map(([k, n]) => `${k}=${n}`).join(' ');
  if (!samples.length) {
    const reason = landed ? `no landed task with a complete measured cost: ${leftOut} left out (${why}); the reasons are in SKILL.md, "Effort calibration"` : 'no landed task yet: the Claude dispatch hook records cost on dispatch_ended';
    const error = cliError('NO-EVENTS', reason); error.reason = reason; throw error;
  }
  const cal = buildCalibration(samples, { now, ...(halfLife ? { halfLifeDays: halfLife } : {}), pricesAsOf: prices.asOf });
  const text = `${JSON.stringify(cal, null, 2)}\n`;
  if (write) {
    mkdirSync(deliveryDir(repo), { recursive: true });
    // Atomic replace: two sessions may register at once, and a reader must never see a half-written table.
    const target = resolve(deliveryDir(repo), CALIBRATION_FILE), tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, text); renameSync(tmp, target);
  }
  return { cal, text, landed, leftOut, why };
}

/** Optional manual rebuild or inspection, with --dry-run, --json and --half-life <days>. */
function cmdCalibrate(repo, p, io, now) {
  // Display only: cents above $1, two significant digits below (the file keeps full precision).
  const usd = (x) => (x == null ? "-" : x >= 1 ? x.toFixed(2) : String(Number(x.toPrecision(2))));
  const f = p.flags;
  const halfLife = f['half-life'] != null ? Number(requireValue(f, 'half-life')) : undefined;
  if (halfLife !== undefined && !(halfLife > 0)) throw cliError('USAGE', '--half-life must be a positive number of days');
  const { cal, text, landed, leftOut, why } = rebuildCalibration(repo, { now, halfLife, write: !f['dry-run'] });
  if (f.json) { io.stdout.write(text); }
  else {
    const b = cal.class_bounds_usd;
    out(io, `CALIBRATION samples=${cal.samples} half-life=${cal.half_life_days}d classes=${b ? `E1<=$${usd(b[0])} E2<=$${usd(b[1])} E3<=$${usd(b[2])} E4>$${usd(b[2])}` : 'none (fewer than 12 samples)'}`);
    if (landed > cal.samples) out(io, `LEFT-OUT ${leftOut} landed tasks: ${why}`);
    out(io, '| cell | n | p20 $ | p50 $ | p80 $ | return rate | class |'); out(io, '|---|---|---|---|---|---|---|');
    for (const [k, c] of Object.entries(cal.cells)) out(io, `| ${k} | ${c.n}${c.n < cal.min_n ? ' (too few)' : ''} | ${usd(c.p20_usd)} | ${usd(c.p50_usd)} | ${usd(c.p80_usd)} | ${c.return_rate} | ${c.effort_class ?? '-'} |`);
    for (const o of cal.outliers) out(io, `OUTLIER ${o.run} ${o.ref} $${usd(o.cost_usd)} vs ${o.cell} p50 $${usd(o.p50_usd)} (x${o.ratio})`);
  }
  if (f['dry-run']) { if (!f.json) out(io, 'DRY-RUN not written'); return 0; }
  if (!f.json) out(io, `WROTE ${resolve(deliveryDir(repo), CALIBRATION_FILE)}`);
  return 0;
}

/** History options for a state write: the first failure reason is kept on io and printed once by main. */
const hist = (io, by, now) => ({ by, now, onHistoryError: (reason) => { io.historyError ??= reason; } });
/** A consumer project, 2026-10-08: no orchestrator ever ran `session set`, so the hook recorded nothing for 8 of 9 plans. Registering a plan
 * from inside Claude Code binds the calling session (subagents share the parent's CLAUDE_CODE_SESSION_ID) — the session that registers
 * the plan is the one about to dispatch it. `--no-bind` opts out; outside Claude Code there is nothing to bind and a NOTE says so. */
function bindCaller(repo, runId, f, io, now, by) {
  if (f['no-bind']) return;
  const me = currentSession(io.env);
  if (!me) { out(io, `NOTE session not bound (no CLAUDE_CODE_SESSION_ID) — the orchestrating Claude session runs: delivery.mjs session set --plan ${runId}`); return; }
  writeBinding(repo, me.host, me.session, runId, now, hist(io, by, now));
  out(io, `SESSION ${me.host}:${me.session} -> ${runId}`);
}

function defectMeta(ev, f) {
  const defect = requireValue(f, 'defect');
  if (defect == null || !String(defect).trim()) throw cliError('USAGE', `${ev} needs --defect <id> (the defect's id in your tracker)`);
  if (ev === 'defect_fixed') {
    if (['found-stage', 'severity', 'found-by'].some((k) => f[k] != null)) throw cliError('USAGE', '--found-stage/--severity/--found-by belong to defect_found');
    return { defect: String(defect) };
  }
  const stage = requireValue(f, 'found-stage'), severity = requireValue(f, 'severity'), foundBy = requireValue(f, 'found-by');
  if (stage == null) throw cliError('USAGE', `defect_found needs --found-stage ${DEFECT_STAGES.join('|')}`);
  if (!DEFECT_STAGES.includes(stage)) throw cliError('USAGE', `invalid --found-stage ${stage}; expected ${DEFECT_STAGES.join('|')}`);
  if (severity != null && !DEFECT_SEVERITIES.includes(severity)) throw cliError('USAGE', `invalid --severity ${severity}; expected ${DEFECT_SEVERITIES.join('|')}`);
  return { defect: String(defect), found_stage: stage, severity: severity ?? null, found_by: foundBy == null ? null : String(foundBy) };
}

function buildEvent(repo, run, item, ev, f, token, now) {
  if (!CLI_EVENTS.includes(ev) || !EVENTS.includes(ev)) throw cliError('USAGE', `unknown event ${ev}; expected one of ${CLI_EVENTS.join('|')}`);
  const revision = f.revision != null ? Number(requireValue(f, 'revision')) : 0;
  if (!Number.isInteger(revision) || revision < 0) throw cliError('USAGE', 'invalid --revision');
  let at = f.at ? isoOrThrow(requireValue(f, 'at'), '--at') : null; const meta = { version: run.version };
  if (f.sha) {
    const c = commitTime(repo, f.sha); if (!c) throw cliError('USAGE', `cannot resolve commit ${f.sha}`);
    if (at && at !== c.at) { if (revision < 1) throw cliError('USAGE', `at and sha disagree (${at} vs ${c.at}); pass --revision <n> to correct`); meta.clock = 'corrected'; } else at = c.at;
    meta.git_sha = c.sha;
  }
  if (!at) at = nowIso(now);
  if (f.note) meta.note = String(f.note);
  // One occurrence per (item, event, defect id). The id is the tracker's own (GH-412, PROJ-123, BUG-7…): taken as given,
  // never parsed, and percent-encoded where it becomes part of the transition so a '/' cannot split it.
  if (DEFECT_EVENTS.includes(ev)) Object.assign(meta, defectMeta(ev, f));
  const transition = f.transition ?? (['done', 'cancelled', 'reopened'].includes(ev) ? `${item.item_id}/${ev}/episode-1` : DEFECT_EVENTS.includes(ev) ? `${item.item_id}/${ev}/${encodeURIComponent(meta.defect)}` : `${item.item_id}/${ev}/${token}`);
  return makeObservation({ user: null, host: 'cli', plan: run.run, item_id: item.item_id, ref: item.ref, level: item.level, event: ev, transition_id: transition, source: 'cli',
    source_record_id: token, at, revision, status: f.status ?? 'active', raw: f.raw ?? null, meta }, { now });
}

/** CONFLICT guard (spec §6.5/D21): two DIFFERENT tokens (different observation_id) at the same
 * source rank — in M1 the CLI only ever writes `source: 'cli'`, so "same source rank" collapses to
 * "another active cli record" — both claiming the same occurrence (plan, item_id, transition_id,
 * basis) but disagreeing on the facts that matter (`factKey`, which folds in `at`) is a genuine
 * disagreement between equal-priority evidence: neither can silently win, so it is rejected rather
 * than written. A *correction* (`--revision >= n` against the SAME token/observation_id) is
 * deliberately excluded — that is the documented way to resolve this, not another instance of it.
 * Equivalent facts recorded twice under different tokens (e.g. two teammates both reporting the
 * same `done` at the same instant) are NOT a disagreement and are allowed to coalesce.
 *
 * Two finishes with a reopen between them are not a disagreement, nor two reopens with a finish between them (`episodeOf`);
 * `history` is the item's own. */
function conflictingRecord(activeList, rec, history) {
  const episode = episodeOf(rec, history);
  return activeList.find((o) => o.source === rec.source && o.plan === rec.plan && o.item_id === rec.item_id && o.transition_id === rec.transition_id
    && o.basis === rec.basis && o.observation_id !== rec.observation_id && episodeOf(o, history) === episode && factKey(o) !== factKey(rec)) ?? null;
}

function cmdEvent(repo, p, io, now) {
  const run = resolveRun(repo, p.flags.plan);
  const ledger = resolveObservations(repo), active = underCurrentIds(run, ledger.active), idNow = itemMapper(run);
  // Every recorded id with the item it was written for, also those whose copies disagree.
  const writtenFor = [...ledger.active, ...ledger.conflicts.flatMap((c) => c.variants.map((v) => ({ ...v, observation_id: c.observation_id })))].filter((o) => o.plan === run.run && o.item_id != null);
  // F10.1: a batch must validate each row against history including rows appended earlier in the
  // SAME batch, not just the pre-batch ledger snapshot. Accumulate per-item history as rows succeed.
  const historyByItem = new Map();
  const historyFor = (item) => { if (!historyByItem.has(item.item_id)) historyByItem.set(item.item_id, itemHistory(active, item)); return historyByItem.get(item.item_id); };
  // The CONFLICT guard reads a live snapshot too — a batch row must see conflicts against rows
  // appended earlier in the SAME batch, not just the pre-batch ledger.
  const seenActive = [...active];
  const one = (ref, ev, f, token) => {
    const defectEv = DEFECT_EVENTS.includes(ev);
    // A defect may be traced to an item that has since left the plan's scope: it still caused the defect.
    const item = resolveRef(run, ref, { allowCancelled: defectEv || Boolean(f['allow-cancelled']) });
    // Without --id a defect event's retry token is its defect id, so the same command twice is the same observation.
    if (defectEv) token ??= defectMeta(ev, f).defect;
    const build = (it, flags = f) => buildEvent(repo, run, it, ev, flags, token, now);
    // A record made before a rename: a correction or a retraction has to name it as it was written.
    const earlier = writtenFor.filter((o) => o.item_id !== item.item_id && idNow(o.item_id) === item.item_id).map((o) => ({ o, as: { ...item, item_id: o.item_id, ref: o.ref ?? item.ref } }));
    const as = earlier.find(({ o, as }) => build(as).observation_id === o.observation_id)?.as ?? item;
    let rec = build(as);
    // A defect retried without --at/--sha keeps the clock it was first recorded with (not "now" again), so the retry SKIPs.
    if (defectEv && !f.at && !f.sha) { const prior = seenActive.find((o) => o.observation_id === rec.observation_id); if (prior) rec = build(as, { ...f, at: prior.at }); }
    // A consumer project, 2026-10-08: an infra task landed no commit, so `done --sha <main HEAD>` stamped it with an unrelated earlier
    // merge's time — before its own dispatch. A sha-derived `done` earlier than the item's first observed dispatch (this
    // episode) is not this item's merge; an explicit --at correction (meta.clock 'corrected') is the caller's decision.
    if (ev === 'done' && rec.status === 'active' && rec.meta.git_sha && rec.meta.clock !== 'corrected') {
      const reopenedAt = historyFor(item).filter((h) => h.event === 'reopened').map((h) => h.at).pop() ?? '';
      const first = seenActive.filter((o) => o.item_id === item.item_id && o.event === 'dispatched' && o.basis === 'observed' && o.at >= reopenedAt).map((o) => o.at).sort()[0];
      if (first && rec.at < first) throw cliError('USAGE', `${ref} done: commit ${rec.meta.git_sha.slice(0, 12)} (${rec.at}) predates its first dispatch (${first}), so it is not this item's merge. Work that landed no commit: omit --sha (done is stamped now). Otherwise pass the item's own merge commit.`);
    }
    if (rec.status === 'active') {
      // F10.2: corrections (--revision >= 1) still run validateTransition — a correction that merely
      // re-affirms the same event is "the same occurrence" and passes; a correction that would smuggle
      // in a genuinely different transition is still rejected.
      const why = validateTransition(historyFor(item), ev) ?? (defectEv ? validateDefectPair(seenActive, item, rec) : null);
      if (why) throw cliError('INVALID-TRANSITION', `${ref}: ${why}`);
      // A defect id names one occurrence on the item across every episode, so reopen episodes do not separate two of them.
      const conflict = conflictingRecord(seenActive, underCurrentIds(run, [rec])[0] ?? rec, defectEv ? [] : historyFor(item));
      if (conflict) throw cliError('CONFLICT', `${ref} ${ev}: an equal-priority record disagrees (${conflict.observation_id} rev ${conflict.revision}); record a correction with --revision or retract it`);
    }
    const res = appendObservation(repo, rec, { now });
    // Minor (a): re-sort after every push so a batch's rows fold in timeline order even when the
    // input file lists them out of chronological order (historyFor returns the live array reference,
    // so sorting in place keeps every later lookup for this item consistent).
    if (res.result === 'EVENT' && TERMINAL_HISTORY_EVENTS.includes(ev)) { const h = historyFor(item); h.push({ event: ev, at: rec.at }); h.sort((a, b) => a.at.localeCompare(b.at)); }
    if (res.result === 'EVENT') seenActive.push(...underCurrentIds(run, [rec]));
    out(io, `${res.result} ${res.observation_id} ${rec.at}`);
    return res;
  };
  if (p.flags.from) {
    const from = requireValue(p.flags, 'from') ? resolve(repo, p.flags.from) : null;
    requireFile(from);
    let appended = 0, skipped = 0, conflicts = 0, invalid = 0, n = 0;
    for (const line of readFileSync(from, 'utf8').split('\n')) {
      n++; if (!line.trim()) continue;
      let j; try { j = JSON.parse(line); } catch { invalid++; io.stderr.write(`WARN line ${n}: invalid json\n`); continue; }
      // Issue 1: a line that parses cleanly but isn't a plain object (null, an array, a bare string
      // or number) would otherwise reach `j.ref` as undefined and fail deep inside — reject it here,
      // counted the same as invalid JSON.
      if (j === null || typeof j !== 'object' || Array.isArray(j)) { invalid++; io.stderr.write(`WARN line ${n}: not an object\n`); continue; }
      try { const res = one(j.ref, j.event, { at: j.at, sha: j.sha, transition: j.transition, raw: j.raw, revision: j.revision, status: j.status, note: j.note, defect: j.defect, 'found-stage': j.found_stage, severity: j.severity, 'found-by': j.found_by }, j.id); if (res.result === 'EVENT') appended++; else if (res.result === 'SKIP') skipped++; else conflicts++; }
      // Issue 2: only a genuine cliError (code + a mapped exit) is "this row is invalid input" — a
      // real system error (e.g. a thrown fs Error with a string .code like EACCES/ENOSPC) must not be
      // swallowed as an invalid line; it propagates out to main()'s INTERNAL/exit-1 catch-all, exactly
      // like main's own predicate (`e.code && e.exit`).
      catch (e) { if (!(e.code && e.exit)) throw e; invalid++; io.stderr.write(`WARN line ${n}: ${e.message}\n`); }
    }
    out(io, `EVENTS appended=${appended} skipped=${skipped} conflicts=${conflicts} invalid=${invalid}`);
    if (conflicts || invalid) throw cliError(conflicts ? 'ID-CONFLICT' : 'USAGE', `${conflicts} conflicting, ${invalid} invalid line(s)`);
    return 0;
  }
  const [ref, ev] = p.positional;
  if (!ref || !ev || (!p.flags.id && !DEFECT_EVENTS.includes(ev))) throw cliError('USAGE', 'event <ref> <event> --id <token> [--plan <run>] | event <ref> defect_found|defect_fixed --defect <id> …');
  const res = one(ref, ev, p.flags, p.flags.id);
  if (res.result === 'ID-CONFLICT') throw cliError('ID-CONFLICT', `${res.observation_id} rev ${res.revision} exists with different content; use --revision ${res.revision + 1}`);
  return 0;
}

function cmdPlan(repo, p, io, now) {
  const f = p.flags;
  if (p.sub === 'register') return cmdPlanRegister(repo, f, io, now);
  if (p.sub === 'list') { for (const r of listRuns(repo)) out(io, `PLAN ${r.run} v${r.version} status=${r.status} items=${r.items.length}`); return 0; }
  if (p.sub === 'check') {
    const campaign = f.campaign ?? p.positional[0], ref = f.ref ?? p.positional[1] ?? null;
    if (typeof campaign !== 'string' || !campaign.trim() || (ref !== null && (typeof ref !== 'string' || !ref.trim()))) throw cliError('USAGE', 'plan check <campaign> [<ref>] [--json]');
    const r = planCheck(repo, campaign, ref), cli = `node ${cliPath(repo)}`;
    if (f.json) out(io, JSON.stringify(r));
    else out(io, r.result === 'ok' ? `PLAN-CHECK ok ${r.runs[0]}${ref ? ` ${ref}` : ''}` : r.result === 'no-plan' ? `PLAN-CHECK no-plan ${campaign}` : `PLAN-CHECK no-item ${campaign} ${ref} (open: ${r.runs.join(', ')})`);
    if (r.result === 'no-plan') io.stderr.write(`register it: ${cli} plan register --from <plan.md> --id <fresh token>\n`);
    if (r.result === 'no-item') io.stderr.write(`add the item: re-register the plan with it at a higher version (${cli} plan register --from <plan.md> --id <fresh token>)\n`);
    return r.result === 'ok' ? 0 : r.result === 'no-plan' ? 3 : 4;
  }
  // The run may be given positionally (`plan close sec/run-1`) as well as with --plan.
  const run = resolveRun(repo, f.plan ?? p.positional[0]);
  if (p.sub === 'show') { out(io, JSON.stringify(run, null, 2)); return 0; }
  if (p.sub === 'close') { run.status = 'closed'; run.updated_at = nowIso(now); saveRun(repo, run, hist(io, 'close', now)); out(io, `PLAN ${run.run} status=closed`); return 0; }
  if (p.sub === 'roster') {
    // Last writer wins. Also puts back a factory of the project that an older monitor dropped.
    const factories = planFactories(run, { recover: true }), taking = planParticipants(repo, factories, { checkout: checkoutOf(repo), keep: factories });
    requireAgents(taking, f.agents); delete run.added; Object.assign(run, taking);
    run.updated_at = nowIso(now); saveRun(repo, run, hist(io, 'roster', now)); out(io, `PLAN ${run.run} roster=${[...planAgents(run)].sort().join(',')}`); return 0;
  }
  throw cliError('USAGE', `plan ${p.sub ?? ''}: expected register|list|show|close|roster`);
}
function cmdSession(repo, p, io, now) {
  const f = p.flags;
  // --host/--session default to the calling Claude Code session; the run may be positional.
  const me = currentSession(io.env), host = f.host ?? (f.session ? null : me?.host), session = f.session ?? me?.session, plan = f.plan ?? p.positional[0];
  if (f.none) {
    // The escape for a session that dispatches outside any plan: recorded with its reason (session file and write history).
    const reason = typeof f.reason === 'string' ? f.reason.trim() : '';
    if (p.sub !== 'set' || !host || !session || plan || !reason) throw cliError('USAGE', 'session set --none --reason "<why>" [--host <h> --session <s>] (no plan; the reason is required)');
    writeBinding(repo, host, session, null, now, { ...hist(io, 'session_set', now), bound_by: NONE_BOUND_BY, reason });
    out(io, `SESSION ${host}:${session} -> none (${reason})`); return 0;
  }
  if (p.sub !== 'set' || !host || !session || !plan) throw cliError('USAGE', 'session set --plan <run> [--host <h> --session <s>] | session set --none --reason "<why>" (host/session default to CLAUDE_CODE_SESSION_ID inside Claude Code)');
  resolveRun(repo, plan); writeBinding(repo, host, session, plan, now, hist(io, 'session_set', now));
  out(io, `SESSION ${host}:${session} -> ${plan}`); return 0;
}

/** Explicit, optional: log every session and run file as it is now (once, after upgrading to a version that keeps history). */
function cmdHistory(repo, p, io, now) {
  if (p.sub !== 'snapshot') throw cliError('USAGE', 'history snapshot [--dry-run]');
  const dryRun = Boolean(p.flags['dry-run']), c = snapshot(repo, { dryRun, now, emit: (l) => out(io, l) });
  out(io, `HISTORY snapshot sessions=${c.sessions} runs=${c.runs} skipped=${c.skipped}`);
  if (dryRun) out(io, 'DRY-RUN not written');
  return 0;
}

/** F20: real type/range validation, not just key-name membership — a below-floor profile value
 * (e.g. minWholeWeeks < 3) would silently defeat D11's velocity floor if only key names were checked. */
function validateProfile(obj, tpl) {
  const errs = [];
  for (const k of Object.keys(obj)) {
    if (!(k in tpl)) { errs.push(`profile.${k} is not a known key`); continue; }
    const v = obj[k];
    if (['capturePrompts', 'captureRefs', 'captureBranch'].includes(k)) { if (typeof v !== 'boolean') errs.push(`profile.${k} must be boolean`); }
    else if (['budgetSoftMultiplier', 'budgetHardMultiplier', 'budgetDefaultUsd', 'budgetSessionUsd'].includes(k)) { if (!Number.isFinite(v) || v <= 0) errs.push(`profile.${k} must be a finite number > 0`); }
    else if (k === 'stepBudget') { const bad = stepBudgetProblem(v); if (bad) errs.push(bad); }
    else if (k === 'planLink') { const bad = planLinkProblem(v); if (bad) errs.push(bad); }
    else if (k === 'zeroDurationSec') { if (!Number.isInteger(v) || v < 0) errs.push('profile.zeroDurationSec must be an integer >= 0'); }
    else if (k === 'minWholeWeeks') { if (!Number.isInteger(v) || v < 3) errs.push('profile.minWholeWeeks must be an integer >= 3'); }
    else if (k === 'housekeepingTypes') { if (!Array.isArray(v) || !v.every((t) => typeof t === 'string' && HOUSEKEEPING_TYPE.test(t))) errs.push('profile.housekeepingTypes must be an array of words (letters, digits, -)'); }
    else if (k === 'factories') { const text = (x) => typeof x === 'string' && x.trim() !== ''; if (!Array.isArray(v) || !v.every((x) => text(x?.name) && text(x.owner) && Array.isArray(x.roles) && x.roles.length && x.roles.every(text))) errs.push('profile.factories must be an array of {name, owner, roles: [role, …]}'); }
    else if (k === 'tokenomics') { if (typeof v !== 'string' || !v) errs.push('profile.tokenomics must be a non-empty string'); }
    else if (k === 'baselines') {
      if (v == null || typeof v !== 'object' || Array.isArray(v)) errs.push('profile.baselines must be an object');
      else for (const [bk, bv] of Object.entries(v)) {
        if (!(bk in tpl.baselines)) errs.push(`profile.baselines.${bk} is not a known key`);
        else if (bv !== null && typeof bv !== 'number') errs.push(`profile.baselines.${bk} must be number or null`);
      }
    }
  }
  if ((obj.budgetHardMultiplier ?? tpl.budgetHardMultiplier) < (obj.budgetSoftMultiplier ?? tpl.budgetSoftMultiplier)) errs.push('profile.budgetHardMultiplier must be >= budgetSoftMultiplier');
  return errs;
}
function cmdProfile(repo, p, io) {
  if (p.sub !== 'set' || !p.flags.from) throw cliError('USAGE', 'profile set --from <file>');
  const tpl = JSON.parse(readFileSync(resolve(SKILL_ROOT, 'templates', 'profile.template.json'), 'utf8'));
  const from = resolve(repo, p.flags.from);
  let obj; try { obj = JSON.parse(readFileSync(from, 'utf8')); } catch { throw cliError('USAGE', `${from}: invalid json or no such file`); }
  const errs = validateProfile(obj, tpl); if (errs.length) throw cliError('SCHEMA-INVALID', errs[0]);
  // Issue 3: a shallow {...tpl, ...obj} replaces the whole `baselines` object wholesale, dropping
  // every template baseline the caller didn't mention — merge that one nested object one level deep.
  const merged = { ...tpl, ...obj, baselines: { ...tpl.baselines, ...(obj.baselines ?? {}) } };
  mkdirSync(deliveryDir(repo), { recursive: true }); writeFileSync(profilePath(repo), `${JSON.stringify(merged, null, 2)}\n`);
  out(io, 'PROFILE written (last-writer-wins)'); return 0;
}

/** F20: --calibrate is not in M1 — reject before assemble does any work. `--html`/`--from-json`
 * (html-report brief) are now wired: `--json`/`--html` are mutually exclusive; `--from-json <f>`
 * re-renders an archived `report --json` doc as-is (no assemble, no ledger read, no git call) and
 * refuses to combine with `--json` or any window/filter flag, since there is no ledger call left
 * to apply them to.
 * Minor (a): a bare `--out`/`--plan` (no value) must be USAGE via the same `requireValue` guard
 * every other path/token flag already uses, not a boolean silently coerced into a plan id or a
 * writeFileSync(true, ...) TypeError; `--out` resolves against `repo` like `--from` does elsewhere. */
function cmdReport(repo, p, io, now) {
  const f = p.flags;
  if (f.trace || f.assess) return cmdReportTrace(repo, f, io, now);
  if (f.calibrate) throw cliError('USAGE', '--calibrate is not in M1');
  if (f.json && f.html) throw cliError('USAGE', '--json and --html are exclusive');
  const outFlag = f.out != null ? requireValue(f, 'out') : null;
  const write = (text) => { if (outFlag) { const outPath = resolve(repo, outFlag); writeFileSync(outPath, text); out(io, `REPORT ${outPath}`); } else io.stdout.write(text); };
  if (f['from-json'] != null) {
    const fromJsonFlag = requireValue(f, 'from-json');
    if (f.json) throw cliError('USAGE', '--from-json re-renders; nothing to do with --json');
    const forbidden = ['plan', 'since', 'until', 'cutoff', 'level', 'class', 'latest-estimate'];
    if (forbidden.some((k) => f[k] != null)) throw cliError('USAGE', '--from-json takes the archived window as-is');
    let doc = null;
    try { doc = JSON.parse(readFileSync(resolve(repo, fromJsonFlag), 'utf8')); } catch { doc = null; }
    if (!doc || doc.envelope?.schema?.report !== SCHEMA.report) throw cliError('USAGE', `from-json: not a delivery report (schema.report ${SCHEMA.report} expected)`);
    write(f.html ? renderHtml(doc) : renderMarkdown(doc));
    return 0;
  }
  const planFlag = f.plan != null ? requireValue(f, 'plan') : null;
  const doc = assemble(repo, { plans: planFlag ? String(planFlag).split(',') : null, since: f.since ?? null, until: f.until ?? null, cutoff: f.cutoff ?? null, now, estimateBase: f['latest-estimate'] ? 'latest' : 'original', filters: { level: f.level ?? null, class: f.class ?? null } });
  write(f.json ? `${JSON.stringify(doc, null, 2)}\n` : (f.html ? renderHtml(doc) : renderMarkdown(doc)));
  return 0;
}
/** `report --trace [--since <iso>] [--until <iso>] [--json]`. `--assess`, the command it replaces, still takes its old flags for one release. */
function cmdReportTrace(repo, f, io, now) {
  for (const k of ['html', 'from-json', 'out', 'plan', 'cutoff', 'level', 'class', 'latest-estimate', 'calibrate']) if (f[k] != null) throw cliError('USAGE', `--${k} does not apply to --trace`);
  const date = (k) => (f[k] != null ? isoOrThrow(requireValue(f, k), `--${k}`) : null);
  if (f.assess) io.stderr.write('report --assess is replaced by --trace; --declared, --prs-json, --default-branch and --codex-dir have no effect. The next release removes it.\n');
  const d = traceReport(repo, { since: date('since'), until: date('until'), env: io.env, now, ...(io.gh ? { exec: io.gh } : {}) });
  io.stdout.write(f.json ? `${JSON.stringify(d, null, 2)}\n` : renderTrace(d)); return 0;
}
function cmdStatus(repo, p, io, now) {
  const planFlag = p.flags.plan != null ? requireValue(p.flags, 'plan') : null;
  // Unreadable input is a soft line; a programming error is INTERNAL, as in every command.
  const pricesLine = () => { const stale = pricesStaleText(pricesAge(repo, { now })); if (stale) out(io, `PRICES stale: ${stale}`); };
  const spendLine = () => { try { io.stdout.write(statusSpend(repo, { now })); } catch (e) { if (!isInputError(e)) throw e; out(io, `SPEND unavailable: ${e.message}`); } };
  const rosterLines = () => {
    const open = listRuns(repo).filter((r) => r.status === 'open' && (!planFlag || r.run === planFlag)); if (!open.length) return;
    const newsOf = rosterNews(repo, { checkout: checkoutOf(repo) });
    for (const r of open) { const text = rosterNewsText(r, newsOf(r)); if (text) out(io, `ROSTER ${text}`); }
  };
  const noticeLines = () => {
    let on; try { on = noticesOn(repo); } catch (e) { out(io, `NOTICE cost notices are off: ${e.message}`); return; }
    if (!on) return;
    for (const n of openNotices(repo, { now }).filter((x) => !planFlag || (x.run ?? x.plan) === planFlag)) out(io, `NOTICE ${n.kind === 'unpriced' ? 'cannot be compared with its limit' : 'not shown to anyone yet'}: ${noticeText(n)}`);
    const { active } = resolveObservations(repo);
    for (const r of listRuns(repo).filter((x) => x.status === 'open' && (!planFlag || x.run === planFlag))) {
      const over = new Set(active.filter((o) => o.plan === r.run && o.event === 'budget_exceeded').map((o) => canonicalBudgetItem(r, o.item_id)));
      const silent = r.items.filter((i) => over.has(i.item_id) && !hasNotice(repo, taskNoticeId(repo, r, i))).map((i) => i.ref);
      if (silent.length) out(io, `NOTICE ${r.run}: ${silent.join(', ')} went over the planned range; no notice was made on this computer`);
    }
  };
  try { io.stdout.write(renderStatus(assemble(repo, { plans: planFlag ? [planFlag] : null, now, costs: false }))); rosterLines(); noticeLines(); }
  catch (e) {
    // Global spend remains useful before a plan or its first observation exists. Preserve the original status error.
    if (['NO-PLAN', 'NO-EVENTS'].includes(e.code)) {
      noticeLines(); spendLine();
      try { out(io, renderBudgetCoverage(budgetSummary(repo))); }
      catch (problem) { if (!isInputError(problem)) throw problem; out(io, renderBudgetCoverage({ unavailable: problem.message })); }
      out(io, `BUDGET check: ${budgetCheckText(budgetCheckState(repo, { now }))}`);
      out(io, `BUDGET guard: ${BUDGET_GUARD_NOTE}`);
      pricesLine();
    }
    throw e;
  }
  // Status never fails on the calibration line: a broken table is reported, not thrown.
  try {
    const calib = readCalibration(repo);
    if (calib) out(io, `CALIBRATION samples=${calib.cal.samples} age=${Math.max(0, Math.floor((now - Date.parse(calib.cal.generated_at)) / 86_400_000))}d`);
    else out(io, `CALIBRATION none: ${collect(repo, { now }).samples.length ? 'not built yet: run plan register or calibrate' : 'no priced landed task yet'}`);
  } catch (e) { if (!isInputError(e)) throw e; out(io, `CALIBRATION invalid: ${e.message}`); }
  pricesLine();
  spendLine();
  return 0;
}

function cmdSpend(repo, p, io) {
  const f = p.flags;
  if (f.by != null && f.by !== 'plan') throw cliError('USAGE', '--by takes exactly plan');
  const since = f.since != null ? isoOrThrow(requireValue(f, 'since'), '--since') : null;
  const until = f.until != null ? isoOrThrow(requireValue(f, 'until'), '--until') : null;
  if (since && until && since >= until) throw cliError('USAGE', 'since must precede until');
  const report = spendReport(repo, { since, until });
  const enriched = attributeSpend(repo, report, { byPlan: f.by === 'plan' });
  if (f.json) out(io, JSON.stringify(enriched, null, 2));
  else io.stdout.write(renderSpend(report) + renderAttribution(enriched));
  return 0;
}

/** F14/F20: `--head`/`--since`/`--cutoff` are user input — a bare boolean flag (no value) must be
 * USAGE via requireValue, same as every other path/token flag in this file, before it reaches
 * git()/isoOrThrow. deriveGitObservations itself throws USAGE for an unresolvable integration ref or
 * a head that is not on it, so no separate handling is needed here beyond letting main()'s catch map
 * cliError → exit 2. */
function cmdBackfill(repo, p, io, now) {
  const f = p.flags;
  if (f.links) {
    if (f.codex || f.transcripts || f.git || f.pr) throw cliError('USAGE', '--links, --codex, --transcripts, --git and --pr are exclusive');
    const r = backfillLinks(repo, { since: f.since != null ? isoOrThrow(requireValue(f, 'since'), '--since') : null, dryRun: Boolean(f['dry-run']), env: io.env, now });
    out(io, `BACKFILL links ${Object.entries(r).map(([k, n]) => `${k}=${n}`).join(' ')}${f['dry-run'] ? ' (dry-run)' : ''}`);
    return 0;
  }
  if (f.codex) {
    if (f.transcripts || f.git || f.pr) throw cliError('USAGE', '--codex, --transcripts, --git and --pr are exclusive');
    // The import has no dry run and no window: a flag it would ignore is refused rather than run without it.
    for (const flag of ['dry-run', 'since']) if (f[flag] != null) throw cliError('USAGE', `backfill --codex does not take --${flag}`);
    const codexDir = f['codex-dir'] != null ? resolve(repo, requireValue(f, 'codex-dir')) : defaultCodexDir(io.env);
    // The default folder missing means Codex never ran here: zero. A folder the owner named that is missing is a mistake.
    if (f['codex-dir'] != null && !existsSync(codexDir)) throw cliError('USAGE', `--codex-dir ${f['codex-dir']} does not exist`);
    const result = importCodex(repo, { codexDir, now });
    out(io, `BACKFILL codex imported=${result.imported} skipped=${result.skipped}${['relinked', 'unreadable', 'unsupported'].map((k) => (result[k] ? ` ${k}=${result[k]}` : '')).join('')}`);
    return 0;
  }
  if (f.transcripts) {
    if (f.git || f.pr) throw cliError('USAGE', '--transcripts, --git and --pr are exclusive');
    const since = f.since != null ? isoOrThrow(requireValue(f, 'since'), '--since') : null;
    const result = backfillTranscripts(repo, { since, dryRun: Boolean(f['dry-run']), env: io.env, now, stderr: io.stderr });
    const fields = ['children', 'ingested', 'unchanged', 'tombstoned', 'unidentified', 'unreadable', 'failed', 'parents', 'interrupted', 'no-child'];
    out(io, `BACKFILL ${fields.map((key) => `${key}=${result[key]}`).join(' ')}`);
    return 0;
  }
  if (f.git && f.pr) throw cliError('USAGE', '--git and --pr are exclusive');
  if (!f.git && !f.pr) throw cliError('USAGE', 'backfill --git --plan <run> --head <sha> [--since] [--cutoff] [--dry-run] | backfill --pr --plan <run> [--from-json <file>] [--since] [--cutoff] [--dry-run] | backfill --links [--since] [--dry-run] | backfill --transcripts [--since <iso>] [--dry-run] | backfill --codex [--codex-dir <dir>]');
  const planFlag = f.plan != null ? requireValue(f, 'plan') : null;
  const run = resolveRun(repo, planFlag);
  const since = f.since != null ? isoOrThrow(requireValue(f, 'since'), '--since') : null;
  const cutoff = f.cutoff != null ? isoOrThrow(requireValue(f, 'cutoff'), '--cutoff') : nowIso(now);
  let derived, head = null, truncated = false;
  if (f.pr) {
    // PR mode (spec §6.7): merged PRs from `gh` (or --from-json offline); nothing is pinned to a head sha.
    let prs;
    if (f['from-json'] != null) { const file = resolve(repo, requireValue(f, 'from-json')); requireFile(file); try { prs = JSON.parse(readFileSync(file, 'utf8')); } catch { throw cliError('USAGE', `${file}: invalid json`); } if (!Array.isArray(prs)) throw cliError('USAGE', `${file}: expected a JSON array of PRs`); }
    else { prs = readMergedPrs(repo, io.gh ? { exec: io.gh } : {}); truncated = prs.length >= PR_LIMIT; }
    // Every plan is asked: a PR that another plan takes, or that several plans match, writes nothing here (resolvePr).
    derived = derivePrObservations({ run, runs: listRuns(repo), prs, since, cutoff, now });
  } else {
    const headFlag = f.head != null ? requireValue(f, 'head') : null;
    if (!headFlag) throw cliError('USAGE', 'backfill needs --head <sha> on the integration ref');
    head = git(repo, ['rev-parse', '--verify', `${headFlag}^{commit}`]);
    if (!head) throw cliError('USAGE', `head ${headFlag} not found`);
    derived = deriveGitObservations({ repo, run, head, since, cutoff, now });
  }
  const { records, notes, skippedOutsideEpoch } = derived;
  for (const n of notes) out(io, `NOTE ${n}`);
  // D4: PR backfill reconciles its own prior output — an active `git` `pr:*` observation of this run that the current derivation no longer
  // yields (a re-cut moved the first landing, or an association disappeared) is retracted at revision+1, never left to collide on its
  // transition. Only a full derivation may retract: --since/--cutoff see a partial window. cli/hook/automation-sync and commit-based git
  // observations are never candidates.
  let events = 0, skipped = 0, conflicts = 0, retracted = 0;
  const top = new Map(); for (const { rec } of readRaw(repo).lines) { const c = top.get(rec.observation_id); if (!c || rec.revision > c.revision) top.set(rec.observation_id, rec); }
  if (f.pr) {
    if (f.since != null || f.cutoff != null) out(io, 'NOTE reconciliation skipped: --since/--cutoff derive a partial window, so nothing is retracted');
    else if (truncated) out(io, `NOTE reconciliation skipped: gh returned ${PR_LIMIT} PRs (its --limit), so the list may be truncated and nothing is retracted; pass a complete list with --from-json to reconcile`);
    else {
      const keep = new Set(records.map((r) => r.observation_id));
      for (const o of resolveObservations(repo).active) {
        if (o.plan !== run.run || o.source !== 'git' || !String(o.source_record_id).startsWith('pr:') || keep.has(o.observation_id)) continue;
        if (f['dry-run']) { out(io, `WOULD-RETRACT ${o.observation_id} ${o.at}`); continue; }
        const res = appendObservation(repo, { ...o, revision: o.revision + 1, status: 'retracted' }, { now });
        out(io, `RETRACT ${o.observation_id} rev=${o.revision + 1}`); if (res.result === 'EVENT') retracted++; else conflicts++;
      }
    }
  }
  for (const r0 of records) {
    // A derived observation whose id was previously retracted is revived at the next revision rather than SKIPped against the old rev 0.
    const prev = top.get(r0.observation_id), r = prev && prev.status === 'retracted' ? { ...r0, revision: prev.revision + 1 } : r0;
    if (f['dry-run']) { out(io, `WOULD ${r.observation_id} ${r.at}`); continue; }
    const res = appendObservation(repo, r, { now });
    out(io, `${res.result} ${res.observation_id} ${r.at}`);
    if (res.result === 'EVENT') events++; else if (res.result === 'SKIP') skipped++; else conflicts++;
  }
  if (!f['dry-run']) { run.backfill = f.pr ? { mode: 'pr', at: nowIso(now) } : { head, at: nowIso(now) }; saveRun(repo, run, hist(io, 'backfill', now)); }
  out(io, `BACKFILL events=${events} skipped=${skipped} conflicts=${conflicts} outside_epoch=${skippedOutsideEpoch}${f.pr ? ` retracted=${retracted}` : ''}${head ? ` head=${head}` : ' mode=pr'}`);
  if (conflicts) throw cliError('ID-CONFLICT', `${conflicts} ${f.pr ? 'PR' : 'git'} observation(s) conflict`);
  return 0;
}

// Review fix (spec §6.5/D21): doctor always exits 0 — `ok` is informational only, surfaced as the
// final `doctor: ok`/`doctor: attention` line doctorReport appends, never a nonzero exit code.
function cmdDoctor(repo, p, io, now) {
  const checkout = checkoutOf(repo); repo = resolveOwnerRepo(repo);
  const d = doctorReport(repo, hookRel(repo, skillRootOf(import.meta.url)) ?? relative(repo, skillRootOf(import.meta.url)), { env: io.env, now, checkout });
  try {
    const counts = coverage(repo, { env: io.env });
    const fields = ['identities', 'in_store', 'missing_from_store', 'gaps_resolved', 'gaps_unresolved', 'interrupted', 'unreadable_children', 'oldest_transcript_date'];
    d.lines.splice(d.lines.length - 1, 0, `coverage: ${fields.map((key) => `${key}=${counts[key] ?? 'none'}`).join(' ')}`);
  } catch {
    d.lines.splice(d.lines.length - 1, 0, 'warning: coverage unreadable');
    d.lines[d.lines.length - 1] = 'doctor: attention';
  }
  let samples = [], warning = null;
  // Unreadable input is a warning; a programming error is INTERNAL, as in every command.
  try { ({ samples } = collect(repo, { now })); } catch (e) { if (!isInputError(e)) throw e; warning = `ledger unreadable: ${e.message}`; }
  if (samples.length) {
    try {
      const calib = readCalibration(repo);
      if (!calib) warning = 'missing; run plan register or calibrate';
      else if (Math.max(...samples.map((s) => Date.parse(s.done_at))) - Date.parse(calib.cal.generated_at) > 7 * 86_400_000) warning = 'stale by more than 7 days; run plan register or calibrate';
    } catch (e) { if (!isInputError(e)) throw e; warning = e.message; }
  }
  if (warning) {
    d.lines.splice(d.lines.length - 1, 0, `warning: calibration: ${warning}`);
    d.lines[d.lines.length - 1] = 'doctor: attention';
  }
  for (const l of d.lines) out(io, l);
  return 0;
}

/** Withdraw a wrong claim — chiefly a hook dispatch credited to the wrong item — by appending the same observation at
 * revision + 1 with status 'retracted' (event-model.md). `--agent <id>` takes every active observation that subagent produced in
 * the run (dispatched, dispatch_ended, rework_observed); `--observation <id>` takes exactly one. The withdrawn cost cannot be
 * re-recorded (`dispatch_ended` is not a CLI event), so the right item's cost lacks it and is not flagged incomplete; give that
 * item `event <ref> dispatched --at <iso>` only if it has no dispatched record yet. */
function cmdRetract(repo, p, io, now) {
  const f = p.flags, agent = f.agent != null ? String(requireValue(f, 'agent')) : null, oid = f.observation != null ? String(requireValue(f, 'observation')) : null;
  if (f.dispatch != null) {
    const key = requireValue(f, 'dispatch'), reason = requireValue(f, 'reason');
    if (agent || oid) throw cliError('USAGE', '--dispatch, --agent and --observation are exclusive');
    if (!reason || !String(reason).trim()) throw cliError('USAGE', 'retract --dispatch <key> requires --reason <reason>');
    if (!/^(?:claude|codex):[^\s:/\\]+:[^\s:/\\]+$/.test(key)) throw cliError('USAGE', 'invalid dispatch key');
    if (f['dry-run']) out(io, `WOULD-RETRACT ${key}`);
    else { const result = tombstone(repo, key, reason, { now }); out(io, `${result.result === 'unchanged' ? 'SKIP' : 'RETRACT'} ${key}`); }
    return 0;
  }
  if (!agent === !oid) throw cliError('USAGE', 'retract (--agent <agent id> | --observation <observation id>) [--plan <run>] [--dry-run]');
  const run = resolveRun(repo, f.plan);
  const hits = resolveObservations(repo).active.filter((o) => o.plan === run.run && (oid ? o.observation_id === oid : o.agentId === agent));
  if (!hits.length) throw cliError('USAGE', `no active observation ${oid ? oid : `from agent ${agent}`} in ${run.run}`);
  let retracted = 0;
  for (const o of hits) {
    if (f['dry-run']) { out(io, `WOULD-RETRACT ${o.observation_id} ${o.ref ?? '—'} ${o.event} ${o.at}`); continue; }
    const res = appendObservation(repo, { ...o, revision: o.revision + 1, status: 'retracted' }, { now });
    out(io, `RETRACT ${o.observation_id} ${o.ref ?? '—'} ${o.event} rev=${o.revision + 1}`); if (res.result === 'EVENT') retracted++;
  }
  out(io, `RETRACTED ${retracted}${f['dry-run'] ? ' (dry-run)' : ''}`); return 0;
}

/** Read-only: the changes and the steps linked to them, each link with its proof. */
function cmdLinks(repo, p, io) {
  const f = p.flags; if (!f.list) throw cliError('USAGE', 'links --list [--since <date>] [--json]');
  const d = linksList(repo, { since: f.since != null ? isoOrThrow(requireValue(f, 'since'), '--since') : null, ...(io.gh ? { exec: io.gh } : {}) });
  out(io, f.json ? JSON.stringify(d, null, 2) : renderLinksList(d)); return 0;
}

/** Work the monitor cannot see, reported by the project's own script. */
function cmdLink(repo, p, io, now) {
  const f = p.flags, v = (k) => (f[k] != null ? String(requireValue(f, k)) : null);
  const r = declareLink(repo, { pr: v('pr'), commit: v('commit'), branch: v('branch'), role: v('role'), kind: v('kind'), id: v('id'), factory: v('factory') }, { now });
  out(io, `${r.added ? 'LINKED' : 'UNCHANGED'} ${r.step} factory=${r.factory ?? 'unknown'}`); return 0;
}

export const COMMANDS = { calibrate: cmdCalibrate, plan: cmdPlan, session: cmdSession, event: cmdEvent, retract: cmdRetract, profile: cmdProfile, report: cmdReport, spend: cmdSpend, status: cmdStatus, backfill: cmdBackfill, links: cmdLinks, link: cmdLink, doctor: cmdDoctor, history: cmdHistory };
export async function main(argv = process.argv.slice(2), { repo = process.env.CLAUDE_PROJECT_DIR ?? process.cwd(), now = Date.now(), stdout = process.stdout, stderr = process.stderr, env = process.env, gh = null } = {}) {
  const io = { stdout, stderr, gh, env }; const p = parseArgs(argv); const fn = COMMANDS[p.cmd];
  if (!fn) { stderr.write(`USAGE(unknown command ${p.cmd ?? ''}; expected ${Object.keys(COMMANDS).join('|')})\n`); return 2; }
  let code = 1;
  try { code = await fn(repo, p, io, now); }
  catch (e) { if (e.code && e.exit) { stderr.write(`${e.message}\n`); code = e.exit; } else { stderr.write(`INTERNAL(${String(e.message).replace(/\n/g, ' ')})\n`); code = 1; } }
  finally {
    if (io.historyError) stderr.write(`WARN history not recorded: ${io.historyError}\n`);
  }
  return code;
}
// Task 10: `process.exit(c)` right after an async `main()` resolves races Node's own async stdout
// flush when stdout is a pipe (not a TTY/file) and the write exceeds the OS pipe buffer (64KB on
// macOS) — `report --json` on the security-testing golden fixture (59 tasks, ~163KB) reproduced
// this exactly: piped/captured output silently truncated at 65536 bytes mid-string, downstream
// JSON.parse failing. Setting `process.exitCode` instead lets the event loop drain pending stdio
// writes before exiting naturally — the documented fix (Node process.exit() docs) for this class of
// bug. No pending async handles are held open elsewhere in this CLI, so this cannot hang.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main().then((c) => { process.exitCode = c; });
