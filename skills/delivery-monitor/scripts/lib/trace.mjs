// STDLIB ONLY. `report --trace`: which steps worked on which merged changes, what all steps cost, and what the records cannot show.
// Facts only: it sets no threshold and gives no verdict.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { peopleWithoutSteps } from './dispatches.mjs';
import { effortRollup } from './effort.mjs';
import { linkedWork, nameOf, whenOf, whoDid } from './links-list.mjs';
import { linksOn, readLinks } from './links.mjs';
import { cliError, nowIso, resolveOwnerRepo } from './paths.mjs';
import { readDiagnosticRecords } from './report.mjs';
import { checkedPeriod, housekeepingTypes, NO_DATA, periodSteps, readProfile } from './steps.mjs';
import { coverage } from './transcript-backfill.mjs';

export const GROUPS = ['factory wrote it', 'factory took part', 'another agent', 'main session only', 'unclear', 'cannot link', 'no link found'];
export const PLACES = ['merged change', 'open change', 'change closed without a merge', 'another branch', 'unclear', 'no change'];
const SEES = { claude: 'step and role', codex: 'step without role' };
/** The diagnostics that say something is missing from the report. */
const TOLD = new Set(['stop-hook-failed', 'main-session-capture-failed', 'links-failed', 'incomplete-transcript', 'stop-without-transcript', 'budget-check-unavailable']);
const isDeclared = (l) => l.evidence.every((e) => e.t === 'declared'), add = (o, k, n = 1) => { o[k] = (o[k] ?? 0) + n; };
const round = (n) => Math.round(n * 1e6) / 1e6;

/** The first group of GROUPS that the links of a change support; `only_declared` when no observed link does. */
function groupOf(links) {
  const sure = links.filter((l) => l.kind !== 'unclear'), rules = [(l) => l.factory != null && l.kind === 'wrote', (l) => l.factory != null, (l) => !l.main_session, () => true];
  for (const [i, rule] of rules.entries()) { const by = sure.filter(rule); if (by.length) return { group: GROUPS[i], only_declared: by.every(isDeclared) }; }
  return links.length ? { group: 'unclear', only_declared: false } : null;
}
/** Where a step's work went: the furthest of its changes. */
function placeOf(links, defaultBranch) {
  const at = links.filter((l) => l.kind !== 'unclear').map(({ change: c }) => (c.shas != null || (c.state === 'MERGED' && c.base === defaultBranch) ? 0 : c.state === 'OPEN' ? 1 : c.state === 'MERGED' ? 3 : 2));
  return at.length ? PLACES[Math.min(...at)] : links.length ? 'unclear' : 'no change';
}
/** Whose work it is, for the table of all work. A Codex run has no role: its session file names none. */
function workerOf(step, who) {
  if (step.kind === 'main') return 'main session'; if (step.kind === 'codex') return 'Codex run (no role)';
  return who.factory ?? (who.disputed ? 'factory disputed' : who.role ? 'agent of no known factory' : 'agent without a role');
}

/** `since` and `until` choose the changes by when they reached the default branch, and the steps by their start. Without `since`: from the oldest record of any kind. */
export function traceReport(repo, { since = null, until = null, exec, env = process.env, now = Date.now() } = {}) {
  const asked = checkedPeriod(since, until), hi = asked.until ? Date.parse(asked.until) : Infinity, profile = readProfile(repo), on = linksOn(repo);
  const measured = periodSteps(repo, asked), told = readDiagnosticRecords(repo).filter((d) => TOLD.has(d.kind)), began = [...told.map((d) => Date.parse(d.at)), ...measured.steps.map((s) => Date.parse(s.started_at)), ...[...readLinks(repo).steps.values()].flatMap((s) => [Date.parse(s.at), ...s.evidence.map((e) => e.at)])].reduce((a, b) => (b < a && b < hi ? b : a), Infinity);
  if (asked.since == null && asked.until != null && began === Infinity) throw cliError('USAGE', `nothing is recorded before ${asked.until}; give --since to see the changes of that time`);
  const period = { since: asked.since ?? (began < Infinity ? new Date(began).toISOString() : null), until: asked.until }, work = linkedWork(repo, { ...period, exec, partly: true });
  if (asked.since == null) period.since = work.from; // earlier when a declared change is older than every record
  const lo = period.since ? Date.parse(period.since) : 0, known = work.source.kind !== 'no data', listed = !work.source.direct_reason, linksOf = new Map(), byStep = new Map();
  for (const l of work.links) { linksOf.set(l.change, [...(linksOf.get(l.change) ?? []), l]); byStep.set(l.step, [...(byStep.get(l.step) ?? []), l]); }

  const housekeeping = new RegExp(`^(?:${housekeepingTypes(profile).join('|')})[:(]`, 'i'), landed = [...work.prs.filter((p) => p.state === 'MERGED' && p.base === work.defaultBranch), ...(listed ? work.direct : [])];
  const why = (c) => (!on ? 'links are switched off (captureBranch)' : work.first == null ? 'no links are recorded' : whenOf(c) < work.first ? 'before links were recorded' : null);
  const changes = landed.filter((c) => whenOf(c) < hi && whenOf(c) >= lo).sort((a, b) => whenOf(b) - whenOf(a)).map((c) => {
    const links = linksOf.get(c) ?? [], reason = links.length ? null : why(c), g = groupOf(links) ?? { group: reason ? 'cannot link' : 'no link found', only_declared: false }, title = c.title ?? c.subject;
    return { ...(c.number != null ? { number: c.number, title } : { sha: c.sha, subject: title }), at: new Date(whenOf(c)).toISOString(), housekeeping: housekeeping.test(title), ...g, ...(reason ? { reason } : {}),
      links: links.map((l) => ({ step: l.step, role: l.role, main_session: l.main_session, factory: l.factory, factory_version: l.factory_version, inferred: l.inferred, ...(l.disputed ? { disputed: true } : {}), kind: l.kind, shared: l.shared, declared: isDeclared(l), evidence: l.evidence })) };
  });
  const groups = Object.fromEntries(GROUPS.map((g) => { const own = changes.filter((c) => c.group === g); return [g, { pull_requests: own.filter((c) => c.number != null).length, direct_commits: listed ? own.filter((c) => c.number == null).length : null, housekeeping: own.filter((c) => c.housekeeping).length, declared_links: own.reduce((n, c) => n + c.links.filter((l) => l.declared).length, 0), only_declared: own.filter((c) => c.only_declared).length }]; }));
  const per = new Map(); for (const c of changes) for (const f of new Set(c.links.filter((l) => l.factory && l.kind !== 'unclear').map((l) => l.factory))) { const p = per.get(f) ?? { factory: f, wrote: 0, took_part: 0 }; p[c.links.some((l) => l.factory === f && l.kind === 'wrote') ? 'wrote' : 'took_part']++; per.set(f, p); }

  const { period: _, ...time } = effortRollup(repo, asked), used = new Set(work.links.flatMap((l) => l.evidence)), places = Object.fromEntries(PLACES.map((p) => [p, 0])), rows = new Map(), wrote = new Set(work.links.filter((l) => l.shared).map((l) => l.step));
  const steps = measured.steps.map((s) => {
    const rec = work.steps.get(s.key), who = whoDid({ step: s.key, factory: null, ...rec, role: s.kind === 'sub-agent' ? rec?.role ?? s.role : null }), place = known ? placeOf(byStep.get(rec?.copy_of ?? s.key) ?? [], work.defaultBranch) : null; if (place) places[place]++;
    const worker = workerOf(s, who), phase = s.phase, key = `${worker}\0${phase}`, r = rows.get(key) ?? { who: worker, phase, steps: 0, inferred: 0, cost_usd: 0, tokens: 0, without_cost: 0 };
    r.steps++; if (who.inferred) r.inferred++; r.cost_usd = round(r.cost_usd + s.cost_usd); r.tokens += s.tokens; if (!s.traced) r.without_cost++; rows.set(key, r);
    return { step: s.key, kind: s.kind, role: who.role, factory: who.factory, factory_version: who.factory_version, inferred: who.inferred, phase, models: s.models, tokens: s.tokens, cost_usd: s.cost_usd, has_cost: s.traced, started_at: s.started_at, last_at: s.last_at, plan: s.plan, item: s.item, limit: s.limit, crossed: s.crossed, place, shared: wrote.has(s.key), linked: rec != null };
  });
  const agentOf = (d) => `claude:${d.session}:${d.agent_id ?? 'main'}`, recorded = new Set(measured.steps.map((s) => s.key)); let missing = null; try { missing = coverage(repo, { env }).missing_from_store; } catch { /* shown as unknown */ }
  const file = join(resolveOwnerRepo(repo), '.agents', 'sdlc-skills.lock.json'); let hosts = null, off = false; try { const lock = JSON.parse(readFileSync(file, 'utf8')); if (lock.v === 1 && Array.isArray(lock.targets)) hosts = lock.targets; off = lock.v === 1 && lock.delivery_tracking === 'off'; } catch { /* no install record */ }
  const diagnostics = told.filter((d) => { const at = Date.parse(d.at); return at >= lo && at < hi; }), of = (kind) => diagnostics.filter((d) => d.kind === kind).length;
  return { v: 'trace.v1', generated_at: nowIso(now), repository: work.repository, default_branch: work.defaultBranch, period, source: work.source,
    totals: known ? { pull_requests: changes.filter((c) => c.number != null).length, direct_commits: listed ? changes.filter((c) => c.number == null).length : null, housekeeping: changes.filter((c) => c.housekeeping).length } : null,
    groups: known ? groups : null, factories: known ? [...per.values()].sort((a, b) => b.wrote - a.wrote || b.took_part - a.took_part || a.factory.localeCompare(b.factory)) : null, changes: known ? changes : null,
    work: [...rows.values()].sort((a, b) => a.who.localeCompare(b.who) || b.steps - a.steps), places: known ? places : null, steps, time, limits: { ...measured.limits, check_unavailable: of('budget-check-unavailable') },
    gaps: { recording_off: off, steps_only_in_events: measured.only_in_events, people_without_steps: peopleWithoutSteps(repo), hosts: hosts?.map((host) => ({ host, sees: SEES[host] ?? 'nothing' })) ?? null, transcripts_not_recorded: missing, steps_without_start: measured.no_start, malformed_steps: measured.unread.malformed_steps, malformed_events: measured.unread.malformed_events, declared_without_change: known ? [...work.steps.values()].flatMap((s) => s.evidence).filter((e) => e.t === 'declared' && !used.has(e)).length : null, steps_without_link_record: steps.filter((s) => s.kind === 'sub-agent' && !s.linked).length, captures_failed: of('stop-hook-failed') + of('main-session-capture-failed'), transcripts_read_in_part: new Set([...measured.steps.filter((s) => s.torn).map((s) => (s.kind === 'main' ? `claude:${s.key.split(':')[1]}:main` : s.key)), ...diagnostics.filter((d) => d.kind === 'incomplete-transcript').map(agentOf)]).size,
      stops_without_record: new Set([...measured.unread.stops_without_record, ...diagnostics.filter((d) => d.kind === 'stop-without-transcript').map(agentOf).filter((k) => !recorded.has(k))]).size, links_failed: of('links-failed'), malformed_links: work.malformed } };
}

const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map((h) => (/^(?:Who|Phase|Group|Factory|Place|Limit)$/.test(h) ? '---' : '---:')).join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`), ''];
const count = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`, usd = (n) => `$${n.toFixed(2)}`, hours = (s) => `${(s / 3600).toFixed(1)} h`;
/** The links of a change as `js-dev (factory 1.0) wrote`, equal ones once with their number. */
function whoWorked(links) {
  const by = {}; for (const l of links) add(by, `${nameOf(l)} ${l.kind === 'unclear' ? 'perhaps' : l.kind}${l.declared ? ', declared' : ''}`);
  return Object.entries(by).map(([text, n]) => (n > 1 ? `${text} (${n} steps)` : text)).join('; ');
}
export function renderTrace(d) {
  const L = ['# Work and changes', '', `Period: ${d.period.since ?? 'the start'} to ${d.period.until ?? 'now'} (end excluded). Generated ${d.generated_at}.`, 'From the records on this machine. The report shows facts and gives no verdict.', ''];
  const commits = d.source.kind === 'commits';
  L.push(`## ${commits ? 'Commits on' : 'Changes merged into'} ${d.default_branch ?? 'the default branch'}`, '');
  if (!d.changes) L.push(`no data: ${d.source.reason}`, '');
  else {
    if (commits) L.push(`Pull requests could not be read (${d.source.reason}). These are commits, not changes: one change may be several, and a squash merge cannot be linked to the work in it.`, '');
    else L.push(`${count(d.totals.pull_requests, 'pull request')}; commits made straight to the branch: ${d.totals.direct_commits ?? `no data (${d.source.direct_reason})`}. ${d.totals.housekeeping} of them housekeeping by title. Each is in the first group that fits.`, '');
    L.push(...table(['Group', ...(commits ? [] : ['Pull requests']), 'Direct commits', 'Of these, housekeeping', 'Declared links', 'Known only from those'], GROUPS.map((g) => [g, ...(commits ? [] : [d.groups[g].pull_requests]), d.groups[g].direct_commits ?? 'no data', d.groups[g].housekeeping, d.groups[g].declared_links, d.groups[g].only_declared])));
    L.push('"No link found" does not mean that the work was done by hand: a colleague\'s steps may be on another machine.', '');
    if (d.factories.length) L.push('### By factory', '', 'A change that several factories worked on counts for each of them, so do not add these up.', '', ...table(['Factory', 'Wrote', 'Took part'], d.factories.map((f) => [f.factory, f.wrote, f.took_part])));
  }
  L.push('## All steps', '', `${count(d.steps.length, 'step')} started in the period, merged or not; ${d.steps.filter((s) => !s.has_cost).length} without a cost.`, '');
  if (d.work.length) L.push(...table(['Who', 'Phase', 'Steps', 'Cost', 'Tokens', 'Without a cost'], d.work.map((w) => [w.who, w.phase, w.steps, usd(w.cost_usd), w.tokens.toLocaleString('en-US'), w.without_cost])));
  const guessed = d.steps.filter((s) => s.inferred).length; if (guessed) L.push(`For ${count(guessed, 'step')} the factory is inferred from the role, because the record does not name one.`, '');
  if (d.places) L.push('Where the work is now:', '', ...table(['Place', 'Steps'], PLACES.map((p) => [p, d.places[p]])));
  const t = d.time, share = t.shares[300];
  L.push('## Human and agent time', '', `Human ${hours(t.human_s)} (a pause counts as at most 300 s), agents ${hours(t.agent_clock_s)} on the clock and ${hours(t.agent_hours_s)} added up. Human share: ${share === NO_DATA ? `no data (${t.share_reason ?? 'no time recorded'})` : `${(share * 100).toFixed(1)}%`}.`, '');
  const m = d.limits, line = (label, b) => [label, b.usd != null ? usd(b.usd) : 'per task', b.steps, usd(b.cost_usd)];
  L.push('## Limits', '', ...table(['Limit', 'Amount', 'Steps', 'Cost'], [line('Range of a plan task', m.plan_range), line('Default for an agent or Codex run', m.default_dispatch), line('Default for a main-session segment', m.default_session)]),
    `${count(m.crossed.length, 'step')} crossed a limit. The default limits are only compared here; the range of a task is checked at run time, as well as the evidence allows (${count(m.check_unavailable, 'time')} it did not).`, '', ...m.crossed.slice(0, 20).map((c) => (c.limit === 'plan-range' ? `- ${c.step}: its task went over ${usd(c.limit_usd)}, with ${usd(c.cost_usd)} of this step` : `- ${c.step}: ${usd(c.cost_usd)}, limit ${usd(c.limit_usd)}`)), ...(m.crossed.length > 20 ? [`- and ${m.crossed.length - 20} more, in --json`] : []), ...(m.crossed.length ? [''] : []));
  const g = d.gaps;
  L.push('## What this report cannot see', '', ...(g.recording_off ? ['- Automatic recording is switched off in this project, so its newer work may be missing.'] : []),
    ...(g.steps_only_in_events.steps ? [`- ${count(g.steps_only_in_events.steps, 'step is', 'steps are')} known only from the events and ${g.steps_only_in_events.steps === 1 ? 'is' : 'are'} not in the tables above: ${usd(g.steps_only_in_events.cost_usd)}, and ${g.steps_only_in_events.without_cost} without a cost.`] : []), ...(g.people_without_steps ? [`- ${count(g.people_without_steps, 'person has', 'people have')} events here, but their steps are not on this machine.`] : []),
    ...(g.hosts == null ? ['- The install record names no hosts, so work on a host without records is not named here.'] : g.hosts.filter((h) => h.sees !== 'step and role').map((h) => (h.sees === 'nothing' ? `- ${h.host}: no step is recorded on this host.` : `- ${h.host}: a step has no role and no link; its runs are here only after \`backfill --codex\`.`))),
    ...(g.transcripts_not_recorded == null ? ['- Whether transcripts on disk are missing from the records is unknown.'] : g.transcripts_not_recorded ? [`- ${count(g.transcripts_not_recorded, 'transcript')} on disk not in the records; \`backfill --transcripts\` adds them.`] : []),
    ...(g.steps_without_link_record ? [`- ${count(g.steps_without_link_record, 'step')} without a link record: from before links were recorded, or the recording failed or was off. \`backfill --links\` recovers what is still on disk.`] : []),
    ...(g.malformed_steps ? [`- ${count(g.malformed_steps, 'line')} of the step files cannot be read, so its cost is missing here.`] : []), ...(g.malformed_events ? [`- ${count(g.malformed_events, 'line')} of the event files cannot be read, so limits and tasks may be wrong.`] : []), ...(g.stops_without_record ? [`- ${count(g.stops_without_record, 'agent stop')} came without a transcript. The host also sends such stops when no agent was launched, so this does not prove that work is missing.`] : []),
    ...(g.transcripts_read_in_part ? [`- ${count(g.transcripts_read_in_part, 'transcript was', 'transcripts were')} read only in part, so their tokens and cost may be too low.`] : []),
    ...(g.captures_failed ? [`- ${count(g.captures_failed, 'recording')} failed (\`doctor\` says why); the steps and their cost may be missing.`] : []), ...(g.declared_without_change ? [`- ${count(g.declared_without_change, 'declared link names', 'declared links name')} a change that was not found, or could not be read.`] : []),
    ...(g.links_failed ? [`- ${count(g.links_failed, 'time')} the links of a step could not be recorded (\`doctor\` says why).`] : []), ...(g.malformed_links ? [`- ${count(g.malformed_links, 'line')} of the links file cannot be read.`] : []), ...(g.steps_without_start ? [`- ${count(g.steps_without_start, 'step')} without a start time, left out.`] : []),
    '- When an agent commits edits that a person left in the folder, or squashes a person\'s branch, the commit counts as the agent\'s.', '- Work of a tool that a project starts itself is seen only when the project declares it (`link`).', '');
  if (d.changes?.length) { L.push(`## Every ${commits ? 'commit' : 'change'}`, ''); for (const g of GROUPS) { const own = d.changes.filter((c) => c.group === g); if (!own.length) continue; L.push(`### ${g[0].toUpperCase()}${g.slice(1)}`, '', ...own.map((c) => `- ${c.number != null ? `#${c.number}` : c.sha.slice(0, 7)} ${c.title ?? c.subject}${c.housekeeping ? ' [housekeeping]' : ''}${c.links.length ? `: ${whoWorked(c.links)}` : c.reason ? `: ${c.reason}` : ''}`), ''); } }
  return `${L.join('\n')}\n`;
}
