import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendObservation, makeObservation } from './events.mjs';
import { saveRun } from './plan.mjs';
import { deliveryDir, eventsPath, plansDir, runPath, sha256 } from './paths.mjs';
import { assemble, renderMarkdown, renderHtml, renderStatus, loadProfile, escHtml, UNCONDITIONAL_CAVEATS } from './report.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'dm-report-'));
const R = 'sec/run-1';
const seed = (repo) => {
  saveRun(repo, { run: R, campaign_id: 'sec', run_id: 'run-1', version: 1, status: 'open', observation_start: '2026-09-07T00:00:00Z', canonical_sha256: 'c'.repeat(64), items: [
    { item_id: `${R}/campaign`, ref: 'sec', level: 'campaign', parent_item_id: null }, { item_id: `${R}/mission-g1`, ref: 'G1', level: 'mission', parent_item_id: `${R}/campaign`, sequence: 1 },
    { item_id: `${R}/task-a`, ref: 'TASK-A', level: 'task', parent_item_id: `${R}/mission-g1`, class: 'S' }, { item_id: `${R}/task-b`, ref: 'TASK-B', level: 'task', parent_item_id: `${R}/mission-g1`, class: 'M' }, { item_id: `${R}/task-z`, ref: 'TASK-Z', level: 'task', parent_item_id: `${R}/mission-g1`, class: 'M' }] });
  const o = (id, ref, level, event, at, over = {}) => appendObservation(repo, makeObservation({ user: 'u', host: over.source === 'hook' ? 'claude' : 'cli', plan: R, item_id: `${R}/${id}`, ref, level, event, at, transition_id: `${R}/${id}/${event}/${over.t ?? 'episode-1'}`, source: over.source ?? 'cli', source_record_id: `${event}-${id}`, meta: { version: 1, ...(over.meta ?? {}) } }, { now: 0 }), { slug: 'u', now: 0 });
  o('task-a', 'TASK-A', 'task', 'created', '2026-09-07T09:00:00Z'); o('task-b', 'TASK-B', 'task', 'created', '2026-09-07T09:00:00Z');
  o('task-a', 'TASK-A', 'task', 'dispatched', '2026-09-09T09:00:00Z', { source: 'hook', t: 'agent-1' }); o('task-a', 'TASK-A', 'task', 'done', '2026-09-09T11:00:00Z');
  o('task-b', 'TASK-B', 'task', 'dispatched', '2026-09-10T09:00:00Z', { source: 'hook', t: 'agent-2' });
  // an observation for an item no run knows
  appendFileSync(eventsPath(repo, 'u'), `${JSON.stringify(makeObservation({ user: 'u', host: 'cli', plan: 'ghost/run-9', item_id: 'ghost/run-9/task-x', ref: 'X', level: 'task', event: 'done', at: '2026-09-09T00:00:00Z', transition_id: 'ghost/run-9/task-x/done/episode-1', source: 'cli', source_record_id: 'g1', meta: { version: 1 } }, { now: 0 }))}\n`);
};
const NOW = Date.parse('2026-09-21T00:00:00Z');

test('historical registration alone supplies per-item creation cohorts and lead time', async () => {
  const { execFileSync } = await import('node:child_process');
  const { main } = await import('../delivery.mjs');
  const repo = tmp();
  const g = (args, at = '2026-09-10T08:00:00Z') => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x', GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } });
  g(['init', '-q', '-b', 'main']);
  const block = { campaign_id: 'sec', run_id: 'run-1', version: 1, factory: 'feature-development', observation_start: '2026-09-01T00:00:00Z', source_epoch: { from: '2026-09-01T00:00:00Z', until: null, integration_ref: 'main' }, campaign: { ref: 'sec' }, mission_kind: 'group', missions: [{ ref: 'G1', sequence: 1, tasks: [{ ref: 'TASK-001' }] }] };
  const commit = (at) => { writeFileSync(join(repo, 'plan.json'), JSON.stringify(block)); g(['add', 'plan.json']); g(['commit', '-q', '-m', 'plan'], at); };
  commit('2026-09-10T08:00:00Z'); block.missions[0].tasks.push({ ref: 'TASK-002' }); commit('2026-09-12T08:00:00Z');
  const io = { write() {} }, now = Date.parse('2026-09-18T12:00:00Z');
  const call = (args) => main(args, { repo, now, stdout: io, stderr: io, env: { DELIVERY_NO_SYNC: '1' } });
  assert.equal(await call(['plan', 'register', '--from', 'plan.json', '--id', 'reg']), 0);
  for (const ref of ['TASK-001', 'TASK-002']) assert.equal(await call(['event', ref, 'done', '--id', ref, '--at', '2026-09-16T10:00:00Z']), 0);
  const d = assemble(repo, { since: '2026-09-10T00:00:00Z', cutoff: '2026-09-17T00:00:00Z', now, filters: { level: 'task' } });
  assert.equal(d.plans[0].metrics.flow.task.strata.all.lead_time.min, 98 * 3600);
  assert.equal(d.plans[0].metrics.flow.task.strata.all.lead_time.max, 146 * 3600);
  const creation = assemble(repo, { since: '2026-09-10T00:00:00Z', cutoff: '2026-09-11T00:00:00Z', now, filters: { level: 'task' } });
  assert.equal(creation.plans[0].metrics.cohorts.created, 1);
});

test('assemble: window defaults normalised, read-once provenance, coverage counts (unregistered, registration gaps), unconditional caveats', () => {
  const repo = tmp(); seed(repo);
  const doc = assemble(repo, { now: NOW });
  const e = doc.envelope;
  assert.equal(e.window.since, '2026-09-07T00:00:00.000Z'); assert.equal(e.window.effective_end, '2026-09-21T00:00:00.000Z');
  assert.equal(e.sources.events_files.length, 1); assert.match(e.sources.events_files[0].sha256, /^[0-9a-f]{64}$/);
  assert.match(e.sources.plans[0].file_sha256, /^[0-9a-f]{64}$/); assert.equal(e.sources.plans[0].canonical_sha256, 'c'.repeat(64)); assert.equal(e.sources.profile.source, 'template-default');
  assert.equal(e.schema.ledger, 2); assert.equal(e.policy.durations, 'seconds; hours rounded at render');
  assert.equal(e.coverage.unregistered, 1); assert.equal(e.coverage.registration_gaps, 3, 'campaign, G1, TASK-Z have no created');
  for (const c of UNCONDITIONAL_CAVEATS) assert.ok(e.caveats.includes(c), c);
  const m = doc.plans[0].metrics;
  assert.deepEqual(m.flow.task.strata.all.cycle_time.samples, [7200]); assert.equal(m.wip.task, 1);
  assert.equal(doc.plans[0].items.find((i) => i.ref === 'TASK-B').state, 'in_progress');
  assert.throws(() => assemble(repo, { now: NOW, since: '2026-09-22T00:00:00Z' }), (x) => x.code === 'USAGE');
  assert.throws(() => assemble(repo, { now: NOW, plans: ['nope/x'] }), (x) => x.code === 'NO-PLAN');
  assert.throws(() => assemble(repo, { now: Date.parse('2026-09-01T00:00:00Z'), until: '2026-09-02T00:00:00Z', since: '2026-08-01T00:00:00Z' }), (x) => x.code === 'NO-EVENTS', 'no observations before the effective end');
  assert.equal(assemble(repo, { now: NOW, since: '2026-09-15T00:00:00Z' }).plans[0].metrics.cohorts.completed, 0, 'events exist but none in the window → measurable zero');
});

test('renderMarkdown: sections, n beside figures, strata, per-item estimate rows, em-dash reasons, no byPerson/mean headline', () => {
  const repo = tmp(); seed(repo);
  const md = renderMarkdown(assemble(repo, { now: NOW }));
  for (const h of ['## Flow Time', '## Throughput', '## Quality', '## Estimates', '## Coverage & caveats', '## Open items']) assert.ok(md.includes(h), h);
  assert.match(md, /cycle_time \| all \| n=1 \| — \(n<5\)/); assert.match(md, /cycle_time \| S \| n=1/);
  assert.match(md, /velocity[^\n]*— \(2 whole weeks < 3\)/); assert.match(md, /quality: reviewed=unknown eligible=unknown done=1/);
  assert.match(md, /registration_gaps=3/); assert.match(md, /unregistered=1/);
  assert.ok(!/byPerson/i.test(md)); assert.ok(!/^\|\s*mean/m.test(md)); assert.match(md, /no baseline/); assert.match(md, /acceptance: unauthenticated/);
});

test('review fix: lead_time carries its "plan-tracked, not idea-to-done" label beside every Markdown row and in the JSON envelope policy', () => {
  const repo = tmp(); seed(repo);
  const doc = assemble(repo, { now: NOW });
  assert.equal(doc.envelope.policy.labels.lead_time, 'plan-tracked, not idea-to-done');
  assert.equal(doc.envelope.policy.labels.time_to_merge, 'PR open to merge — not lead time, not cycle time');
  const md = renderMarkdown(doc);
  const leadTimeRows = md.split('\n').filter((l) => /\blead_time\b/.test(l));
  assert.ok(leadTimeRows.length > 0, 'seed fixture has at least one lead_time row');
  for (const row of leadTimeRows) assert.match(row, /\(plan-tracked, not idea-to-done\)/, row);
});

test('renderStatus: one-screen counts and open ages (255 h); loadProfile merges template', () => {
  const repo = tmp(); seed(repo);
  const s = renderStatus(assemble(repo, { now: NOW }));
  assert.match(s, /STATUS sec\/run-1 v1/); assert.match(s, /task: done=1 in_progress=1 planned=1 cancelled=0/); assert.match(s, /TASK-B[^\n]*age=255h/);
  assert.equal(loadProfile(repo).profile.minWholeWeeks, 3);
  // Minor (f): the derived, count-bearing caveats (not just the unconditional ones) are printed too.
  assert.match(s, /caveat: acceptance: unauthenticated/, 'unconditional caveats still present');
  assert.match(s, /caveat: 1 observation\(s\) for unregistered items — excluded/, 'derived caveat now printed by status');
});

// --- Round-3 review obligations (F15, F17, F18, F19, F20) -----------------------------------

test('F15: cancelled_share uses the creation cohort (metrics.cohorts.created), not the whole catalogue, and respects --class; same numerator/denominator in Markdown and JSON', () => {
  const repo = tmp();
  saveRun(repo, { run: R, campaign_id: 'sec', run_id: 'run-1', version: 1, status: 'open', observation_start: '2026-09-01T00:00:00Z', canonical_sha256: 'c'.repeat(64), items: [
    { item_id: `${R}/campaign`, ref: 'sec', level: 'campaign', parent_item_id: null }, { item_id: `${R}/mission-g1`, ref: 'G1', level: 'mission', parent_item_id: `${R}/campaign`, sequence: 1 },
    // OLD: created and cancelled entirely BEFORE the window — must never move the window's cancelled_share.
    { item_id: `${R}/task-old`, ref: 'TASK-OLD', level: 'task', parent_item_id: `${R}/mission-g1`, class: 'S' },
    // IN-WINDOW S class: one created+cancelled in window, one created+done in window.
    { item_id: `${R}/task-s1`, ref: 'TASK-S1', level: 'task', parent_item_id: `${R}/mission-g1`, class: 'S' },
    { item_id: `${R}/task-s2`, ref: 'TASK-S2', level: 'task', parent_item_id: `${R}/mission-g1`, class: 'S' },
    // IN-WINDOW M class: created and cancelled in window — must not leak into an S-class filter.
    { item_id: `${R}/task-m1`, ref: 'TASK-M1', level: 'task', parent_item_id: `${R}/mission-g1`, class: 'M' },
  ] });
  const o = (id, ref, event, at) => appendObservation(repo, makeObservation({ user: 'u', host: 'cli', plan: R, item_id: `${R}/${id}`, ref, level: 'task', event, at, transition_id: `${R}/${id}/${event}/episode-1`, source: 'cli', source_record_id: `${event}-${id}`, meta: { version: 1 } }, { now: 0 }), { slug: 'u', now: 0 });
  o('task-old', 'TASK-OLD', 'created', '2026-09-01T00:00:00Z'); o('task-old', 'TASK-OLD', 'cancelled', '2026-09-01T01:00:00Z');
  o('task-s1', 'TASK-S1', 'created', '2026-09-10T00:00:00Z'); o('task-s1', 'TASK-S1', 'cancelled', '2026-09-10T01:00:00Z');
  o('task-s2', 'TASK-S2', 'created', '2026-09-10T00:00:00Z'); o('task-s2', 'TASK-S2', 'done', '2026-09-10T02:00:00Z');
  o('task-m1', 'TASK-M1', 'created', '2026-09-10T00:00:00Z'); o('task-m1', 'TASK-M1', 'cancelled', '2026-09-10T01:00:00Z');

  const win = { since: '2026-09-05T00:00:00Z', cutoff: '2026-09-15T00:00:00Z', now: NOW };
  const unfiltered = assemble(repo, win).plans[0].metrics;
  // Whole-catalogue-wrong answer would be 3/5 (TASK-OLD + TASK-S1 + TASK-M1 cancelled of 5 total).
  // Creation-cohort-correct answer is 2/3 (TASK-S1 + TASK-M1 of the 3 created inside the window).
  assert.equal(unfiltered.cohorts.created, 3);
  assert.equal(unfiltered.quality.cancelled_share.denominator, unfiltered.cohorts.created);
  assert.equal(unfiltered.quality.cancelled_share.numerator, 2);
  assert.equal(unfiltered.quality.cancelled_share.ratio, 0.6667);

  const filtered = assemble(repo, { ...win, filters: { class: 'S' } }).plans[0].metrics;
  assert.equal(filtered.cohorts.created, 2, 'class filter narrows the creation cohort to S');
  assert.equal(filtered.quality.cancelled_share.denominator, 2);
  assert.equal(filtered.quality.cancelled_share.numerator, 1, 'only TASK-S1 is S-class and cancelled');
  assert.equal(filtered.quality.cancelled_share.ratio, 0.5);

  const md = renderMarkdown(assemble(repo, { ...win, filters: { class: 'S' } }));
  assert.match(md, /cancelled_share: 1\/2 \(50%\)/);
});

test('F17: every stratum renders (flow strata.<class>, estimates strata.<class>/tier:*/class|tier), per-stratum quality denominators, coverage.sources + done_basis', () => {
  const repo = tmp();
  const EST = (low, high) => ({ unit: 'h', low, high, tier: 'budgetary', proposed_by: 'lead', proposed_at: '2026-09-09T00:00:00Z', accepted_by: 'lead', accepted_at: '2026-09-09T00:00:00Z' });
  saveRun(repo, { run: R, campaign_id: 'sec', run_id: 'run-1', version: 1, status: 'open', observation_start: '2026-09-01T00:00:00Z', canonical_sha256: 'c'.repeat(64), items: [
    { item_id: `${R}/campaign`, ref: 'sec', level: 'campaign', parent_item_id: null }, { item_id: `${R}/mission-g1`, ref: 'G1', level: 'mission', parent_item_id: `${R}/campaign`, sequence: 1 },
    { item_id: `${R}/task-a`, ref: 'TASK-A', level: 'task', parent_item_id: `${R}/mission-g1`, class: 'S', estimate: EST(1, 2) },
    { item_id: `${R}/task-b`, ref: 'TASK-B', level: 'task', parent_item_id: `${R}/mission-g1`, class: 'M', estimate: EST(2, 4) },
  ] });
  const o = (id, ref, event, at, meta = {}) => appendObservation(repo, makeObservation({ user: 'u', host: 'cli', plan: R, item_id: `${R}/${id}`, ref, level: 'task', event, at, transition_id: `${R}/${id}/${event}/episode-1`, source: 'cli', source_record_id: `${event}-${id}`, meta: { version: 1, ...meta } }, { now: 0 }), { slug: 'u', now: 0 });
  const est = (id, ref, e) => appendObservation(repo, makeObservation({ user: 'u', host: 'cli', plan: R, item_id: `${R}/${id}`, ref, level: 'task', event: 'estimated', at: '2026-09-09T00:00:00Z', transition_id: `${R}/${id}/estimated/rev-0`, source: 'cli', source_record_id: `est-${id}`, estimate: e, meta: { version: 1 } }, { now: 0 }), { slug: 'u', now: 0 });
  o('task-a', 'TASK-A', 'created', '2026-09-09T00:00:00Z'); o('task-b', 'TASK-B', 'created', '2026-09-09T00:00:00Z');
  est('task-a', 'TASK-A', EST(1, 2)); est('task-b', 'TASK-B', EST(2, 4));
  o('task-a', 'TASK-A', 'dispatched', '2026-09-10T00:00:00Z'); o('task-a', 'TASK-A', 'done', '2026-09-10T02:00:00Z');
  o('task-b', 'TASK-B', 'dispatched', '2026-09-11T00:00:00Z'); o('task-b', 'TASK-B', 'done', '2026-09-11T03:00:00Z');

  const doc = assemble(repo, { now: NOW });
  const m = doc.plans[0].metrics;
  const flowKeys = Object.keys(m.flow.task.strata);
  assert.deepEqual(flowKeys.sort(), ['S', 'M', 'all'].sort(), 'flow strata: all + every class present');
  for (const st of flowKeys) assert.ok('quality' in m.flow.task.strata[st] && typeof m.flow.task.strata[st].quality.done === 'number', `${st} carries a quality denominator`);

  const estKeys = Object.keys(m.estimates.task.strata);
  for (const k of ['all', 'S', 'M', 'tier:budgetary', 'S|budgetary', 'M|budgetary']) assert.ok(estKeys.includes(k), `estimates strata missing ${k}`);

  assert.ok('sources' in m.coverage.task); assert.ok('done_basis' in m.coverage.task);
  assert.equal(m.coverage.task.done_basis.observed, 2);

  const md = renderMarkdown(doc);
  for (const st of flowKeys) assert.match(md, new RegExp(`task quality \\| ${st} \\| quality: reviewed=unknown eligible=unknown done=\\d+`));
  for (const k of ['all', 'S', 'M', 'tier:budgetary', 'S\\|budgetary', 'M\\|budgetary']) assert.match(md, new RegExp(`\\| task \\| ${k} \\|`), `estimates row missing ${k}`);
  assert.match(md, /done_basis observed=2 derived-child=0 proxy=0/);
  assert.match(md, /sources \{/);
});

test('F18: run/profile hashes describe the bytes actually read (single read); compact items carry evidence {created, started, done} = occurrence provenance {path, line, observation_id}', () => {
  const repo = tmp(); seed(repo);
  const doc = assemble(repo, { now: NOW });
  const e = doc.envelope;
  // The bytes on disk right now hash to the same value the envelope reports — proving the hash
  // describes the file as read, not a re-read of a possibly-different later state.
  const onDisk = sha256(readFileSync(runPath(repo, R)));
  assert.equal(e.sources.plans[0].file_sha256, onDisk);

  const a = doc.plans[0].items.find((i) => i.ref === 'TASK-A');
  assert.ok(a.evidence.created, 'created evidence present'); assert.match(a.evidence.created.observation_id, /created-task-a/);
  assert.equal(typeof a.evidence.created.line, 'number');
  assert.ok(a.evidence.started, 'started evidence present (observed dispatch)'); assert.match(a.evidence.started.observation_id, /dispatched-task-a/);
  assert.ok(a.evidence.done, 'done evidence present'); assert.match(a.evidence.done.observation_id, /done-task-a/);
  // The mission has no explicit done occurrence (never terminal in the seed) so its done evidence is
  // honestly null rather than invented.
  const g1 = doc.plans[0].items.find((i) => i.ref === 'G1');
  assert.equal(g1.evidence.done, null);
});

test('F18 (part 2): a plan file changed after an earlier read is never re-opened for hashing — the hash always matches the bytes assemble itself just read, and the module never calls loadRun/listRuns at all', () => {
  const text = readFileSync(new URL('./report.mjs', import.meta.url), 'utf8');
  assert.ok(!/from '\.\/plan\.mjs'/.test(text), 'report.mjs must not import anything from plan.mjs (no loadRun/listRuns) — it reads run files itself, once, for both parsing and hashing');

  const repo = tmp(); seed(repo);
  const first = assemble(repo, { now: NOW }).envelope.sources.plans[0].file_sha256;
  // Mutate the run file on disk (simulating another writer) between two assemble() calls.
  const rec = JSON.parse(readFileSync(runPath(repo, R), 'utf8')); rec.status = 'closed';
  writeFileSync(runPath(repo, R), `${JSON.stringify(rec, null, 2)}\n`);
  const second = assemble(repo, { now: NOW }).envelope.sources.plans[0].file_sha256;
  assert.notEqual(first, second, 'the hash tracks the bytes actually on disk at read time, not a stale cached value');
  assert.equal(second, sha256(readFileSync(runPath(repo, R))));
});

test('F19: hook diagnostics counted by kind; admitted-but-unattributed dispatches counted with a share; unregistered is checked against ALL registered runs even when --plan selects one', () => {
  const repo = tmp(); seed(repo);
  // A second, unselected run — an item registered only here must not be miscounted as unregistered
  // when the report selects only run-1.
  const R2 = 'sec/run-2';
  saveRun(repo, { run: R2, campaign_id: 'sec', run_id: 'run-2', version: 1, status: 'open', observation_start: '2026-09-07T00:00:00Z', canonical_sha256: 'd'.repeat(64), items: [
    { item_id: `${R2}/campaign`, ref: 'sec2', level: 'campaign', parent_item_id: null },
    { item_id: `${R2}/task-q`, ref: 'TASK-Q', level: 'task', parent_item_id: `${R2}/campaign`, class: 'S' },
  ] });
  appendObservation(repo, makeObservation({ user: 'u', host: 'cli', plan: R2, item_id: `${R2}/task-q`, ref: 'TASK-Q', level: 'task', event: 'created', at: '2026-09-08T00:00:00Z', transition_id: `${R2}/task-q/created/0`, source: 'cli', source_record_id: 'q1', meta: { version: 1 } }, { now: 0 }), { slug: 'u', now: 0 });

  // An admitted-but-unattributed dispatch (hook couldn't resolve the item, but recorded the fact).
  appendObservation(repo, makeObservation({ user: 'u', host: 'claude', plan: R, item_id: null, ref: null, level: null, event: 'dispatched', at: '2026-09-11T00:00:00Z', transition_id: `${R}/unattributed/dispatched/episode-1`, source: 'hook', source_record_id: 'unatt-1', meta: { version: 1, unattributed: true } }, { now: 0 }), { slug: 'u', now: 0 });

  mkdirSync(deliveryDir(repo), { recursive: true });
  const diagPath = join(deliveryDir(repo), 'diagnostics-u.jsonl');
  writeFileSync(diagPath, [
    JSON.stringify({ at: '2026-09-09T00:00:00Z', kind: 'unbound-session', session: 's1', agent_id: 'a1', detail: 'no plan bound' }),
    JSON.stringify({ at: '2026-09-09T00:01:00Z', kind: 'incomplete-transcript', session: 's2', agent_id: 'a2', detail: 'truncated' }),
    JSON.stringify({ at: '2026-09-09T00:02:00Z', kind: 'incomplete-transcript', session: 's3', agent_id: 'a3', detail: 'truncated' }),
    'not json at all',
    JSON.stringify({ at: '2026-09-09T00:03:00Z', kind: 'no-such-kind', session: 's4', agent_id: 'a4', detail: 'x' }),
  ].join('\n') + '\n');

  const doc = assemble(repo, { plans: [R], now: NOW });
  const cov = doc.envelope.coverage;
  assert.equal(cov.diagnostics['unbound-session'], 1);
  assert.equal(cov.diagnostics['incomplete-transcript'], 2);
  assert.equal(cov.diagnostics.malformed, 2, 'invalid json line + unknown kind both fold into malformed');
  assert.equal(cov.diagnostics['unknown-role'], 0);

  assert.equal(cov.unattributed_dispatches, 1);
  // attributed dispatches in the ledger: TASK-A + TASK-B (from seed) = 2; unattributed = 1 → 1/3.
  assert.equal(cov.unattributed_share, 0.3333);

  // TASK-Q belongs to run-2, which is registered but NOT selected — its `created` occurrence must
  // not be counted as unregistered, and run-1's own unregistered count (the `ghost/run-9` item from
  // seed()) is unaffected by run-2 existing.
  assert.equal(cov.unregistered, 1, 'still only the ghost/run-9 observation — TASK-Q is registered (in run-2), not unregistered');
});

test('Important fix 1: unattributed_share is scoped to the selected runs and the window — a dispatch on another registered (unselected) run, and one after `end`, must not count', () => {
  const repo = tmp(); seed(repo);
  const R2 = 'sec/run-2';
  saveRun(repo, { run: R2, campaign_id: 'sec', run_id: 'run-2', version: 1, status: 'open', observation_start: '2026-09-07T00:00:00Z', canonical_sha256: 'e'.repeat(64), items: [
    { item_id: `${R2}/campaign`, ref: 'sec2', level: 'campaign', parent_item_id: null },
    { item_id: `${R2}/task-r`, ref: 'TASK-R', level: 'task', parent_item_id: `${R2}/campaign`, class: 'S' },
  ] });
  const dispatchOn = (plan, id, ref, at, meta = {}) => appendObservation(repo, makeObservation({ user: 'u', host: 'claude', plan, item_id: id, ref, level: id ? 'task' : null, event: 'dispatched', at, transition_id: `${plan}/${ref ?? 'x'}/dispatched/${at}`, source: 'hook', source_record_id: `d-${ref ?? 'x'}-${at}`, meta: { version: 1, ...meta } }, { now: 0 }), { slug: 'u', now: 0 });

  // A dispatch on run-2 — NOT selected (--plan selects only run-1) — must not count at all.
  dispatchOn(R2, `${R2}/task-r`, 'TASK-R', '2026-09-11T00:00:00Z');
  // An unattributed dispatch on run-1 but AFTER the window's effective_end (NOW = 2026-09-21) — must
  // not count either.
  dispatchOn(R, null, null, '2026-09-25T00:00:00Z', { unattributed: true });
  // An unattributed dispatch on run-1 INSIDE the window — this one must count.
  dispatchOn(R, null, null, '2026-09-11T00:00:00Z', { unattributed: true });

  const cov = assemble(repo, { plans: [R], now: NOW }).envelope.coverage;
  // In-window attributed dispatches on run-1 (from seed): TASK-A + TASK-B = 2. In-window unattributed
  // on run-1: 1. run-2's dispatch and the post-window unattributed dispatch are invisible to both the
  // numerator and the denominator — a pre-fix implementation counting the whole ledger would instead
  // report unattributed_dispatches=2 and a share of 2/5.
  assert.equal(cov.unattributed_dispatches, 1);
  assert.equal(cov.unattributed_share, 0.3333);
});

test('Important fix 2: evidence.done for a landed non-task item matches on landing_at, not done_at — a child finishing after the explicit landing must not blank the landing evidence', () => {
  const repo = tmp();
  saveRun(repo, { run: R, campaign_id: 'sec', run_id: 'run-1', version: 1, status: 'open', observation_start: '2026-09-01T00:00:00Z', canonical_sha256: 'c'.repeat(64), items: [
    { item_id: `${R}/campaign`, ref: 'sec', level: 'campaign', parent_item_id: null },
    { item_id: `${R}/mission-g1`, ref: 'G1', level: 'mission', parent_item_id: `${R}/campaign`, sequence: 1 },
    { item_id: `${R}/task-a`, ref: 'TASK-A', level: 'task', parent_item_id: `${R}/mission-g1`, class: 'S' },
    { item_id: `${R}/task-b`, ref: 'TASK-B', level: 'task', parent_item_id: `${R}/mission-g1`, class: 'M' },
  ] });
  const o = (id, ref, level, event, at, over = {}) => appendObservation(repo, makeObservation({ user: 'u', host: 'cli', plan: R, item_id: id ? `${R}/${id}` : null, ref, level, event, at, transition_id: `${R}/${id ?? 'mission-g1'}/${event}/${over.t ?? 'episode-1'}`, source: 'cli', source_record_id: `${event}-${id ?? 'g1'}`, meta: { version: 1 } }, { now: 0 }), { slug: 'u', now: 0 });
  o('task-a', 'TASK-A', 'task', 'created', '2026-09-07T09:00:00Z'); o('task-b', 'TASK-B', 'task', 'created', '2026-09-07T09:00:00Z');
  o('task-a', 'TASK-A', 'task', 'dispatched', '2026-09-08T09:00:00Z'); o('task-a', 'TASK-A', 'task', 'done', '2026-09-08T11:00:00Z');
  // Explicit mission landing BEFORE task-b's own completion — timeline.mjs will later bump the
  // mission's rolled-up done_at to task-b's later done_at, but landing_at stays pinned to this
  // occurrence's own `at`.
  o('mission-g1', 'G1', 'mission', 'done', '2026-09-09T00:00:00Z');
  o('task-b', 'TASK-B', 'task', 'dispatched', '2026-09-10T09:00:00Z'); o('task-b', 'TASK-B', 'task', 'done', '2026-09-10T11:00:00Z');

  const doc = assemble(repo, { now: NOW });
  const g1 = doc.plans[0].items.find((i) => i.ref === 'G1');
  assert.equal(g1.landing_at, '2026-09-09T00:00:00.000Z');
  assert.equal(g1.done_at, '2026-09-10T11:00:00.000Z', 'done_at rolled up to the later child completion');
  assert.notEqual(g1.done_at, g1.landing_at, 'precondition: this only proves the fix if the two clocks differ');
  assert.ok(g1.evidence.done, 'landing evidence must not be null just because a child finished later');
  assert.equal(g1.evidence.done.observation_id, 'cli:done-mission-g1:sec%2Frun-1%2Fmission-g1:done');
});

test('F20: invalid --since/--until/--cutoff and unknown --level are USAGE; --plan naming an unknown/malformed run is NO-PLAN; a malformed run file elsewhere is counted and skipped, never INTERNAL', () => {
  const repo = tmp(); seed(repo);
  assert.throws(() => assemble(repo, { now: NOW, since: 'not-a-date' }), (x) => x.code === 'USAGE');
  assert.throws(() => assemble(repo, { now: NOW, until: 'not-a-date' }), (x) => x.code === 'USAGE');
  assert.throws(() => assemble(repo, { now: NOW, cutoff: 'not-a-date' }), (x) => x.code === 'USAGE');
  assert.throws(() => assemble(repo, { now: NOW, filters: { level: 'sprint' } }), (x) => x.code === 'USAGE');
  assert.throws(() => assemble(repo, { now: NOW, plans: ['sec/run-1', 'sec/run-9'] }), (x) => x.code === 'NO-PLAN');

  // A second run file that is simply not valid JSON.
  mkdirSync(plansDir(repo), { recursive: true });
  writeFileSync(runPath(repo, 'sec/run-broken'), '{ not json');
  const doc = assemble(repo, { now: NOW });
  assert.equal(doc.envelope.coverage.malformed_runs, 1);
  assert.equal(doc.plans.length, 1, 'the malformed run is skipped, not thrown');
  assert.match(doc.envelope.caveats.join('\n'), /1 registered run file\(s\) malformed/);
  assert.throws(() => assemble(repo, { now: NOW, plans: ['sec/run-broken'] }), (x) => x.code === 'NO-PLAN', 'naming the malformed run by id is NO-PLAN, never INTERNAL');
});

test('minor (e): a run file with valid JSON but an item missing item_id is treated as malformed, not indexed with an undefined key', () => {
  const repo = tmp(); seed(repo);
  writeFileSync(runPath(repo, 'sec/run-noid'), `${JSON.stringify({ run: 'sec/run-noid', campaign_id: 'sec', run_id: 'run-noid', version: 1, status: 'open', observation_start: '2026-09-07T00:00:00Z', items: [{ ref: 'no-id-here', level: 'task', parent_item_id: null }] })}\n`);
  const doc = assemble(repo, { now: NOW });
  assert.equal(doc.envelope.coverage.malformed_runs, 1);
  assert.equal(doc.plans.length, 1, 'only sec/run-1 is usable');
  assert.throws(() => assemble(repo, { now: NOW, plans: ['sec/run-noid'] }), (x) => x.code === 'NO-PLAN');
});

// --- HTML renderer (brief: .superpowers/sdd/html-report/brief.md) --------------------------

test('renderHtml: self-contained document — no external assets, no script', () => {
  const repo = tmp(); seed(repo);
  const html = renderHtml(assemble(repo, { now: NOW }));
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<style>/);
  assert.match(html, /<title>Delivery monitor/);
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<link/i);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(html, /<img/i);
});

test('renderHtml: human sections only — no assessor tables, envelope or caveat list; one footer points at the export', () => {
  const repo = tmp(); seed(repo);
  const doc = assemble(repo, { now: NOW });
  const html = renderHtml(doc);
  for (const heading of ['Progress', 'Cycle time', 'Quality & review', 'Estimates', 'Missions and tasks', 'Spread']) assert.ok(html.includes(heading), heading);
  for (const gone of ['<h2>Flow time</h2>', '<h2>Coverage</h2>', '<h2>Envelope</h2>', '<strong>Caveats</strong>', '<details>', 'PRED(25)</th>', 'registration_gaps']) assert.ok(!html.includes(gone), `${gone} must not be on the human page`);
  assert.ok(html.includes('nothing is estimated or inferred') && html.includes('<code>report --json</code>'), 'footer names the export');
});

test('caveats: every envelope caveat is in the Markdown export, none on the human HTML page', () => {
  const repo = tmp(); seed(repo);
  const doc = assemble(repo, { now: NOW });
  const md = renderMarkdown(doc), html = renderHtml(doc);
  for (const c of doc.envelope.caveats) { assert.ok(md.includes(`- caveat: ${c}`), c); assert.ok(!html.includes(escHtml(c)), `${c} must not be on the HTML page`); }
});

test('renderHtml: escapes user-controlled strings', () => {
  const repo = tmp(); seed(repo);
  const doc = assemble(repo, { now: NOW });
  const mutated = JSON.parse(JSON.stringify(doc));
  const evil = '<b>TASK-9</b>&"x"';
  // TASK-B is in_progress in the seed fixture — its ref is rendered in the Open items table.
  mutated.plans[0].items.find((i) => i.ref === 'TASK-B').ref = evil;
  const html = renderHtml(mutated);
  assert.ok(!html.includes('<b>TASK-9</b>'), 'raw markup must not appear unescaped');
  assert.ok(html.includes('&lt;b&gt;TASK-9&lt;/b&gt;&amp;&quot;x&quot;'), 'escaped form must appear');
});

test('renderHtml: human sections — campaign header, KPI cards, per-task bar rows in natural units', () => {
  const repo = tmp();
  const EST = (low, high) => ({ unit: 'h', low, high, tier: 'budgetary', proposed_by: 'lead', proposed_at: '2026-09-09T00:00:00Z', accepted_by: 'lead', accepted_at: '2026-09-09T00:00:00Z' });
  saveRun(repo, { run: R, campaign_id: 'sec', run_id: 'run-1', version: 1, status: 'open', observation_start: '2026-09-01T00:00:00Z', canonical_sha256: 'c'.repeat(64), items: [
    { item_id: `${R}/campaign`, ref: 'sec-campaign', level: 'campaign', parent_item_id: null }, { item_id: `${R}/mission-g1`, ref: 'G1', level: 'mission', parent_item_id: `${R}/campaign`, sequence: 1, estimate: EST(2, 4) },
    { item_id: `${R}/task-a`, ref: 'TASK-A', level: 'task', parent_item_id: `${R}/mission-g1`, class: 'S', estimate: EST(1, 3) },
    { item_id: `${R}/mission-g2`, ref: 'G2', level: 'mission', parent_item_id: `${R}/campaign`, sequence: 2 },
    { item_id: `${R}/task-b`, ref: 'TASK-B', level: 'task', parent_item_id: `${R}/mission-g2`, class: 'M' },
    { item_id: `${R}/task-c`, ref: 'TASK-C', level: 'task', parent_item_id: `${R}/mission-g2`, class: 'M' },
  ] });
  const o = (id, ref, level, event, at) => appendObservation(repo, makeObservation({ user: 'u', host: 'cli', plan: R, item_id: `${R}/${id}`, ref, level, event, at, transition_id: `${R}/${id}/${event}/episode-1`, source: 'cli', source_record_id: `${event}-${id}`, meta: { version: 1 } }, { now: 0 }), { slug: 'u', now: 0 });
  const est = (id, ref, level, e) => appendObservation(repo, makeObservation({ user: 'u', host: 'cli', plan: R, item_id: `${R}/${id}`, ref, level, event: 'estimated', at: '2026-09-09T00:00:00Z', transition_id: `${R}/${id}/estimated/rev-0`, source: 'cli', source_record_id: `est-${id}`, estimate: e, meta: { version: 1 } }, { now: 0 }), { slug: 'u', now: 0 });
  o('campaign', 'sec-campaign', 'campaign', 'created', '2026-09-09T00:00:00Z'); o('mission-g1', 'G1', 'mission', 'created', '2026-09-09T00:00:00Z'); o('task-a', 'TASK-A', 'task', 'created', '2026-09-09T00:00:00Z');
  est('mission-g1', 'G1', 'mission', EST(2, 4)); est('task-a', 'TASK-A', 'task', EST(1, 3));
  o('task-a', 'TASK-A', 'task', 'dispatched', '2026-09-10T00:00:00Z'); o('task-a', 'TASK-A', 'task', 'done', '2026-09-10T02:00:00Z'); o('mission-g1', 'G1', 'mission', 'done', '2026-09-10T02:00:00Z');
  const html = renderHtml(assemble(repo, { now: NOW }));
  // Header names the campaign, not the run id; the run id is the muted sub-line.
  assert.match(html, /<h2>sec-campaign <span class="sub">campaign sec\/run-1 · plan v1 · in progress<\/span><\/h2>/);
  assert.ok(html.includes('<span class="stat-label">Not started</span><span class="stat-value">2 <span class="stat-sub">tasks</span></span>'), 'planned tasks on the Progress card');
  assert.ok(!html.includes('<h3>Pace'), 'no Pace card below the whole-weeks floor');
  assert.match(html, /Weekly pace appears after 3 whole weeks \(has [0-2]\)/, 'the missing pace is explained in one line, not an empty card');
  // The trend stat spells out its floor; the run chart itself is deferred to the next iteration.
  assert.ok(!html.includes('<svg'), 'no chart on the page in this iteration');
  assert.ok(html.includes('needs ≥10 finished tasks <span class="stat-sub">(has 1)</span>'), 'trend floor explained');
  assert.ok(html.includes('<span class="hero-value">0 <span class="stat-sub">of 1 · 0%</span></span><span class="hero-label">tasks needed a fix round before merge</span>'), 'fix-round share is the Quality hero');
  // KPI cards: one bold value per stat, natural-unit durations, floors spelled out.
  for (const label of ['Missions done', 'Range', 'Measured', 'In progress', 'Not started', 'Trend', 'Review turnaround', 'Agent time', 'Work vs estimate', 'Typical error', 'Counted']) assert.ok(html.includes(`<span class="stat-label">${label}`), label);
  for (const hero of ['tasks done', 'median cycle time per task', 'tasks needed a fix round before merge', 'tasks finished within their estimated range']) assert.ok(html.includes(`<span class="hero-label">${hero}</span>`), hero);
  assert.ok(html.includes('<span class="hero-value">1 <span class="stat-sub">/ 3</span></span><span class="hero-label">tasks done</span>'), 'tasks done 1 / 3 as the Progress hero');
  assert.ok(html.includes('— <span class="stat-sub">median needs ≥5 (has 1)</span></span><span class="hero-label">median cycle time per task</span>'), 'median floor is explained, not a bare n<5');
  assert.ok(html.includes('2 h–2 h'), 'range in natural units');
  assert.doesNotMatch(html, /\d\.\d\dh\b/, 'no two-decimal-hours anywhere on the page');
  // Per-task bar row: ref + state chip + bar + duration + estimate verdict.
  // Task row in the grouped table: ref + class chip, status chip, bar + natural-unit time, estimate range, verdict chip, cost (none here), fix rounds, span.
  assert.match(html, /<div class="mrow task"><div class="c ref"><span title="sec\/run-1\/task-a">TASK-A<\/span> <span class="chip">S<\/span><\/div><div class="c "><span class="oc oc-done">done<\/span><\/div><div class="c "><div class="cell-bar"><div class="track"><div class="bar" style="width:100%"><\/div><\/div><span class="num">2 h<\/span><\/div><\/div><div class="c ">1 h–3 h<\/div><div class="c "><span class="oc oc-done">within range<\/span><\/div><div class="c num"><span class="sub">—<\/span><\/div><div class="c num"><\/div><div class="c num"><span class="sub">—<\/span><\/div><div class="c span">10 Sep 00:00 → 02:00<\/div><\/div>/);
  // Per-mission row carries the schedule-variance verdict in words.
  assert.match(html, /<details class="mission" open><summary><div class="mrow mission"><div class="c ref"><span title="sec\/run-1\/mission-g1">G1<\/span><\/div><div class="c "><span class="oc oc-done">done<\/span><\/div>.*?<div class="c ">2 h–4 h<\/div><div class="c "><span class="oc oc-done">within the estimate<\/span><\/div><div class="c num"><\/div><div class="c num">1\/1<\/div>/, 'mission header (summary) carries k\/N, estimate and verdict; small plans start expanded');
  assert.ok(html.includes('of estimate (median)') || html.includes('of estimate ('), 'work vs estimate reads as a percentage of the estimate');
  // Research-09 defect: an OPEN mission must render k/N from current scope, never 0/0 (first_completion is null until it lands).
  o('mission-g2', 'G2', 'mission', 'created', '2026-09-09T00:00:00Z'); o('task-b', 'TASK-B', 'task', 'created', '2026-09-09T00:00:00Z'); o('task-c', 'TASK-C', 'task', 'created', '2026-09-09T00:00:00Z');
  o('task-b', 'TASK-B', 'task', 'dispatched', '2026-09-11T00:00:00Z'); o('task-b', 'TASK-B', 'task', 'done', '2026-09-11T01:00:00Z');
  const html2 = renderHtml(assemble(repo, { now: NOW }));
  assert.match(html2, /<details class="mission" open><summary><div class="mrow mission"><div class="c ref"><span title="sec\/run-1\/mission-g2">G2<\/span><\/div><div class="c "><span class="oc oc-in_progress">in progress<\/span><\/div>.*?<div class="c num">1\/2<\/div>/, 'open mission shows done/in-scope from current_scope.child_summary');
  assert.ok(html2.indexOf('title="sec/run-1/mission-g2">G2<') < html2.indexOf('title="sec/run-1/task-c">TASK-C') && html2.includes('<span title="sec/run-1/task-c">TASK-C</span> <span class="chip">M</span></div><div class="c "><span class="oc oc-planned">planned</span></div>'), 'a never-dispatched task sits under its mission (parent link, not first_completion)');
  assert.ok(!html.includes('<details>'), 'no collapsed assessor blocks on the human page');
  assert.ok(html.indexOf('title="sec/run-1/mission-g1">G1<') < html.indexOf('title="sec/run-1/task-a">TASK-A'), 'mission header precedes its tasks');
  // Human open-items rows use natural units, never raw ISO stamps; the assessor copy keeps ISO.
  assert.match(html2, /<h2>Open items<\/h2>.*?<td>G2<\/td><td>mission<\/td><td>in progress<\/td><td>11 Sep 2026 00:00 UTC<\/td><td>10 d<\/td>/s);
});

test('renderHtml: the Pace card appears only once the run spans minWholeWeeks whole ISO weeks', () => {
  const repo = tmp();
  saveRun(repo, { run: R, campaign_id: 'sec', run_id: 'run-1', version: 1, status: 'open', observation_start: '2026-08-03T00:00:00Z', canonical_sha256: 'c'.repeat(64), items: [
    { item_id: `${R}/campaign`, ref: 'sec', level: 'campaign', parent_item_id: null }, { item_id: `${R}/mission-g1`, ref: 'G1', level: 'mission', parent_item_id: `${R}/campaign`, sequence: 1 },
    { item_id: `${R}/task-a`, ref: 'TASK-A', level: 'task', parent_item_id: `${R}/mission-g1`, class: 'S' }, { item_id: `${R}/task-b`, ref: 'TASK-B', level: 'task', parent_item_id: `${R}/mission-g1`, class: 'S' },
  ] });
  const o = (id, ref, event, at) => appendObservation(repo, makeObservation({ user: 'u', host: 'cli', plan: R, item_id: `${R}/${id}`, ref, level: 'task', event, at, transition_id: `${R}/${id}/${event}/episode-1`, source: 'cli', source_record_id: `${event}-${id}`, meta: { version: 1 } }, { now: 0 }), { slug: 'u', now: 0 });
  o('task-a', 'TASK-A', 'created', '2026-08-03T00:00:00Z'); o('task-b', 'TASK-B', 'created', '2026-08-03T00:00:00Z');
  o('task-a', 'TASK-A', 'dispatched', '2026-08-11T00:00:00Z'); o('task-a', 'TASK-A', 'done', '2026-08-12T00:00:00Z');
  o('task-b', 'TASK-B', 'dispatched', '2026-09-01T00:00:00Z'); o('task-b', 'TASK-B', 'done', '2026-09-02T00:00:00Z');
  // observation_start Mon 3 Aug → cutoff Mon 21 Sep: seven whole ISO weeks ≥ minWholeWeeks 3
  const html = renderHtml(assemble(repo, { now: NOW, since: '2026-08-03T00:00:00Z' }));
  assert.ok(html.includes('<h3>Pace <span class="stat-sub">per UTC ISO week</span></h3>'), 'Pace card present');
  assert.match(html, /<span class="stat-label">Whole weeks observed<\/span><span class="stat-value">7<\/span>/);
  assert.match(html, /<span class="hero-value">0 <span class="stat-sub">tasks \/ week, median of 7 whole weeks<\/span><\/span><span class="hero-label">velocity<\/span>/);
  assert.ok(!html.includes('Pace per week appears once'), 'no floor note when the card is shown');
});

test('renderHtml: per-task rows escape a hostile ref (the estimate verdict path)', () => {
  const repo = tmp();
  const EST = (low, high) => ({ unit: 'h', low, high, tier: 'budgetary', proposed_by: 'lead', proposed_at: '2026-09-09T00:00:00Z', accepted_by: 'lead', accepted_at: '2026-09-09T00:00:00Z' });
  saveRun(repo, { run: R, campaign_id: 'sec', run_id: 'run-1', version: 1, status: 'open', observation_start: '2026-09-01T00:00:00Z', canonical_sha256: 'c'.repeat(64), items: [
    { item_id: `${R}/campaign`, ref: 'sec', level: 'campaign', parent_item_id: null }, { item_id: `${R}/mission-g1`, ref: 'G1', level: 'mission', parent_item_id: `${R}/campaign`, sequence: 1 },
    { item_id: `${R}/task-a`, ref: 'TASK-A', level: 'task', parent_item_id: `${R}/mission-g1`, class: 'S', estimate: EST(1, 3) },
  ] });
  const o = (id, ref, event, at) => appendObservation(repo, makeObservation({ user: 'u', host: 'cli', plan: R, item_id: `${R}/${id}`, ref, level: 'task', event, at, transition_id: `${R}/${id}/${event}/episode-1`, source: 'cli', source_record_id: `${event}-${id}`, meta: { version: 1 } }, { now: 0 }), { slug: 'u', now: 0 });
  appendObservation(repo, makeObservation({ user: 'u', host: 'cli', plan: R, item_id: `${R}/task-a`, ref: 'TASK-A', level: 'task', event: 'estimated', at: '2026-09-09T00:00:00Z', transition_id: `${R}/task-a/estimated/rev-0`, source: 'cli', source_record_id: 'est-a', estimate: EST(1, 3), meta: { version: 1 } }, { now: 0 }), { slug: 'u', now: 0 });
  o('task-a', 'TASK-A', 'created', '2026-09-09T00:00:00Z'); o('task-a', 'TASK-A', 'dispatched', '2026-09-10T00:00:00Z'); o('task-a', 'TASK-A', 'done', '2026-09-10T02:00:00Z');
  const doc = assemble(repo, { now: NOW });
  const evil = '<b>TASK-9</b>&"x"';
  const mutated = JSON.parse(JSON.stringify(doc));
  mutated.plans[0].items.find((i) => i.ref === 'TASK-A').ref = evil; mutated.plans[0].metrics.estimate_rows[0].ref = evil;
  const html = renderHtml(mutated);
  assert.ok(!html.includes('<b>TASK-9</b>'), 'raw markup must not appear');
  assert.ok(html.includes(`<span title="sec/run-1/task-a">${escHtml(evil)}</span> <span class="chip">S</span>`), 'escaped ref in the task row');
  assert.ok(html.includes('within range'), 'verdict still rendered for the row');
});

test('renderHtml + metrics: run chart, trend halves, agent time / review wait from hook spans', () => {
  const repo = tmp();
  const items = [{ item_id: `${R}/campaign`, ref: 'sec', level: 'campaign', parent_item_id: null }, { item_id: `${R}/mission-g1`, ref: 'G1', level: 'mission', parent_item_id: `${R}/campaign`, sequence: 1 }];
  for (let k = 1; k <= 12; k++) items.push({ item_id: `${R}/task-${k}`, ref: `TASK-${k}`, level: 'task', parent_item_id: `${R}/mission-g1`, class: 'S' });
  saveRun(repo, { run: R, campaign_id: 'sec', run_id: 'run-1', version: 1, status: 'open', observation_start: '2026-09-01T00:00:00Z', canonical_sha256: 'c'.repeat(64), items });
  const at = (day, h, mi = 0) => `2026-09-${String(day).padStart(2, '0')}T${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}:00.000Z`;
  const cli = (k, event, when) => appendObservation(repo, makeObservation({ user: 'u', host: 'cli', plan: R, item_id: `${R}/task-${k}`, ref: `TASK-${k}`, level: 'task', event, at: when, transition_id: `${R}/task-${k}/${event}/episode-1`, source: 'cli', source_record_id: `${event}-${k}`, meta: { version: 1 } }, { now: 0 }), { slug: 'u', now: 0 });
  const hook = (k, event, when, stage = 'build') => appendObservation(repo, makeObservation({ user: 'u', host: 'claude', plan: R, item_id: `${R}/task-${k}`, ref: `TASK-${k}`, level: 'task', event, at: when, transition_id: `${R}/task-${k}/${event}/agent-${k}`, source: 'hook', source_record_id: `claude:s:agent-${k}`, agentId: `agent-${k}`, meta: { version: 1, stage } }, { now: 0 }), { slug: 'u', now: 0 });
  // 12 tasks, one per day: the first six take 4 h dispatch→merge (3 h agent + 1 h review), the last six take 2 h (1.5 h + 0.5 h) — clearly faster.
  for (let k = 1; k <= 12; k++) {
    const fast = k > 6; cli(k, 'created', at(1, 0));
    hook(k, 'dispatched', at(k + 1, 8)); hook(k, 'dispatch_ended', at(k + 1, fast ? 9 : 11, fast ? 30 : 0)); cli(k, 'done', at(k + 1, fast ? 10 : 12));
  }
  const doc = assemble(repo, { now: NOW });
  const t = doc.plans[0].metrics.flow.task.trend;
  assert.equal(t.n, 12); assert.equal(t.earlier.median, 4 * 3600); assert.equal(t.latest.median, 2 * 3600); assert.equal(t.ratio, 0.5); assert.equal(t.direction, 'faster');
  const all = doc.plans[0].metrics.flow.task.strata.all;
  assert.equal(all.agent_span.n, 12); assert.equal(all.review_wait.n, 12); assert.equal(all.review_wait.median, 1800, 'review wait median is the faster half\'s 30 min or the slower half\'s 60 min — nearest-rank picks 30 min at n=12');
  assert.equal(doc.plans[0].items.find((i) => i.ref === 'TASK-1').review_wait_s, 3600);
  const md = renderMarkdown(doc);
  assert.ok(md.includes('| task trend (latest half ÷ earlier half, observed cycle_time) | all | n=12 | 0.5 (faster) | earlier 4h | latest 2h | |'), 'trend line in the assessor Markdown');
  assert.ok(md.includes('| task agent_span | all | n=12 |') && md.includes('| task review_wait | all | n=12 |'), 'split rows in the Markdown flow table');
  const html = renderHtml(doc);
  assert.ok(html.includes('<span class="stat-label">Trend <span class="stat-sub">latest ½ vs earlier ½</span></span><span class="stat-value">-50% <span class="stat-sub">faster — latest 6 vs earlier 6</span>'), 'trend stat on the Cycle time card');
  assert.ok(!html.includes('Are we getting faster'), 'run chart deferred to the next iteration');
  assert.ok(html.includes('<span class="stat-label">Review turnaround <span class="stat-sub">agent done → merged</span></span><span class="stat-value">30 min</span>'), 'review turnaround on the Quality card');
  assert.match(html, /<span title="sec\/run-1\/task-1">TASK-1<\/span> <span class="chip">S<\/span><\/div><div class="c "><span class="oc oc-done">done<\/span><\/div>/, 'task rows present in the grouped table');
  // 12 tasks in one finished mission → above the collapse threshold? no: threshold is >12, so it still starts expanded.
  assert.ok(html.includes('<details class="mission" open>'), 'at exactly 12 tasks the mission is still expanded');
});

test('renderHtml: above 12 tasks, finished missions start collapsed and open ones expanded (native details, no script)', () => {
  const repo = tmp();
  const items = [{ item_id: `${R}/campaign`, ref: 'sec', level: 'campaign', parent_item_id: null }, { item_id: `${R}/mission-g1`, ref: 'G1', level: 'mission', parent_item_id: `${R}/campaign`, sequence: 1 }, { item_id: `${R}/mission-g2`, ref: 'G2', level: 'mission', parent_item_id: `${R}/campaign`, sequence: 2 }];
  for (let k = 1; k <= 14; k++) items.push({ item_id: `${R}/task-${k}`, ref: `TASK-${k}`, level: 'task', parent_item_id: k <= 12 ? `${R}/mission-g1` : `${R}/mission-g2`, class: 'S' });
  saveRun(repo, { run: R, campaign_id: 'sec', run_id: 'run-1', version: 1, status: 'open', observation_start: '2026-09-01T00:00:00Z', canonical_sha256: 'c'.repeat(64), items });
  const o = (id, ref, level, event, at) => appendObservation(repo, makeObservation({ user: 'u', host: 'cli', plan: R, item_id: `${R}/${id}`, ref, level, event, at, transition_id: `${R}/${id}/${event}/episode-1`, source: 'cli', source_record_id: `${event}-${id}`, meta: { version: 1 } }, { now: 0 }), { slug: 'u', now: 0 });
  for (let k = 1; k <= 14; k++) { o(`task-${k}`, `TASK-${k}`, 'task', 'created', '2026-09-01T00:00:00Z'); if (k <= 12) { o(`task-${k}`, `TASK-${k}`, 'task', 'dispatched', `2026-09-0${1 + (k % 5)}T08:00:00Z`); o(`task-${k}`, `TASK-${k}`, 'task', 'done', `2026-09-0${1 + (k % 5)}T10:00:00Z`); } }
  o('mission-g1', 'G1', 'mission', 'done', '2026-09-06T10:00:00Z'); o('task-13', 'TASK-13', 'task', 'dispatched', '2026-09-07T08:00:00Z');
  const html = renderHtml(assemble(repo, { now: NOW }));
  assert.ok(html.includes('<details class="mission"><summary><div class="mrow mission"><div class="c ref"><span title="sec/run-1/mission-g1">G1</span>'), 'finished G1 starts collapsed');
  assert.ok(html.includes('<details class="mission" open><summary><div class="mrow mission"><div class="c ref"><span title="sec/run-1/mission-g2">G2</span>'), 'open G2 starts expanded');
  assert.ok(!html.includes('<script'), 'still no script');
});

test('dispatch_agents: per-agent context profile from dispatch_ended meta.agent — resumed/compacted counts and the >500k turn share; one entry per agent', () => {
  const repo = tmp(); seed(repo);
  const ended = (id, ref, agentId, at, agent) => appendObservation(repo, makeObservation({ user: 'u', host: 'claude', plan: R, item_id: `${R}/${id}`, ref, level: 'task', event: 'dispatch_ended', at, transition_id: `${R}/${id}/dispatch_ended/${agentId}`, source: 'hook', source_record_id: `claude:s:${agentId}:${id}`, agentId, meta: { version: 1, stage: 'build', agent } }, { now: 0 }), { slug: 'u', now: 0 });
  const long = { turns: 1500, turns_over_500k: 900, max_context: 960_000, compactions: 2, follow_ups: 12 };
  ended('task-a', 'TASK-A', 'agent-1', '2026-09-09T10:00:00Z', long);
  ended('task-z', 'TASK-Z', 'agent-1', '2026-09-09T10:00:00Z', long); // same agent attributed to two items → counted once
  ended('task-b', 'TASK-B', 'agent-2', '2026-09-10T10:00:00Z', { turns: 500, turns_over_500k: 0, max_context: 140_000, compactions: 0, follow_ups: 0 });
  const doc = assemble(repo, { plans: [R], now: NOW });
  assert.deepEqual(doc.envelope.coverage.dispatch_agents, { agents: 2, resumed: 1, compacted: 1, max_follow_ups: 12, turns: 2000, turns_over_500k: 900, over_500k_share: 0.45 });
  assert.match(renderMarkdown(doc), /- agents: n=2 resumed=1 compacted=1 max_follow_ups=12 turns=2000 over_500k=45%/);
  assert.match(renderMarkdown(doc), /task-crossing=0/);
  const empty = tmp(); seed(empty);
  assert.deepEqual(assemble(empty, { plans: [R], now: NOW }).envelope.coverage.dispatch_agents, { agents: 0, resumed: 0, compacted: 0, max_follow_ups: null, turns: 0, turns_over_500k: 0, over_500k_share: null });
});

const seedDora = (repo) => {
  seed(repo);
  const o = (id, ref, level, event, at, tok, meta = {}, source = 'cli') => appendObservation(repo, makeObservation({ user: 'u', host: source === 'hook' ? 'claude' : 'cli', plan: R, item_id: `${R}/${id}`, ref, level, event, at, transition_id: `${R}/${id}/${event}/${tok}`, source, source_record_id: tok, meta: { version: 1, ...meta } }, { now: 0 }), { slug: 'u', now: 0 });
  o('task-a', 'TASK-A', 'task', 'dispatch_ended', '2026-09-09T10:00:00Z', 'agent-1', {}, 'hook');
  o('task-a', 'TASK-A', 'task', 'blocked', '2026-09-09T09:30:00Z', 'b1'); o('task-a', 'TASK-A', 'task', 'unblocked', '2026-09-09T10:00:00Z', 'u1');
  o('task-b', 'TASK-B', 'task', 'blocked', '2026-09-12T08:00:00Z', 'b2'); o('task-z', 'TASK-Z', 'task', 'unblocked', '2026-09-12T08:00:00Z', 'u9');
  o('task-a', 'TASK-A', 'task', 'defect_found', '2026-09-10T09:00:00Z', 'GH-1', { defect: 'GH-1', found_stage: 'user', severity: 'major', found_by: null });
  o('task-a', 'TASK-A', 'task', 'defect_fixed', '2026-09-11T09:00:00Z', 'GH-1', { defect: 'GH-1' });
  o('task-b', 'TASK-B', 'task', 'defect_found', '2026-09-11T09:00:00Z', 'GH-3', { defect: 'GH-3', found_stage: 'review', severity: null, found_by: null });
  o('mission-g1', 'G1', 'mission', 'defect_found', '2026-09-12T09:00:00Z', 'GH-2', { defect: 'GH-2', found_stage: 'demo', severity: null, found_by: null });
};

test('blocked time, flow efficiency and DORA: JSON fields, Markdown rows and section, open item blocked, coverage and caveats', () => {
  const repo = tmp(); seedDora(repo);
  const doc = assemble(repo, { now: NOW });
  const p = doc.plans[0], a = p.items.find((i) => i.ref === 'TASK-A'), b = p.items.find((i) => i.ref === 'TASK-B');
  assert.equal(a.blocked_s, 1800); assert.equal(a.flow_efficiency, 0.5); assert.equal(a.defects[0].fixed_at, '2026-09-11T09:00:00.000Z'); assert.equal(b.blocked_since, '2026-09-12T08:00:00.000Z');
  assert.equal(doc.envelope.coverage.stray_unblocked, 1); assert.equal(doc.envelope.coverage.deferred_events, 0, 'block events are derived now');
  assert.equal(doc.envelope.policy.labels.deployment_frequency, 'merge to the integration branch, not a production deploy');
  assert.equal(doc.envelope.policy.labels.lead_time_for_changes, 'merge to the integration branch, not a production deploy');
  assert.deepEqual(p.metrics.dora.change_failure_rate, { numerator: 1, denominator: 1, ratio: 1, by_severity: { critical: 0, major: 1, minor: 0, unrated: 0 } });
  const md = renderMarkdown(doc);
  assert.ok(md.includes('| task time_blocked | all | n=1 | — (n<5) | — (n<7) | — (n<10) | 0.5h–0.5h (0.5h) |'), 'time_blocked in hours');
  assert.ok(md.includes('| task flow_efficiency | all | n=1 | — (n<5) | — (n<7) | — (n<10) | 50%–50% (50%) |'), 'flow_efficiency as a percentage');
  const order = ['## Quality', '## DORA', '## Estimates'].map((h) => md.indexOf(h)); assert.ok(order[0] < order[1] && order[1] < order[2], 'DORA sits after Quality');
  assert.ok(md.includes('- change_failure_rate: 1/1 (100%) — critical=0 major=1 minor=0 unrated=0 (defects are found later, so recent tasks are undercounted)'));
  assert.ok(md.includes('- time_to_restore (escaped defects found in the window, found → fixed): n=1, median — (n<5), min–max 24h–24h (24h); open 0'));
  assert.ok(md.includes('| found stage | escaped (after landing) | before landing |') && md.includes('| user | 1 | 0 |') && md.includes('| review | 0 | 1 |'));
  assert.ok(!md.includes('| build | 0 | 0 |'), 'stages with no defect are not printed');
  assert.ok(md.includes('- untraced (recorded on a mission, campaign or case, not in change_failure_rate): 1'));
  assert.match(md, /- deployment frequency: task velocity — \(2 whole weeks < 3\); weekly throughput under Throughput \(merge to the integration branch, not a production deploy\)/);
  assert.match(md, /- lead time for changes: task cycle_time median — \(n<5\), commit_to_done median — \(not measured\) \(merge to the integration branch, not a production deploy\)/);
  assert.ok(md.includes('| TASK-B | task | in_progress (blocked since 2026-09-12T08:00:00.000Z) |'), 'open item flagged as blocked');
  assert.ok(md.includes('- task: blocked records on 1 of 1 done task(s)'));
  assert.ok(md.includes('- caveat: 1 unblocked event(s) with no open block — ignored'));
  const html = renderHtml(doc);
  assert.ok(html.includes('<h2>DORA (task-level proxies)</h2>'), 'DORA panel'); assert.ok(html.includes('1 of 1 <span class="stat-sub">tasks landed in the window (100%)</span>'));
  assert.ok(html.includes('in progress <span class="sub">(blocked since 12 Sep 2026 08:00 UTC)</span>'));
  assert.ok(html.includes('<br>Time blocked: median') && html.includes('<br>Flow efficiency <span class="sub">(agent time ÷ cycle time, a lower bound)</span>: median — (needs ≥5, have 1) · min 50%'), 'spread lines when measured');
  assert.match(renderStatus(doc), /open TASK-B \(task\) started=[^\n]* blocked_since=2026-09-12T08:00:00.000Z/);
});

test('no defect and no block recorded: DORA says so in one line (no 0%), no blocked/flow rows, no stray caveat', () => {
  const repo = tmp(); seed(repo);
  const doc = assemble(repo, { now: NOW });
  const md = renderMarkdown(doc), html = renderHtml(doc);
  assert.equal(doc.plans[0].metrics.dora.recorded, false);
  assert.ok(md.includes('## DORA') && md.includes('- no defects recorded — change failure rate and time to restore need `event <ref> defect_found`'));
  assert.ok(!md.includes('change_failure_rate:') && !md.includes('time_to_restore') && !/\b0%/.test(md.split('## DORA')[1].split('##')[0]), 'no measured-looking zero');
  assert.ok(!md.includes('time_blocked |') && !md.includes('flow_efficiency |'));
  assert.ok(md.includes('- task: no blocked records — time_blocked not measured (not zero)'));
  assert.ok(!md.includes('unblocked event(s)') && !md.includes('blocked since'));
  assert.ok(html.includes('<h2>DORA (task-level proxies)</h2>') && html.includes('No defects recorded') && !html.includes('Time blocked:'));
});

test('--from-json of an archive made before DORA existed still renders (no dora block, no crash)', () => {
  const repo = tmp(); seed(repo);
  const doc = JSON.parse(JSON.stringify(assemble(repo, { now: NOW })));
  delete doc.plans[0].metrics.dora; delete doc.envelope.policy.labels.deployment_frequency; delete doc.envelope.policy.labels.lead_time_for_changes;
  for (const i of doc.plans[0].items) { delete i.blocked_since; delete i.defects; }
  const md = renderMarkdown(doc); assert.ok(!md.includes('## DORA')); assert.ok(!renderHtml(doc).includes('<h2>DORA'));
});

test('review fixes: non-task block caveat, blocked-but-unmeasured reason, planned-and-blocked open item, HTML excluded/none-found lines', () => {
  const repo = tmp();
  const t = (k) => ({ item_id: `${R}/task-${k}`, ref: `TASK-${k.toUpperCase()}`, level: 'task', parent_item_id: `${R}/mission-g1` });
  saveRun(repo, { run: R, campaign_id: 'sec', run_id: 'run-1', version: 1, status: 'open', observation_start: '2026-09-07T00:00:00Z', canonical_sha256: 'c'.repeat(64), items: [
    { item_id: `${R}/campaign`, ref: 'sec', level: 'campaign', parent_item_id: null }, { item_id: `${R}/mission-g1`, ref: 'G1', level: 'mission', parent_item_id: `${R}/campaign`, sequence: 1 }, t('a'), t('y'), t('z'), t('p')] });
  const o = (id, event, at, tok, meta = {}) => appendObservation(repo, makeObservation({ user: 'u', host: 'cli', plan: R, item_id: `${R}/${id}`, ref: id === 'mission-g1' ? 'G1' : `TASK-${id.slice(5).toUpperCase()}`, level: id === 'mission-g1' ? 'mission' : 'task', event, at, transition_id: `${R}/${id}/${event}/${tok}`, source: 'cli', source_record_id: tok, meta: { version: 1, ...meta } }, { now: 0 }), { slug: 'u', now: 0 });
  o('task-a', 'dispatched', '2026-09-08T09:00:00Z', 'd'); o('task-a', 'done', '2026-09-08T11:00:00Z', 'episode-1');
  o('task-y', 'cancelled', '2026-09-08T09:00:00Z', 'episode-1'); o('task-y', 'done', '2026-09-08T10:00:00Z', 'episode-1');
  o('task-y', 'defect_found', '2026-09-09T10:00:00Z', 'Y-1', { defect: 'Y-1', found_stage: 'qa' });
  o('task-z', 'blocked', '2026-09-08T08:00:00Z', 'b'); o('task-z', 'unblocked', '2026-09-08T09:00:00Z', 'u'); o('task-z', 'done', '2026-09-08T12:00:00Z', 'episode-1');
  o('task-p', 'blocked', '2026-09-10T08:00:00Z', 'b');
  o('mission-g1', 'blocked', '2026-09-08T08:00:00Z', 'b'); o('mission-g1', 'unblocked', '2026-09-08T09:00:00Z', 'u');
  const doc = assemble(repo, { now: NOW });
  assert.equal(doc.envelope.coverage.non_task_blocks, 2);
  const md = renderMarkdown(doc), html = renderHtml(doc);
  assert.ok(md.includes('- caveat: 2 block record(s) on non-task items — not in time_blocked'));
  assert.ok(md.includes('- task: blocked records on 1 of 2 done task(s); 1 without an observed start — time_blocked not measured'));
  assert.ok(md.includes('| TASK-P | task | planned (blocked since 2026-09-10T08:00:00.000Z) |'), 'a task blocked before any dispatch is an open item');
  assert.match(renderStatus(doc), /open TASK-P \(task\) started=— age=— blocked_since=2026-09-10T08:00:00.000Z/);
  assert.ok(md.includes('- defects_by_stage: — (none found in the window)') && md.includes('- excluded: 1 defect(s) on tasks with a quarantined or proxy completion — escape not judged'));
  assert.ok(html.includes('planned <span class="sub">(blocked since 10 Sep 2026 08:00 UTC)</span>'));
  assert.ok(html.includes('No defect found in the window.'), 'HTML says none found, like Markdown');
  assert.ok(html.includes('1 defect(s) on tasks with a quarantined or proxy completion — escape not judged.'), 'HTML shows excluded defects');
});

// Honest names: the DORA-style figures are task-level proxies, and every cost is the cost of subagent dispatches only.
test('DORA block is labelled as task-level proxies in Markdown, HTML and the JSON labels; JSON keys keep their names', () => {
  const repo = tmp(); seedDora(repo);
  const doc = assemble(repo, { now: NOW }), md = renderMarkdown(doc), html = renderHtml(doc);
  assert.ok(md.includes('## DORA (task-level proxies)\n\nTask-level proxies, not the four DORA measures: a task "deploys" when it merges to the integration branch; change failure rate is done tasks with a defect found after the task was done, over done tasks; time to restore is defect repair time, from found to fixed.\n\n- deployment frequency:'), md.split('## DORA')[1].slice(0, 400));
  assert.ok(!/^## DORA$/m.test(md), 'no bare DORA heading');
  assert.ok(html.includes('<h2>DORA (task-level proxies)</h2><p class="panel-sub">Task-level proxies, not the four DORA measures. A task "deploys" when it merges'), 'HTML heading and caption');
  assert.ok(html.includes('Time to restore = defect repair time, from found to fixed.'));
  assert.ok(!html.includes('<h2>DORA</h2>'));
  const labels = doc.envelope.policy.labels;
  assert.equal(labels.change_failure_rate, 'task-level proxy: done tasks with a defect found after the task was done, over done tasks');
  assert.equal(labels.time_to_restore, 'task-level proxy: defect repair time, from found to fixed');
  assert.deepEqual(Object.keys(doc.plans[0].metrics.dora), ['recorded', 'change_failure_rate', 'time_to_restore', 'defects_by_stage', 'untraced', 'excluded_defects'], 'no key renamed or removed');
  // An archive written before these labels existed re-renders with the same heading and caption.
  const old = JSON.parse(JSON.stringify(doc)); delete old.envelope.policy.labels.change_failure_rate; delete old.envelope.policy.labels.time_to_restore; delete old.envelope.policy.labels.spend;
  assert.ok(renderMarkdown(old).includes('## DORA (task-level proxies)')); assert.ok(renderHtml(old).includes('<h2>DORA (task-level proxies)</h2>'));
});
test('report costs say they cover subagent dispatches only: Markdown Cost section, HTML Cost panel and a JSON label', () => {
  const repo = tmp(); seed(repo);
  const doc = assemble(repo, { now: NOW });
  assert.equal(doc.envelope.policy.labels.spend, 'sub-agent dispatches, the orchestrating session and imported Codex runs; a task is charged for its sub-agents only');
  assert.ok(renderMarkdown(doc).includes('## Cost\n\n- basis: '));
  // Plan and task costs count sub-agent dispatches only: the same scope in Markdown and HTML.
  assert.match(renderMarkdown(doc), /## Cost\n\n- basis: [^\n]*\n- scope: sub-agent dispatches only; the orchestrating session and Codex runs are not counted\n/);
  assert.ok(renderHtml(doc).includes('Sub-agent dispatches only; the orchestrating session and Codex runs are not counted.'));
});
test('status prints the budget guard note with its four limits; report --json carries it as budget.guard', () => {
  const repo = tmp(); seed(repo);
  const doc = assemble(repo, { now: NOW, costs: false });
  const NOTE = 'best effort, not a ceiling: it fails open when it cannot read its evidence; it charges a task for its subagent dispatches only, never the orchestrating session; subagents working on the same task at the same time do not see each other\'s live spend; a refused tool call is not verified to end all spending';
  assert.equal(doc.budget.guard, NOTE);
  assert.ok(renderStatus(doc).split('\n').includes(`BUDGET guard: ${NOTE}`));
});
