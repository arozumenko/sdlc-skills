// STDLIB ONLY. The text of `report --trace`, from what `traceReport` found (lib/trace.mjs).
import { nameOf } from './links-list.mjs';
import { NO_DATA } from './steps.mjs';
import { GROUPS, PLACES } from './trace.mjs';

/** Crossed limits listed in the text; the rest are in --json. */
const CROSSED_SHOWN = 20;
const TEXT_COLUMN = /^(?:Who|Phase|Group|Factory|Place|Limit)$/;

const number = (n) => n.toLocaleString('en-US');
const count = (n, one, many = `${one}s`) => `${number(n)} ${n === 1 ? one : many}`;
const usd = (n) => `$${n.toFixed(2)}`;
const hours = (s) => `${(s / 3600).toFixed(1)} h`;
const row = (cells) => `| ${cells.join(' | ')} |`;
const table = (head, rows) => [
  row(head),
  `|${head.map((h) => (TEXT_COLUMN.test(h) ? '---' : '---:')).join('|')}|`,
  ...rows.map(row),
  '',
];

export function renderTrace(d) {
  const lines = [
    '# Work and changes', '',
    `Period: ${d.period.since ?? 'the start'} to ${d.period.until ?? 'now'} (end excluded). Generated ${d.generated_at}.`,
    'From the records on this machine. The report shows facts and gives no verdict.', '',
    ...changesText(d), ...stepsText(d), ...timeText(d.time), ...limitsText(d.limits), ...gapsText(d.gaps), ...listText(d),
  ];
  return `${lines.join('\n')}\n`;
}

const onlyCommits = (d) => d.source.kind === 'commits';

function changesText(d) {
  const commits = onlyCommits(d);
  const title = [`## ${commits ? 'Commits on' : 'Changes merged into'} ${d.default_branch ?? 'the default branch'}`, ''];
  if (!d.changes) return [...title, `no data: ${d.source.reason}`, ''];

  const { totals } = d;
  const intro = commits
    ? `Pull requests could not be read (${d.source.reason}). These are commits, not changes: one change may be several, `
      + 'and a squash merge cannot be linked to the work in it.'
    : `${count(totals.pull_requests, 'pull request')}; commits made straight to the branch: `
      + `${totals.direct_commits ?? `no data (${d.source.direct_reason})`}. ${totals.housekeeping} of them housekeeping by title. `
      + 'Each is in the first group that fits.';
  const head = ['Group', ...(commits ? [] : ['Pull requests']), 'Direct commits', 'Of these, housekeeping', 'Declared links', 'Known only from those'];
  const groups = GROUPS.map((name) => {
    const g = d.groups[name];
    return [name, ...(commits ? [] : [g.pull_requests]), g.direct_commits ?? 'no data', g.housekeeping, g.declared_links, g.only_declared];
  });
  const factories = !d.factories.length ? [] : [
    '### By factory', '',
    'A change that several factories worked on counts for each of them, so do not add these up.', '',
    ...table(['Factory', 'Wrote', 'Took part'], d.factories.map((f) => [f.factory, f.wrote, f.took_part])),
  ];
  return [
    ...title, intro, '', ...table(head, groups),
    '"No link found" does not mean that the work was done by hand: a colleague\'s steps may be on another machine.', '',
    ...factories,
  ];
}

function stepsText(d) {
  const withoutCost = d.steps.filter((s) => !s.has_cost).length;
  const lines = ['## All steps', '', `${count(d.steps.length, 'step')} started in the period, merged or not; ${withoutCost} without a cost.`, ''];
  if (d.work.length) {
    const rows = d.work.map((w) => [w.who, w.phase, w.steps, usd(w.cost_usd), number(w.tokens), w.without_cost]);
    lines.push(...table(['Who', 'Phase', 'Steps', 'Cost', 'Tokens', 'Without a cost'], rows));
  }
  const inferred = d.steps.filter((s) => s.inferred).length;
  if (inferred) lines.push(`For ${count(inferred, 'step')} the factory is inferred from the role, because the record does not name one.`, '');
  if (d.places) lines.push('Where the work is now:', '', ...table(['Place', 'Steps'], PLACES.map((p) => [p, d.places[p]])));
  return lines;
}

function timeText(t) {
  const share = t.shares[300];
  const shown = share === NO_DATA ? `no data (${t.share_reason ?? 'no time recorded'})` : `${(share * 100).toFixed(1)}%`;
  return [
    '## Human and agent time', '',
    `Human ${hours(t.human_s)} (a pause counts as at most 300 s), agents ${hours(t.agent_clock_s)} on the clock `
      + `and ${hours(t.agent_hours_s)} added up. Human share: ${shown}.`, '',
  ];
}

function limitsText(m) {
  const line = (label, b) => [label, b.usd != null ? usd(b.usd) : 'per task', b.steps, usd(b.cost_usd)];
  const crossed = m.crossed.slice(0, CROSSED_SHOWN).map((c) => (c.limit === 'plan-range'
    ? `- ${c.step}: its task went over ${usd(c.limit_usd)}, with ${usd(c.cost_usd)} of this step`
    : `- ${c.step}: ${usd(c.cost_usd)}, limit ${usd(c.limit_usd)}`));
  if (m.crossed.length > CROSSED_SHOWN) crossed.push(`- and ${m.crossed.length - CROSSED_SHOWN} more, in --json`);
  if (crossed.length) crossed.push('');
  return [
    '## Limits', '',
    ...table(['Limit', 'Amount', 'Steps', 'Cost'], [
      line('Range of a plan task', m.plan_range),
      line('Default for an agent or Codex run', m.default_dispatch),
      line('Default for a main-session segment', m.default_session),
    ]),
    `${count(m.crossed.length, 'step')} crossed a limit. In Claude Code a crossing warns and work goes on, unless the profile sets stepBudget to off; only a planned task far over its range is stopped. The range of a task is checked at run time, `
      + `as well as the evidence allows (${count(m.check_unavailable, 'time')} it did not).`, '',
    ...(m.not_comparable ? [`${count(m.not_comparable, 'step')} used a model without a price and cannot be fully compared with the limit.`, ''] : []),
    ...crossed,
  ];
}

function hostGaps(hosts) {
  if (hosts == null) return ['The install record names no hosts, so work on a host without records is not named here.'];
  return hosts.filter((h) => h.sees !== 'step and role').map((h) => (h.sees === 'nothing'
    ? `${h.host}: no step is recorded on this host.`
    : `${h.host}: a step has no role and no link; its runs are here only after \`backfill --codex\`.`));
}

function gapsText(g) {
  const gaps = [], when = (is, text) => { if (is) gaps.push(text()); };
  const inEvents = g.steps_only_in_events;
  when(g.recording_off, () => 'Automatic recording is switched off in this project, so its newer work may be missing.');
  when(inEvents.steps, () => `${count(inEvents.steps, 'step is', 'steps are')} known only from the events and `
    + `${inEvents.steps === 1 ? 'is' : 'are'} not in the tables above: ${usd(inEvents.cost_usd)}, and ${inEvents.without_cost} without a cost.`);
  when(g.people_without_steps, () => `${count(g.people_without_steps, 'person has', 'people have')} events here, `
    + 'but their steps are not on this machine.');
  gaps.push(...hostGaps(g.hosts));
  when(g.transcripts_not_recorded == null, () => 'Whether transcripts on disk are missing from the records is unknown.');
  when(g.transcripts_not_recorded, () => `${count(g.transcripts_not_recorded, 'transcript')} on disk not in the records; `
    + '`backfill --transcripts` adds them.');
  when(g.steps_without_link_record, () => `${count(g.steps_without_link_record, 'step')} without a link record: from before links were recorded, `
    + 'or the recording failed or was off. `backfill --links` recovers what is still on disk.');
  when(g.malformed_steps, () => `${count(g.malformed_steps, 'line')} of the step files cannot be read, so its cost is missing here.`);
  when(g.malformed_events, () => `${count(g.malformed_events, 'line')} of the event files cannot be read, so limits and tasks may be wrong.`);
  when(g.stops_without_record, () => `${count(g.stops_without_record, 'agent stop')} came without a transcript. `
    + 'The host also sends such stops when no agent was launched, so this does not prove that work is missing.');
  when(g.transcripts_read_in_part, () => `${count(g.transcripts_read_in_part, 'transcript was', 'transcripts were')} read only in part, `
    + 'so their tokens and cost may be too low.');
  when(g.captures_failed, () => `${count(g.captures_failed, 'recording')} failed (\`doctor\` says why); the steps and their cost may be missing.`);
  when(g.declared_without_change, () => `${count(g.declared_without_change, 'declared link names', 'declared links name')} a change that was not found, `
    + 'or could not be read.');
  when(g.links_failed, () => `${count(g.links_failed, 'time')} the links of a step could not be recorded (\`doctor\` says why).`);
  when(g.malformed_links, () => `${count(g.malformed_links, 'line')} of the links file cannot be read.`);
  when(g.steps_without_start, () => `${count(g.steps_without_start, 'step')} without a start time, left out.`);
  gaps.push(
    'When an agent commits edits that a person left in the folder, or squashes a person\'s branch, the commit counts as the agent\'s.',
    'Work of a tool that a project starts itself is seen only when the project declares it (`link`).',
  );
  return ['## What this report cannot see', '', ...gaps.map((text) => `- ${text}`), ''];
}

/** The links of a change as `js-dev (factory 1.0) wrote`, equal ones once with their number. */
function whoWorked(links) {
  const times = new Map();
  for (const l of links) {
    const text = `${nameOf(l)} ${l.kind === 'unclear' ? 'perhaps' : l.kind}${l.declared ? ', declared' : ''}`;
    times.set(text, (times.get(text) ?? 0) + 1);
  }
  return [...times].map(([text, n]) => (n > 1 ? `${text} (${n} steps)` : text)).join('; ');
}

function changeLine(c) {
  const id = c.number != null ? `#${c.number}` : c.sha.slice(0, 7), about = c.links.length ? whoWorked(c.links) : c.reason;
  return `- ${id} ${c.title ?? c.subject}${c.housekeeping ? ' [housekeeping]' : ''}${about ? `: ${about}` : ''}`;
}

function listText(d) {
  if (!d.changes?.length) return [];
  const lines = [`## Every ${onlyCommits(d) ? 'commit' : 'change'}`, ''];
  for (const group of GROUPS) {
    const own = d.changes.filter((c) => c.group === group);
    if (own.length) lines.push(`### ${group[0].toUpperCase()}${group.slice(1)}`, '', ...own.map(changeLine), '');
  }
  return lines;
}
