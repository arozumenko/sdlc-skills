// STDLIB ONLY. `report --trace`: which steps worked on which merged changes, what all steps cost, and what the records cannot
// show. Facts only: it sets no threshold and gives no verdict. The text is in trace-text.mjs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { peopleWithoutSteps } from './dispatches.mjs';
import { effortRollup } from './effort.mjs';
import { linkedWork, whenOf, whoDid } from './links-list.mjs';
import { linksOn, readLinks } from './links.mjs';
import { cliError, nowIso, resolveOwnerRepo } from './paths.mjs';
import { readDiagnosticRecords } from './report.mjs';
import { checkedPeriod, housekeepingTypes, periodSteps, readProfile } from './steps.mjs';
import { coverage } from './transcript-backfill.mjs';

export const GROUPS = [
  'factory wrote it', 'factory took part', 'another agent', 'main session only', 'unclear', 'cannot link', 'no link found',
];
export const PLACES = ['merged change', 'open change', 'change closed without a merge', 'another branch', 'unclear', 'no change'];
const SEES = { claude: 'step and role', codex: 'step without role' };
/** The diagnostics that say something is missing from the report. */
const TOLD = new Set([
  'stop-hook-failed', 'main-session-capture-failed', 'links-failed', 'incomplete-transcript', 'stop-without-transcript', 'budget-check-unavailable',
]);
const isDeclared = (link) => link.evidence.every((e) => e.t === 'declared');
const isMerged = (change, branch) => change.state === 'MERGED' && change.base === branch;
const round = (n) => Math.round(n * 1e6) / 1e6;
const listedBy = (links, key) => {
  const by = new Map();
  for (const l of links) by.set(l[key], [...(by.get(l[key]) ?? []), l]);
  return by;
};

/** The first group of GROUPS that the links of a change support; `only_declared` when no observed link does. */
function groupOf(links) {
  const sure = links.filter((l) => l.kind !== 'unclear');
  const rules = [(l) => l.factory != null && l.kind === 'wrote', (l) => l.factory != null, (l) => !l.main_session, () => true];
  for (const [i, rule] of rules.entries()) {
    const by = sure.filter(rule);
    if (by.length) return { group: GROUPS[i], only_declared: by.every(isDeclared) };
  }
  return links.length ? { group: 'unclear', only_declared: false } : null;
}

/** Where a step's work went: the furthest of its changes. */
function placeOf(links, defaultBranch) {
  const rank = ({ change: c }) => {
    if (c.shas != null || isMerged(c, defaultBranch)) return 0;
    if (c.state === 'OPEN') return 1;
    return c.state === 'MERGED' ? 3 : 2;
  };
  const at = links.filter((l) => l.kind !== 'unclear').map(rank);
  if (at.length) return PLACES[Math.min(...at)];
  return links.length ? 'unclear' : 'no change';
}

/** Whose work it is, for the table of all work. A Codex run has no role: its session file names none. */
function workerOf(step, who) {
  if (step.kind === 'main') return 'main session';
  if (step.kind === 'codex') return 'Codex run (no role)';
  if (who.factory != null) return who.factory;
  if (who.disputed) return 'factory disputed';
  return who.role ? 'agent of no known factory' : 'agent without a role';
}

/** The time of the oldest record of any kind before `hi`, or Infinity. */
function oldestRecord(repo, { measured, told, hi }) {
  const links = [...readLinks(repo).steps.values()].flatMap((s) => [Date.parse(s.at), ...s.evidence.map((e) => e.at)]);
  const times = [...told.map((d) => Date.parse(d.at)), ...measured.steps.map((s) => Date.parse(s.started_at)), ...links];
  return times.reduce((a, b) => (b < a && b < hi ? b : a), Infinity);
}

/** The merged changes of the period, newest first, each with its group and links. `work`: from `linkedWork`. */
function changesOf(work, { lo, hi, directKnown, linksOn: on, housekeeping }) {
  const linksOf = listedBy(work.links, 'change');
  const whyNone = (c) => {
    if (!on) return 'links are switched off (captureBranch)';
    if (work.first == null) return 'no links are recorded';
    return whenOf(c) < work.first ? 'before links were recorded' : null;
  };
  const shown = (l) => ({
    step: l.step, role: l.role, main_session: l.main_session, factory: l.factory, factory_version: l.factory_version, inferred: l.inferred,
    ...(l.disputed ? { disputed: true } : {}), kind: l.kind, shared: l.shared, declared: isDeclared(l), evidence: l.evidence,
  });
  const landed = [...work.prs.filter((p) => isMerged(p, work.defaultBranch)), ...(directKnown ? work.direct : [])];
  return landed.filter((c) => whenOf(c) < hi && whenOf(c) >= lo).sort((a, b) => whenOf(b) - whenOf(a)).map((c) => {
    const links = linksOf.get(c) ?? [], reason = links.length ? null : whyNone(c), title = c.title ?? c.subject;
    const group = groupOf(links) ?? { group: reason ? 'cannot link' : 'no link found', only_declared: false };
    return {
      ...(c.number != null ? { number: c.number, title } : { sha: c.sha, subject: title }),
      at: new Date(whenOf(c)).toISOString(), housekeeping: housekeeping.test(title), ...group, ...(reason ? { reason } : {}), links: links.map(shown),
    };
  });
}

const totalsOf = (changes, directKnown) => ({
  pull_requests: changes.filter((c) => c.number != null).length,
  direct_commits: directKnown ? changes.filter((c) => c.number == null).length : null,
  housekeeping: changes.filter((c) => c.housekeeping).length,
});
const groupsOf = (changes, directKnown) => Object.fromEntries(GROUPS.map((name) => {
  const own = changes.filter((c) => c.group === name);
  return [name, {
    ...totalsOf(own, directKnown),
    declared_links: own.reduce((n, c) => n + c.links.filter((l) => l.declared).length, 0),
    only_declared: own.filter((c) => c.only_declared).length,
  }];
}));
/** A change counts once for each factory that worked on it. */
function factoriesOf(changes) {
  const per = new Map();
  for (const c of changes) {
    const sure = c.links.filter((l) => l.factory && l.kind !== 'unclear');
    for (const factory of new Set(sure.map((l) => l.factory))) {
      const row = per.get(factory) ?? { factory, wrote: 0, took_part: 0 };
      row[sure.some((l) => l.factory === factory && l.kind === 'wrote') ? 'wrote' : 'took_part']++;
      per.set(factory, row);
    }
  }
  return [...per.values()].sort((a, b) => b.wrote - a.wrote || b.took_part - a.took_part || a.factory.localeCompare(b.factory));
}

/** Every step of the period with its owner and, when the changes are known, its place; and the same by worker and phase. */
function stepsOf(measured, work, known) {
  const byStep = listedBy(work.links, 'step'), shared = new Set(work.links.filter((l) => l.shared).map((l) => l.step));
  const places = Object.fromEntries(PLACES.map((p) => [p, 0])), rows = new Map();
  const steps = measured.steps.map((s) => {
    const rec = work.steps.get(s.key), role = s.kind === 'sub-agent' ? rec?.role ?? s.role : null;
    const who = whoDid({ step: s.key, factory: null, ...rec, role });
    const place = known ? placeOf(byStep.get(rec?.copy_of ?? s.key) ?? [], work.defaultBranch) : null;
    if (place) places[place]++;

    const worker = workerOf(s, who), key = `${worker}\0${s.phase}`;
    const row = rows.get(key) ?? { who: worker, phase: s.phase, steps: 0, inferred: 0, cost_usd: 0, tokens: 0, without_cost: 0 };
    row.steps++;
    if (who.inferred) row.inferred++;
    row.cost_usd = round(row.cost_usd + s.cost_usd);
    row.tokens += s.tokens;
    if (!s.traced) row.without_cost++;
    rows.set(key, row);

    return {
      step: s.key, kind: s.kind, role: who.role, factory: who.factory, factory_version: who.factory_version, inferred: who.inferred, phase: s.phase,
      models: s.models, tokens: s.tokens, cost_usd: s.cost_usd, has_cost: s.traced, started_at: s.started_at, last_at: s.last_at,
      plan: s.plan, item: s.item, limit: s.limit, crossed: s.crossed, place, shared: shared.has(s.key), linked: rec != null,
    };
  });
  return { steps, places, rows: [...rows.values()].sort((a, b) => a.who.localeCompare(b.who) || b.steps - a.steps) };
}

/** The hosts of the install record (null: it names none) and whether it has recording switched off. */
function installRecord(repo) {
  try {
    const lock = JSON.parse(readFileSync(join(resolveOwnerRepo(repo), '.agents', 'sdlc-skills.lock.json'), 'utf8'));
    if (lock.v === 1) return { hosts: Array.isArray(lock.targets) ? lock.targets : null, off: lock.delivery_tracking === 'off' };
  } catch { /* no install record */ }
  return { hosts: null, off: false };
}
function transcriptsNotRecorded(repo, env) {
  try { return coverage(repo, { env }).missing_from_store; } catch { return null; /* shown as unknown */ }
}

/** What the report cannot show. `diagnostics`: those of the period. */
function gapsOf(repo, { env, measured, work, steps, known, diagnostics }) {
  const missing = transcriptsNotRecorded(repo, env), { hosts, off } = installRecord(repo), { unread } = measured;
  const ofKind = (kind) => diagnostics.filter((d) => d.kind === kind);
  const agentsOf = (kind) => ofKind(kind).map((d) => `claude:${d.session}:${d.agent_id ?? 'main'}`);
  const recorded = new Set(measured.steps.map((s) => s.key)), used = new Set(work.links.flatMap((l) => l.evidence));
  const torn = measured.steps.filter((s) => s.torn).map((s) => (s.kind === 'main' ? `claude:${s.key.split(':')[1]}:main` : s.key));
  const declared = [...work.steps.values()].flatMap((s) => s.evidence).filter((e) => e.t === 'declared');
  return {
    recording_off: off,
    steps_only_in_events: measured.only_in_events,
    people_without_steps: peopleWithoutSteps(repo),
    hosts: hosts?.map((host) => ({ host, sees: SEES[host] ?? 'nothing' })) ?? null,
    transcripts_not_recorded: missing,
    steps_without_start: measured.no_start,
    malformed_steps: unread.malformed_steps,
    malformed_events: unread.malformed_events,
    declared_without_change: known ? declared.filter((e) => !used.has(e)).length : null,
    steps_without_link_record: steps.filter((s) => s.kind === 'sub-agent' && !s.linked).length,
    captures_failed: ofKind('stop-hook-failed').length + ofKind('main-session-capture-failed').length,
    transcripts_read_in_part: new Set([...torn, ...agentsOf('incomplete-transcript')]).size,
    stops_without_record: new Set([...unread.stops_without_record, ...agentsOf('stop-without-transcript').filter((k) => !recorded.has(k))]).size,
    links_failed: ofKind('links-failed').length,
    malformed_links: work.malformed,
  };
}

/** `since` and `until` choose the changes by when they reached the default branch, and the steps by their start. Without
 * `since`: from the oldest record of any kind. */
export function traceReport(repo, { since = null, until = null, exec, env = process.env, now = Date.now() } = {}) {
  const asked = checkedPeriod(since, until), hi = asked.until ? Date.parse(asked.until) : Infinity;
  const profile = readProfile(repo), on = linksOn(repo), measured = periodSteps(repo, asked);
  const told = readDiagnosticRecords(repo).filter((d) => TOLD.has(d.kind));
  const began = oldestRecord(repo, { measured, told, hi });
  if (asked.since == null && asked.until != null && began === Infinity) {
    throw cliError('USAGE', `nothing is recorded before ${asked.until}; give --since to see the changes of that time`);
  }
  const period = { since: asked.since ?? (began < Infinity ? new Date(began).toISOString() : null), until: asked.until };
  const work = linkedWork(repo, { ...period, exec, partly: true });
  if (asked.since == null) period.since = work.from; // earlier when a declared change is older than every record
  const lo = period.since ? Date.parse(period.since) : 0;

  const known = work.source.kind !== 'no data', directKnown = !work.source.direct_reason;
  const housekeeping = new RegExp(`^(?:${housekeepingTypes(profile).join('|')})[:(]`, 'i');
  const changes = known ? changesOf(work, { lo, hi, directKnown, linksOn: on, housekeeping }) : null;
  const { period: _, ...time } = effortRollup(repo, asked);
  const { steps, places, rows } = stepsOf(measured, work, known);
  const diagnostics = told.filter((d) => { const at = Date.parse(d.at); return at >= lo && at < hi; });
  return {
    v: 'trace.v1', generated_at: nowIso(now), repository: work.repository, default_branch: work.defaultBranch, period, source: work.source,
    totals: known ? totalsOf(changes, directKnown) : null,
    groups: known ? groupsOf(changes, directKnown) : null,
    factories: known ? factoriesOf(changes) : null,
    changes,
    work: rows,
    places: known ? places : null,
    steps,
    time,
    limits: { ...measured.limits, check_unavailable: diagnostics.filter((d) => d.kind === 'budget-check-unavailable').length },
    gaps: gapsOf(repo, { env, measured, work, steps, known, diagnostics }),
  };
}
