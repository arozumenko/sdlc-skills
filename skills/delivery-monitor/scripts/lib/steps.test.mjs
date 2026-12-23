import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { housekeepingTypes, periodSteps } from './steps.mjs';
import { recordLaunch } from './codex-import.mjs';
import { snapshotFromTranscript } from './dispatches.mjs';
import { makeObservation } from './events.mjs';
import { deliveryDir, sha256 } from './paths.mjs';
import { saveRun } from './plan.mjs';
import { makeRoster } from './roster.mjs';

const NOW = Date.parse('2026-11-20T12:00:00Z');
const SINCE = '2026-11-10T00:00:00.000Z', UNTIL = '2026-11-20T00:00:00.000Z';
const T = '2026-11-12T10:00:00.000Z';
const R = 'sec/run-1';
const PRICES = { models: { m: { input: 1, output: 2, cache_write: 3, cache_read: 0.1 }, free: { input: 0, output: 0, cache_write: 0, cache_read: 0 } } };
const tok = (usd) => Math.round(usd * 1e6); // model m: $1 per million input tokens
const est = { unit: 'usd', low: 1, high: 4, tier: 'budgetary', proposed_by: 'test', proposed_at: '2026-11-01T00:00:00Z' };
const id = (ref) => `${R}/${ref.toLowerCase()}`;
const later = (at, ms) => new Date(Date.parse(at) + ms).toISOString();

/** A repo with one registered open plan (mission G1 on feat/g1; tasks T1–T3 on feat/t<n>), roster js-dev and tech-lead, and
 * an empty Claude config folder so transcript coverage reads nothing from the real home. */
function fixture(t, { budgeted = [] } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'dm-steps-')), config = mkdtempSync(join(tmpdir(), 'dm-steps-cfg-'));
  t.after(() => { rmSync(repo, { recursive: true, force: true }); rmSync(config, { recursive: true, force: true }); });
  for (const role of ['js-dev', 'tech-lead']) { mkdirSync(join(repo, '.claude/agents', role), { recursive: true }); writeFileSync(join(repo, '.claude/agents', role, 'AGENT.md'), 'role'); }
  mkdirSync(deliveryDir(repo), { recursive: true });
  writeFileSync(join(deliveryDir(repo), 'prices.json'), JSON.stringify(PRICES));
  const run = { run: R, campaign_id: 'sec', run_id: 'run-1', status: 'open', version: 1, observation_start: '2026-11-01T00:00:00Z',
    source_epoch: { from: '2026-11-01T00:00:00Z', until: null, integration_ref: 'main' }, roster: makeRoster(repo, ['feature-development']),
    items: [{ item_id: `${R}/campaign`, ref: 'sec', level: 'campaign' },
      { item_id: id('G1'), ref: 'G1', level: 'mission', parent_item_id: `${R}/campaign`, branch: 'feat/g1' },
      ...['T1', 'T2', 'T3'].map((ref) => ({ item_id: id(ref), ref, level: 'task', parent_item_id: id('G1'), branch: `feat/${ref.toLowerCase()}`, ...(budgeted.includes(ref) ? { estimate: est } : {}) }))] };
  saveRun(repo, run);
  const f = { repo, run, obs: [], snaps: [], env: { CLAUDE_CONFIG_DIR: config, HOME: config } };
  f.flush = () => {
    if (f.obs.length) writeFileSync(join(deliveryDir(repo), 'events-t.jsonl'), f.obs.map((o) => JSON.stringify(o)).join('\n') + '\n');
    if (f.snaps.length) writeFileSync(join(deliveryDir(repo), 'dispatches-t.jsonl'), f.snaps.map((s) => JSON.stringify(s)).join('\n') + '\n');
  };
  f.steps = () => { f.flush(); return periodSteps(repo, { since: SINCE, until: UNTIL }); };
  return f;
}
const mk = (o) => makeObservation({ user: null, host: 'claude', basis: 'observed', level: 'task', ...o }, { now: NOW });
/** A sub-agent step. With `ledger` it is a hooked dispatch allocated to `ref` (null = the plan, no item); without, store only. */
function subagent(f, { agent, ref = null, usd = 2, model = 'm', at = T, role = 'js-dev', ledger = true, branch = null, session = 's' }) {
  const key = `claude:${session}:${agent}`;
  if (ledger) {
    const one = ref ? { item_id: id(ref), ref } : { item_id: null, ref: null, level: null };
    const meta = { stage: 'build', version: 1, ...(ref ? {} : { unattributed: true }) };
    const base = { ...one, plan: R, source: 'hook', source_record_id: key, agentId: agent, role };
    const tid = (ev) => `${one.item_id ?? 'unattributed'}/${ev}/${agent}`;
    f.obs.push(mk({ ...base, event: 'dispatched', at, transition_id: tid('dispatched'), meta }));
    f.obs.push(mk({ ...base, event: 'dispatch_ended', at: later(at, 600_000), transition_id: tid('dispatch_ended'), meta: { ...meta, agent: { turns: 3, usage: { [model]: { input: tok(usd) } }, cost_usd: usd, split: 1 } } }));
  }
  f.snaps.push(snapshotFromTranscript({ firstTs: at, lastRecordAt: later(at, 600_000), records: 2, complete: true, last_uuid: 'u', messages: { [`${agent}-1`]: { model, input: tok(usd) } }, firstUserText: '', branch },
    { session, agent_id: agent, agent_type: role, description: '', now: NOW }));
  return key;
}
/** A main-session segment: bound to the plan (`main.<first 8 hex of sha256(run)>`) or `main.unbound`. */
function mainStep(f, { session = 'm1', bound = true, usd = 1, at = T } = {}) {
  const agent_id = `main.${bound ? sha256(R).slice(0, 8) : 'unbound'}`;
  f.snaps.push(snapshotFromTranscript({ firstTs: at, lastRecordAt: later(at, 60_000), records: 2, complete: true, last_uuid: 'u', messages: { [`${session}-${agent_id}`]: { model: 'm', input: tok(usd) } } },
    { session, agent_id, agent_type: 'orchestrator', now: NOW }));
  return `claude:${session}:${agent_id}`;
}
function codexStep(f, { thread, tool = 'none', usd = 1, at = T, branch = null }) {
  const { prompts, ...s } = snapshotFromTranscript({ firstTs: at, lastRecordAt: later(at, 60_000), records: 2, complete: true, torn: false, last_uuid: null, messages: { [`${thread}-r1`]: { model: 'm', input: tok(usd) } }, anon: { records: 0, usage: {} }, branch },
    { session: thread, agent_id: tool, agent_type: 'codex', capture: 'codex-import', host: 'codex', now: NOW });
  f.snaps.push(s);
  return `codex:${thread}:${tool}`;
}
const byKey = (doc) => Object.fromEntries(doc.steps.map((s) => [s.key, s]));
test('steps of the period in time order, each with role, models, tokens, cost, plan and task', (t) => {
  const f = fixture(t); subagent(f, { agent: 'b', ref: 'T1', at: later(T, 3_600_000) }); subagent(f, { agent: 'a', ref: 'T1', role: 'general-purpose' }); mainStep(f, { at: later(T, 1_800_000) });
  subagent(f, { agent: 'old', ref: 'T1', at: '2026-11-05T10:00:00.000Z' }); const doc = f.steps();
  assert.deepEqual(doc.steps.map((s) => [s.kind, s.key]), [['sub-agent', 'claude:s:a'], ['main', `claude:m1:main.${sha256(R).slice(0, 8)}`], ['sub-agent', 'claude:s:b']]);
  const b = byKey(doc)['claude:s:b']; assert.deepEqual([b.role, b.models, b.cost_usd, b.tokens, b.plan, b.item, b.limit.kind, b.crossed, b.traced], ['js-dev', ['m'], 2, tok(2), R, 'T1', 'default-dispatch', false, true]);
});
test('a step whose model has no price is not traced', (t) => {
  const f = fixture(t); subagent(f, { agent: 'p', ledger: false }); subagent(f, { agent: 'u', ledger: false, model: 'zzz-unpriced' }); const k = byKey(f.steps());
  assert.deepEqual([k['claude:s:p'].traced, k['claude:s:u'].traced, k['claude:s:u'].unpriced_models], [true, false, ['zzz-unpriced']]);
});
test('limits: a plan range and the defaults are counted apart; a step that costs more than its limit crossed it', (t) => {
  const f = fixture(t, { budgeted: ['T1'] }); subagent(f, { agent: 'ranged', ref: 'T1', usd: 2 }); subagent(f, { agent: 'big', ledger: false, usd: 12 }); mainStep(f, { usd: 5 }); const { limits } = f.steps();
  assert.deepEqual(limits.crossed, [{ step: 'claude:s:big', limit: 'default-dispatch', limit_usd: 10, cost_usd: 12 }]);
  assert.deepEqual([limits.plan_range, limits.default_dispatch, limits.default_session], [{ steps: 1, tokens: tok(2), cost_usd: 2 }, { usd: 10, steps: 1, tokens: tok(12), cost_usd: 12 }, { usd: 250, steps: 1, tokens: tok(5), cost_usd: 5 }]);
});
test('the profile sets the default limits; a bad one, or an unreadable profile, is a usage error', (t) => {
  const f = fixture(t), profile = (x) => writeFileSync(join(deliveryDir(f.repo), 'profile.json'), x); profile(JSON.stringify({ budgetDefaultUsd: 1, budgetSessionUsd: 3 }));
  subagent(f, { agent: 'a', ledger: false, usd: 2 }); mainStep(f, { usd: 5 });
  assert.deepEqual(f.steps().limits.crossed.map((c) => [c.step, c.limit_usd]).sort(), [['claude:m1:main.' + sha256(R).slice(0, 8), 3], ['claude:s:a', 1]]);
  for (const bad of ['{"budgetDefaultUsd": -1}', '{']) { profile(bad); assert.throws(() => f.steps(), { code: 'USAGE' }); }
});
test('a Codex run belongs to the task its launch named, also after a rename', (t) => {
  const f = fixture(t); recordLaunch(f.repo, { run: f.run, item: f.run.items.find((i) => i.ref === 'T1'), session: 's', toolUseId: 'toolu_1', cwd: f.repo, now: Date.parse(T) });
  codexStep(f, { thread: 'th1', tool: 'toolu_1', at: later(T, 30_000) }); const s = f.steps().steps[0]; assert.deepEqual([s.kind, s.plan, s.item, s.limit.kind], ['codex', R, 'T1', 'default-dispatch']);
  saveRun(f.repo, { ...f.run, budget_item_map: { [id('T1')]: id('T9') }, items: f.run.items.map((i) => (i.ref === 'T1' ? { ...i, item_id: id('T9'), ref: 'T9' } : i)) }); assert.equal(f.steps().steps[0].item, 'T9');
});
test('a step with no recorded start is left out of the period and counted', (t) => {
  const f = fixture(t); subagent(f, { agent: 'a1', ref: 'T1' });
  f.snaps.push(snapshotFromTranscript({ firstTs: null, lastRecordAt: null, records: 0, complete: false, last_uuid: null, messages: {}, firstUserText: '' }, { session: 's', agent_id: 'nostart', agent_type: 'js-dev', description: '', now: NOW }));
  const doc = f.steps(); assert.deepEqual([doc.steps.length, doc.no_start], [1, 1]);
});
test('housekeeping types: the defaults and the project\'s own, words only', () => {
  assert.deepEqual(housekeepingTypes({ housekeepingTypes: ['Board', 'docs'] }), ['chore', 'docs', 'ci', 'board']); for (const bad of ['board', ['a b'], [1]]) assert.throws(() => housekeepingTypes({ housekeepingTypes: bad }), { code: 'USAGE' });
});
