import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { effortRollup } from './effort.mjs';
import { recordLaunch } from './codex-import.mjs';
import { snapshotFromTranscript } from './dispatches.mjs';
import { makeObservation } from './events.mjs';
import { deliveryDir, sha256 } from './paths.mjs';
import { saveRun } from './plan.mjs';
import { makeRoster } from './roster.mjs';

const NOW = Date.parse('2026-11-20T12:00:00Z');
const SINCE = '2026-11-10T00:00:00.000Z', UNTIL = '2026-11-20T00:00:00.000Z';
const R = 'sec/run-1';
const PRICES = { models: { m: { input: 1, output: 2, cache_write: 3, cache_read: 0.1 } } };
const id = (ref) => `${R}/${ref.toLowerCase()}`;
/** 2026-11-12 at hh:mm:ss UTC. */
const at = (hms) => `2026-11-12T${hms}.000Z`;
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

/** A repo with one registered open plan (mission G1; tasks T1–T3). */
function fixture(t) {
  const repo = mkdtempSync(join(tmpdir(), 'dm-effort-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  for (const role of ['js-dev', 'tech-lead']) { mkdirSync(join(repo, '.claude/agents', role), { recursive: true }); writeFileSync(join(repo, '.claude/agents', role, 'AGENT.md'), 'role'); }
  mkdirSync(deliveryDir(repo), { recursive: true });
  writeFileSync(join(deliveryDir(repo), 'prices.json'), JSON.stringify(PRICES));
  const run = { run: R, campaign_id: 'sec', run_id: 'run-1', status: 'open', version: 1, observation_start: '2026-11-01T00:00:00Z',
    source_epoch: { from: '2026-11-01T00:00:00Z', until: null, integration_ref: 'main' }, roster: makeRoster(repo, ['feature-development']),
    items: [{ item_id: `${R}/campaign`, ref: 'sec', level: 'campaign' },
      { item_id: id('G1'), ref: 'G1', level: 'mission', parent_item_id: `${R}/campaign`, branch: 'feat/g1' },
      ...['T1', 'T2', 'T3'].map((ref) => ({ item_id: id(ref), ref, level: 'task', parent_item_id: id('G1'), branch: `feat/${ref.toLowerCase()}` }))] };
  saveRun(repo, run);
  const f = { repo, run, obs: [], snaps: [] };
  f.rollup = (opts = {}) => {
    if (f.obs.length) writeFileSync(join(deliveryDir(repo), 'events-t.jsonl'), f.obs.map((o) => JSON.stringify(o)).join('\n') + '\n');
    if (f.snaps.length) writeFileSync(join(deliveryDir(repo), 'dispatches-t.jsonl'), f.snaps.map((s) => JSON.stringify(s)).join('\n') + '\n');
    return effortRollup(repo, { since: SINCE, until: UNTIL, ...opts });
  };
  return f;
}
const mk = (o) => makeObservation({ user: null, host: 'claude', basis: 'observed', level: 'task', ...o }, { now: NOW });
/** A main-session segment with its human pairs and agent stretches (`main-session.mjs` writes them on the snapshot). */
function mainStep(f, { session, bound = true, human = [], agent = [], msg = 'x' }) {
  const agent_id = `main.${bound ? sha256(R).slice(0, 8) : 'unbound'}`;
  const times = [...human, ...agent].flat().sort();
  const snap = snapshotFromTranscript({ firstTs: times[0], lastRecordAt: times.at(-1), records: 2, complete: true, last_uuid: 'u', messages: { [`${session}-${msg}`]: { model: 'm', input: 1000 } } },
    { session, agent_id, agent_type: 'orchestrator', now: NOW });
  f.snaps.push({ ...snap, human, agent });
  return `claude:${session}:${agent_id}`;
}
/** A sub-agent from `from` to `to`, hooked and allocated to each of `refs` (one dispatch_ended per owner; none = store only). */
function subagent(f, { agent, refs = [], from, to }) {
  const key = `claude:s:${agent}`;
  for (const ref of refs) {
    const base = { plan: R, item_id: id(ref), ref, source: 'hook', source_record_id: key, agentId: agent, role: 'js-dev' }, meta = { stage: 'build', version: 1 };
    f.obs.push(mk({ ...base, event: 'dispatched', at: from, transition_id: `${id(ref)}/dispatched/${agent}`, meta }));
    f.obs.push(mk({ ...base, event: 'dispatch_ended', at: to, transition_id: `${id(ref)}/dispatch_ended/${agent}`, meta: { ...meta, agent: { turns: 3, usage: { m: { input: 2000 } }, cost_usd: 0.002, split: refs.length } } }));
  }
  f.snaps.push(snapshotFromTranscript({ firstTs: from, lastRecordAt: to, records: 2, complete: true, last_uuid: 'u', messages: { [`${agent}-1`]: { model: 'm', input: 2000 } }, firstUserText: '' },
    { session: 's', agent_id: agent, agent_type: 'js-dev', description: '', now: NOW }));
  return key;
}
function codexStep(f, { thread, tool = 'none', from, to }) {
  const { prompts, ...s } = snapshotFromTranscript({ firstTs: from, lastRecordAt: to, records: 2, complete: true, torn: false, last_uuid: null, messages: { [`${thread}-r1`]: { model: 'm', input: 1000 } }, anon: { records: 0, usage: {} } },
    { session: thread, agent_id: tool, agent_type: 'codex', capture: 'codex-import', host: 'codex', now: NOW });
  f.snaps.push(s);
  return `codex:${thread}:${tool}`;
}

test('2-session fixture: human 300 s, agent clock 1500 s → 16.7% at cap 300', (t) => {
  const f = fixture(t);
  // Session A: one human message at 10:10 after a 10-minute pause; agent busy 10:10–10:30.
  mainStep(f, { session: 'a', human: [[at('10:00:00'), at('10:10:00')]], agent: [[at('10:10:00'), at('10:30:00')]] });
  // Session B, in parallel: a message at 10:09 after a 2-minute pause (inside A's capped human time); agent 10:20–10:35.
  mainStep(f, { session: 'b', human: [[at('10:07:00'), at('10:09:00')]], agent: [[at('10:20:00'), at('10:35:00')]] });
  const e = f.rollup();
  assert.equal(e.human_s, 300);
  assert.equal(e.agent_clock_s, 1500);
  assert.equal(e.agent_hours_s, 2100, 'agent hours add parallel sessions up');
  near(e.shares[300], 300 / 1800);
  assert.equal((100 * e.shares[300]).toFixed(1), '16.7');
  // Cap 120: A [10:08, 10:10] ∪ B [10:07, 10:09] = 180 s. Cap 900: A [10:00, 10:10] holds B = 600 s.
  assert.deepEqual(e.human_s_by_cap, { 120: 180, 300: 300, 900: 600 });
  near(e.shares[120], 180 / 1680); near(e.shares[900], 600 / 2100);
  assert.match(e.method, /merged on the clock/);
  assert.match(e.method, /clipped to \[since, until\)/);
  assert.deepEqual(e.period, { since: SINCE, until: UNTIL });
});

test('two parallel sessions: overlapping intervals merged', (t) => {
  const f = fixture(t);
  // The same human minute seen by two sessions counts once; overlapping agent stretches count once on the clock.
  mainStep(f, { session: 'a', human: [[at('09:00:00'), at('09:01:00')]], agent: [[at('09:01:00'), at('09:11:00')]] });
  mainStep(f, { session: 'b', human: [[at('09:00:00'), at('09:01:00')]], agent: [[at('09:05:00'), at('09:15:00')]] });
  const e = f.rollup();
  assert.equal(e.human_s, 60);
  assert.equal(e.agent_clock_s, 840);
  assert.equal(e.agent_hours_s, 1200);
  near(e.shares[300], 60 / 900);
  // A sub-agent running inside the sessions' agent time adds hours but no clock time.
  subagent(f, { agent: 'x1', from: at('09:02:00'), to: at('09:04:00') });
  const e2 = f.rollup();
  assert.equal(e2.agent_clock_s, 840); assert.equal(e2.agent_hours_s, 1320);
});

test('a sub-agent\'s time goes where task-costs puts its cost; a main segment\'s time goes to its plan; unbound → period only', (t) => {
  const f = fixture(t);
  mainStep(f, { session: 'm1', bound: true, human: [[at('10:00:00'), at('10:02:00')]], agent: [[at('10:02:00'), at('10:12:00')]] });
  mainStep(f, { session: 'm2', bound: false, human: [[at('11:00:00'), at('11:03:00')]], agent: [[at('11:03:00'), at('11:23:00')]] });
  subagent(f, { agent: 'a1', refs: ['T1'], from: at('10:03:00'), to: at('10:13:00') });
  subagent(f, { agent: 'a2', refs: ['T1', 'T2'], from: at('12:00:00'), to: at('12:10:00') });
  recordLaunch(f.repo, { run: f.run, item: f.run.items.find((i) => i.ref === 'T3'), session: 'm1', toolUseId: 'toolu_1', cwd: f.repo, now: Date.parse(at('13:00:00')) });
  codexStep(f, { thread: 'c1', tool: 'toolu_1', from: at('13:00:00'), to: at('13:05:00') });
  codexStep(f, { thread: 'c2', tool: 'none', from: at('14:00:00'), to: at('14:05:00') });
  const e = f.rollup();
  // Period: human 120 + 180; agent clock 10:02–10:13 (660) + 11:03–11:23 (1200) + 12:00–12:10 (600) + two Codex 300s.
  assert.equal(e.human_s, 300);
  assert.equal(e.agent_clock_s, 660 + 1200 + 600 + 300 + 300);
  assert.equal(e.agent_hours_s, 600 + 1200 + 600 + 600 + 300 + 300);
  assert.deepEqual(Object.keys(e.by_plan), [R]);
  const p = e.by_plan[R];
  assert.equal(p.human_s, 120, 'only the bound segment\'s human time');
  assert.equal(p.agent_clock_s, 660 + 600 + 300, 'bound segment, both sub-agents, the launched Codex run; not unbound or codex:*:none');
  assert.equal(p.agent_hours_s, 600 + 600 + 600 + 300);
  near(p.share, 120 / (120 + 1560));
  const items = Object.fromEntries(p.items.map((i) => [i.ref, i]));
  assert.deepEqual(Object.keys(items).sort(), ['T1', 'T2', 'T3']);
  // a2 is split between T1 and T2 the way its cost is: half of its hours each; its span is on each item's clock.
  assert.equal(items.T1.agent_hours_s, 600 + 300); assert.equal(items.T1.agent_clock_s, 1200);
  assert.equal(items.T2.agent_hours_s, 300); assert.equal(items.T2.agent_clock_s, 600);
  assert.equal(items.T3.agent_hours_s, 300); assert.equal(items.T3.agent_clock_s, 300);
  assert.equal(items.T1.item_id, id('T1'));
  assert.equal(e.outside_plans.human_s, 180);
  assert.equal(e.outside_plans.agent_clock_s, 1200 + 300);
});

test('a duplicated interval (a re-read after a cursor reset) does not change the result', (t) => {
  const f = fixture(t);
  const human = [[at('10:00:00'), at('10:02:00')]], agent = [[at('10:02:00'), at('10:12:00')], [at('10:20:00'), at('10:25:00')]];
  mainStep(f, { session: 'a', human, agent });
  const once = f.rollup();
  // The same intervals stored again by a second, different snapshot of the same key, plus a re-read stretch that overlaps.
  mainStep(f, { session: 'a', human, agent: [...agent, [at('10:10:00'), at('10:12:00')]], msg: 'y' });
  const twice = f.rollup();
  for (const k of ['human_s', 'agent_clock_s', 'agent_hours_s']) assert.equal(twice[k], once[k], k);
  assert.deepEqual(twice.shares, once.shares);
  assert.deepEqual(twice.by_plan, once.by_plan);
  assert.equal(once.agent_hours_s, 900);
});

test('intervals are clipped to [since, until), not selected by their start', (t) => {
  const f = fixture(t);
  // A session spanning the period start: human pair 23:50–00:10 (cap 300 → 00:05–00:10 inside), agent 23:30–00:30 (30 min inside).
  mainStep(f, { session: 'a', human: [['2026-11-09T23:50:00.000Z', '2026-11-10T00:10:00.000Z']], agent: [['2026-11-09T23:30:00.000Z', '2026-11-10T00:30:00.000Z']] });
  // A sub-agent ending after the period end: only the part before `until` counts.
  subagent(f, { agent: 'z', from: '2026-11-19T23:50:00.000Z', to: '2026-11-20T00:20:00.000Z' });
  const e = f.rollup();
  assert.equal(e.human_s, 300);
  assert.equal(e.agent_clock_s, 1800 + 600);
  const all = f.rollup({ since: null, until: null });
  assert.equal(all.agent_clock_s, 3600 + 1800);
});

test('no recorded time gives "no data" shares, and a step without start or end is skipped and counted', (t) => {
  const f = fixture(t);
  const e = f.rollup();
  assert.deepEqual(e.shares, { 120: 'no data', 300: 'no data', 900: 'no data' });
  assert.equal(e.human_s, 0); assert.equal(e.agent_clock_s, 0);
  assert.deepEqual(e.by_plan, {});
  assert.equal(e.steps_without_span, 0);
  subagent(f, { agent: 'open', from: null, to: null });
  assert.equal(f.rollup().steps_without_span, 1);
  assert.throws(() => effortRollup(f.repo, { since: 'nope' }), /since must be an ISO date/);
});

test('agent time with no human event: the share is "no data" with its reason, never 0% human; one human event makes it a figure', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'x', refs: ['T1'], from: at('10:00:00'), to: at('10:30:00') });
  mainStep(f, { session: 'a', human: [], agent: [[at('11:00:00'), at('11:10:00')]] });
  // A human pair before the period is no event in it.
  mainStep(f, { session: 'old', human: [['2026-11-01T10:00:00.000Z', '2026-11-01T10:01:00.000Z']], agent: [], msg: 'o' });
  const e = f.rollup();
  assert.equal(e.agent_clock_s, 2400); assert.equal(e.human_events, 0); assert.equal(e.human_s, 0);
  assert.deepEqual(e.shares, { 120: 'no data', 300: 'no data', 900: 'no data' });
  assert.equal(e.share_reason, 'no human events recorded in the period');
  assert.equal(e.by_plan[R].share, 'no data'); assert.equal(e.by_plan[R].share_reason, 'no human events recorded in the period');
  mainStep(f, { session: 'b', human: [[at('11:20:00'), at('11:21:00')]], agent: [], msg: 'y' });
  const e2 = f.rollup();
  assert.equal(e2.human_events, 1); assert.equal(e2.by_plan[R].human_events, 1); assert.equal(e2.share_reason, null);
  near(e2.shares[300], 60 / (60 + 2400));
  // The first message of a session pairs with itself: an event with no time.
  mainStep(f, { session: 'c', human: [[at('12:00:00'), at('12:00:00')]], agent: [], msg: 'z' });
  assert.equal(f.rollup().human_events, 2);
});

test('nothing recorded: the reason says there is no time at all', (t) => {
  const e = fixture(t).rollup();
  assert.equal(e.human_events, 0); assert.equal(e.share_reason, 'no human or agent time recorded in the period');
});

test('a segment with more intervals than a call can take as arguments is summed without a RangeError', (t) => {
  const f = fixture(t), n = 150_000, base = Date.parse(at('10:00:00')), iso = (ms) => new Date(ms).toISOString();
  // Each 2 s: a human message 0.5 s after the previous record, then 1 s of agent work.
  const human = Array.from({ length: n }, (_, i) => [iso(base + i * 2000 - 500), iso(base + i * 2000)]);
  const agent = Array.from({ length: n }, (_, i) => [iso(base + i * 2000), iso(base + i * 2000 + 1000)]);
  mainStep(f, { session: 'big', human, agent });
  const e = f.rollup();
  assert.equal(e.agent_clock_s, n); assert.equal(e.human_events, n); assert.equal(e.human_s, n / 2);
});

test('when prices cannot be read: by_plan is null with the reason, and the period figures are the same', (t) => {
  const f = fixture(t);
  mainStep(f, { session: 'a', human: [[at('10:00:00'), at('10:02:00')]], agent: [[at('10:02:00'), at('10:12:00')]] });
  subagent(f, { agent: 'a1', refs: ['T1'], from: at('10:03:00'), to: at('10:13:00') });
  const good = f.rollup();
  assert.ok(good.by_plan[R]);
  writeFileSync(join(deliveryDir(f.repo), 'prices.json'), '{ not json');
  const bad = f.rollup();
  assert.equal(bad.by_plan, null); assert.equal(bad.outside_plans, null);
  assert.match(bad.by_plan_unavailable, /price/i);
  for (const k of ['shares', 'share_reason', 'human_events', 'human_s', 'human_s_by_cap', 'agent_clock_s', 'agent_hours_s', 'steps_without_span']) assert.deepEqual(bad[k], good[k], k);
});

test('a sub-agent whose cost splits across tasks in two plans: each plan\'s clock holds its span once; hours split by task', (t) => {
  const f = fixture(t), R2 = 'ops/run-2';
  saveRun(f.repo, { ...f.run, run: R2, campaign_id: 'ops', items: [{ item_id: `${R2}/campaign`, ref: 'ops', level: 'campaign' }, { item_id: `${R2}/t9`, ref: 'T9', level: 'task', parent_item_id: `${R2}/campaign` }] });
  const from = at('10:00:00'), to = at('10:30:00'), key = 'claude:s:split', meta = { stage: 'build', version: 1 };
  const owners = [[R, id('T1'), 'T1'], [R, id('T2'), 'T2'], [R2, `${R2}/t9`, 'T9']];
  for (const [plan, item_id, ref] of owners) {
    const base = { plan, item_id, ref, source: 'hook', source_record_id: key, agentId: 'split', role: 'js-dev' };
    f.obs.push(mk({ ...base, event: 'dispatched', at: from, transition_id: `${item_id}/dispatched/split`, meta }));
    f.obs.push(mk({ ...base, event: 'dispatch_ended', at: to, transition_id: `${item_id}/dispatch_ended/split`, meta: { ...meta, agent: { turns: 3, usage: { m: { input: 2000 } }, cost_usd: 0.002, split: 3 } } }));
  }
  f.snaps.push(snapshotFromTranscript({ firstTs: from, lastRecordAt: to, records: 2, complete: true, last_uuid: 'u', messages: { 'split-1': { model: 'm', input: 2000 } }, firstUserText: '' },
    { session: 's', agent_id: 'split', agent_type: 'js-dev', description: '', now: NOW }));
  const e = f.rollup();
  assert.deepEqual(Object.keys(e.by_plan).sort(), [R2, R].sort());
  assert.equal(e.agent_clock_s, 1800);
  assert.equal(e.by_plan[R].agent_clock_s, 1800, 'two tasks in one plan: the span once on the plan clock');
  assert.equal(e.by_plan[R2].agent_clock_s, 1800);
  near(e.by_plan[R].agent_hours_s, 1200); near(e.by_plan[R2].agent_hours_s, 600);
  near(e.by_plan[R].agent_hours_s + e.by_plan[R2].agent_hours_s, e.agent_hours_s);
});
