import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assess } from './assess.mjs';
import { renderAssessMarkdown } from './report.mjs';
import { appendObservation } from './events.mjs';
import { derivePrObservations } from './pr-backfill.mjs';
import { PR_LIMIT } from './pr-backfill.mjs';
import { recordLaunch } from './codex-import.mjs';
import { snapshotFromTranscript } from './dispatches.mjs';
import { makeObservation } from './events.mjs';
import { deliveryDir, sha256 } from './paths.mjs';
import { listRuns, saveRun } from './plan.mjs';
import { makeRoster } from './roster.mjs';

const NOW = Date.parse('2026-11-20T12:00:00Z');
const SINCE = '2026-11-10T00:00:00.000Z', UNTIL = '2026-11-20T00:00:00.000Z';
const T = '2026-11-12T10:00:00.000Z', DONE = '2026-11-13T10:00:00.000Z', MERGED = '2026-11-13T09:00:00Z';
const R = 'sec/run-1';
const PRICES = { models: { m: { input: 1, output: 2, cache_write: 3, cache_read: 0.1 }, free: { input: 0, output: 0, cache_write: 0, cache_read: 0 } } };
const tok = (usd) => Math.round(usd * 1e6); // model m: $1 per million input tokens
const est = { unit: 'usd', low: 1, high: 4, tier: 'budgetary', proposed_by: 'test', proposed_at: '2026-11-01T00:00:00Z' };
const id = (ref) => `${R}/${ref.toLowerCase()}`;
const later = (at, ms) => new Date(Date.parse(at) + ms).toISOString();

/** A repo with one registered open plan (mission G1 on feat/g1; tasks T1–T3 on feat/t<n>), roster js-dev and tech-lead, and
 * an empty Claude config folder so transcript coverage reads nothing from the real home. */
function fixture(t, { budgeted = [] } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'dm-assess-')), config = mkdtempSync(join(tmpdir(), 'dm-assess-cfg-'));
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
  f.assess = (opts = {}) => { f.flush(); return assess(repo, { since: SINCE, until: UNTIL, env: f.env, prs: [], ...opts }); };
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
const done = (f, ref, { sha = null, at = DONE } = {}) => f.obs.push(mk({ plan: R, item_id: id(ref), ref, level: ref.startsWith('G') ? 'mission' : 'task', event: 'done', at, source: 'cli', host: 'cli',
  source_record_id: `done-${ref}`, transition_id: `${id(ref)}/done/episode-1`, meta: { version: 1, ...(sha ? { git_sha: sha } : {}) } }));
const pr = (number, head, { base = 'main', title = `PR ${number}`, at = MERGED, sha = String(number).padStart(40, 'a') } = {}) =>
  ({ number, title, headRefName: head, baseRefName: base, createdAt: at, mergedAt: at, mergeCommit: { oid: sha }, url: `https://example.invalid/pr/${number}` });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test('R1: P=3, L=2, A=1 → 1/3; R9 → 1/2 with one miss', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'a1', ref: 'T1' });
  done(f, 'T1'); done(f, 'T2');
  const doc = f.assess({ prs: [pr(1, 'feat/t1'), pr(2, 'feat/t2'), pr(3, 'chore/board')] });
  const { R1, R9 } = doc.rows;
  assert.equal(R1.numerator, 1); assert.equal(R1.denominator, 3); near(R1.value, 1 / 3);
  assert.match(R1.method, /deliverable = PR merged into the default branch \(EPAM does not define deliverable\)/);
  assert.deepEqual(R1.misses.map((m) => m.pr).sort(), [2, 3]);
  assert.equal(R9.numerator, 1); assert.equal(R9.denominator, 2); near(R9.value, 0.5);
  assert.deepEqual(R9.misses.map((m) => m.pr), [2]);
  assert.equal(R9.misses[0].ref, 'T2');
  assert.ok(R9.misses[0].backfill.length > 0 && R9.misses[0].backfill.every((c) => c.includes('delivery.mjs backfill')), 'each miss names a backfill command');
  assert.deepEqual(R9.outside.map((m) => m.pr), [3], 'outside-factory PRs (P∖L) are listed beside R9');
  assert.deepEqual(doc.period, { since: SINCE, until: UNTIL });
});

test('R1: a PR into a mission branch is not in P', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'a1', ref: 'T1' }); subagent(f, { agent: 'a3', ref: 'T3' });
  done(f, 'T1'); done(f, 'T3');
  const doc = f.assess({ prs: [pr(1, 'feat/t1'), pr(4, 'feat/t3', { base: 'feat/g1' })] });
  assert.equal(doc.rows.R1.denominator, 1); assert.equal(doc.rows.R1.numerator, 1);
  assert.equal(doc.rows.R9.denominator, 1);
});

test('R1: a PR linked by a done event git_sha counts in L, and a PR merged outside the period is not in P', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'a1', ref: 'T1' });
  done(f, 'T1', { sha: 'c0ffee'.padEnd(40, '0') });
  const doc = f.assess({ prs: [pr(7, 'some/other-branch', { sha: 'c0ffee'.padEnd(40, '0') }), pr(8, 'feat/t2', { at: '2026-11-25T00:00:00Z' })] });
  assert.equal(doc.rows.R1.denominator, 1);
  assert.equal(doc.rows.R9.numerator, 1); assert.equal(doc.rows.R9.denominator, 1);
});

test('R9: a PR whose plan had a bound main segment but no step on its own item is a miss', (t) => {
  const f = fixture(t);
  mainStep(f, { bound: true });
  done(f, 'T2');
  const doc = f.assess({ prs: [pr(2, 'feat/t2')] });
  assert.equal(doc.rows.R9.numerator, 0); assert.equal(doc.rows.R9.denominator, 1);
  assert.deepEqual(doc.rows.R9.misses.map((m) => m.pr), [2]);
  assert.equal(doc.rows.R1.numerator, 0);
  assert.deepEqual(doc.rows.R2.by_kind.main, { factory: 1, all: 1 }, 'the bound main segment still counts for R2');
});

test('R2: 4 sub-agent steps in a plan, 1 bound main, 1 main.unbound, 1 codex:…:none → 5/7, per-kind counts printed', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'a1', ref: 'T1' }); subagent(f, { agent: 'a2', ref: 'T1', role: 'tech-lead' });
  subagent(f, { agent: 'a3', ref: 'T2' }); subagent(f, { agent: 'a4', ref: null });
  mainStep(f, { session: 'm1', bound: true }); mainStep(f, { session: 'm2', bound: false });
  codexStep(f, { thread: 'th1' });
  subagent(f, { agent: 'old', ref: 'T1', at: '2026-11-05T10:00:00.000Z' }); // started before the period: not a step of it
  const { R2 } = f.assess().rows;
  assert.equal(R2.numerator, 5); assert.equal(R2.denominator, 7); near(R2.value, 5 / 7);
  assert.deepEqual(R2.by_kind, { 'sub-agent': { factory: 4, all: 4 }, main: { factory: 1, all: 2 }, codex: { factory: 0, all: 1 } });
  assert.match(R2.method, /sub-agent-only share 4\/4/);
  assert.deepEqual(R2.misses.map((m) => m.key).sort(), ['claude:m2:main.unbound', 'codex:th1:none']);
});

test('R2: a sub-agent whose role is not on the roster is outside; steps are listed in time order', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'b', ref: 'T1', at: later(T, 3_600_000) });
  subagent(f, { agent: 'a', ref: 'T1', role: 'general-purpose' });
  mainStep(f, { at: later(T, 1_800_000) });
  const doc = f.assess();
  assert.deepEqual(doc.rows.R2.by_kind['sub-agent'], { factory: 1, all: 2 });
  assert.deepEqual(doc.steps.map((s) => [s.kind, s.key]), [['sub-agent', 'claude:s:a'], ['main', `claude:m1:main.${sha256(R).slice(0, 8)}`], ['sub-agent', 'claude:s:b']]);
  const b = doc.steps.find((s) => s.key === 'claude:s:b');
  assert.equal(b.role, 'js-dev'); assert.deepEqual(b.models, ['m']); assert.equal(b.cost_usd, 2); assert.equal(b.tokens, tok(2));
  assert.equal(b.plan, R); assert.equal(b.item, 'T1'); assert.equal(b.limit.kind, 'default-dispatch'); assert.equal(b.crossed, false);
});

test('R7: a step with an unpriced model counts as missing cost', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'p', ledger: false });
  subagent(f, { agent: 'u', ledger: false, model: 'zzz-unpriced' });
  const { rows, steps } = f.assess();
  assert.equal(rows.R7.numerator, 1); assert.equal(rows.R7.denominator, 2); near(rows.R7.value, 0.5);
  assert.deepEqual(rows.R7.misses.map((m) => m.key), ['claude:s:u']);
  assert.deepEqual(steps.find((s) => s.key === 'claude:s:u').unpriced_models, ['zzz-unpriced']);
  assert.equal(rows.R7.missing_from_store, 0, 'transcript coverage is printed beside R7');
});

test('R8: a dispatch over budgetDefaultUsd is listed as a crossing; plan-range and default shares printed separately', (t) => {
  const f = fixture(t, { budgeted: ['T1'] });
  subagent(f, { agent: 'ranged', ref: 'T1', usd: 2 });
  subagent(f, { agent: 'big', ledger: false, usd: 12 });
  mainStep(f, { usd: 5 });
  const { R8 } = f.assess().rows;
  assert.equal(R8.denominator, 3);
  assert.deepEqual(R8.numerator, { plan_range: 1, default: 2 });
  near(R8.value.plan_range, 1 / 3); near(R8.value.default, 2 / 3);
  assert.deepEqual(R8.crossings.map((c) => [c.key, c.limit_usd, c.cost_usd]), [['claude:s:big', 10, 12]]);
  assert.equal(R8.limits.plan_range.tokens, tok(2));
  assert.equal(R8.limits.default_dispatch.usd, 10); assert.equal(R8.limits.default_dispatch.tokens, tok(12));
  assert.equal(R8.limits.default_session.usd, 250); assert.equal(R8.limits.default_session.tokens, tok(5));
  assert.match(R8.method, /budget in USD = tokens × list price per model and token kind/);
});

test('R8: the profile sets the default limits', (t) => {
  const f = fixture(t);
  writeFileSync(join(deliveryDir(f.repo), 'profile.json'), JSON.stringify({ budgetDefaultUsd: 1, budgetSessionUsd: 3 }));
  subagent(f, { agent: 'a', ledger: false, usd: 2 }); mainStep(f, { usd: 5 });
  const { R8 } = f.assess().rows;
  assert.deepEqual(R8.crossings.map((c) => [c.key, c.limit_usd]).sort(), [['claude:m1:main.' + sha256(R).slice(0, 8), 3], ['claude:s:a', 1]]);
});

test('a launch-linked Codex run on the PR task puts the PR in A and is a factory step', (t) => {
  const f = fixture(t);
  recordLaunch(f.repo, { run: f.run, item: f.run.items.find((i) => i.ref === 'T1'), session: 's', toolUseId: 'toolu_1', cwd: f.repo, now: Date.parse(T) });
  codexStep(f, { thread: 'th1', tool: 'toolu_1', at: later(T, 30_000) });
  done(f, 'T1');
  const doc = f.assess({ prs: [pr(1, 'feat/t1')] });
  assert.equal(doc.rows.R1.numerator, 1); assert.equal(doc.rows.R9.numerator, 1);
  assert.deepEqual(doc.rows.R2.by_kind.codex, { factory: 1, all: 1 });
  const s = doc.steps.find((x) => x.kind === 'codex');
  assert.equal(s.plan, R); assert.equal(s.item, 'T1'); assert.equal(s.limit.kind, 'default-dispatch');
});

test('a renamed task keeps its Codex run and its PR', (t) => {
  const f = fixture(t);
  recordLaunch(f.repo, { run: f.run, item: f.run.items.find((i) => i.ref === 'T1'), session: 's', toolUseId: 'toolu_1', cwd: f.repo, now: Date.parse(T) });
  codexStep(f, { thread: 'th1', tool: 'toolu_1', at: later(T, 30_000) });
  done(f, 'T1', { sha: 'c0ffee'.padEnd(40, '0') });
  const renamed = { ...f.run, budget_item_map: { [id('T1')]: id('T9') }, items: f.run.items.map((i) => (i.ref === 'T1' ? { ...i, item_id: id('T9'), ref: 'T9' } : i)) };
  saveRun(f.repo, renamed);
  const doc = f.assess({ prs: [pr(1, 'some/other', { sha: 'c0ffee'.padEnd(40, '0') })] });
  assert.equal(doc.rows.R9.denominator, 1); assert.equal(doc.rows.R9.numerator, 1);
  assert.equal(doc.steps.find((x) => x.kind === 'codex').item, 'T9');
});

test('gh unavailable → R1 and R9 "no data"', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'a1', ref: 'T1' });
  const exec = () => { throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }); };
  const { rows } = f.assess({ prs: undefined, exec });
  for (const r of ['R1', 'R9']) {
    assert.equal(rows[r].value, 'no data');
    assert.equal(rows[r].numerator, null); assert.equal(rows[r].denominator, null);
    assert.match(rows[r].reason, /gh/);
  }
  assert.equal(rows.R2.denominator, 1, 'the step figures do not need gh');
});

test('L: a PR is linked only to plans of its time (an old closed plan does not take a title-only match)', (t) => {
  const f = fixture(t);
  const O = 'old/run-1';
  saveRun(f.repo, { run: O, campaign_id: 'old', run_id: 'run-1', status: 'closed', updated_at: '2026-09-01T00:00:00Z', version: 1, observation_start: '2026-08-01T00:00:00Z',
    source_epoch: { from: '2026-08-01T00:00:00Z', until: '2026-09-01T00:00:00Z', integration_ref: 'main' }, roster: f.run.roster,
    items: [{ item_id: `${O}/campaign`, ref: 'old', level: 'campaign' }, { item_id: `${O}/t9`, ref: 'T9', level: 'task', parent_item_id: `${O}/campaign`, branch: 'feat/old-t9' }] });
  const key = 'claude:s:old1', at = '2026-08-10T10:00:00.000Z', base = { item_id: `${O}/t9`, ref: 'T9', plan: O, source: 'hook', source_record_id: key, agentId: 'old1', role: 'js-dev' };
  f.obs.push(mk({ ...base, event: 'dispatched', at, transition_id: 'o/d', meta: { stage: 'build', version: 1 } }),
    mk({ ...base, event: 'dispatch_ended', at: later(at, 600_000), transition_id: 'o/e', meta: { stage: 'build', version: 1, agent: { turns: 1, usage: { m: { input: tok(2) } }, cost_usd: 2, split: 1 } } }),
    mk({ plan: O, item_id: `${O}/t9`, ref: 'T9', event: 'done', at: '2026-08-11T00:00:00.000Z', source: 'cli', host: 'cli', source_record_id: 'done-old', transition_id: `${O}/t9/done/episode-1`, meta: { version: 1 } }));
  f.snaps.push(snapshotFromTranscript({ firstTs: at, lastRecordAt: later(at, 600_000), records: 2, complete: true, last_uuid: 'u', messages: { 'old1-1': { model: 'm', input: tok(2) } }, firstUserText: '' },
    { session: 's', agent_id: 'old1', agent_type: 'js-dev', description: '', now: NOW }));
  const doc = f.assess({ prs: [pr(900, 'fix/flaky', { title: 'Fix flaky T9 snapshot' })] });
  assert.equal(doc.rows.R1.numerator, 0); assert.equal(doc.rows.R1.denominator, 1);
  assert.equal(doc.rows.R9.value, 'no data'); assert.equal(doc.rows.R9.denominator, 0);
  assert.deepEqual(doc.rows.R9.outside.map((m) => m.pr), [900]);
});

test('L: a closed plan with an open epoch does not take a PR merged after it closed', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'a1', ref: 'T1' }); done(f, 'T1');
  saveRun(f.repo, { ...f.run, status: 'closed', updated_at: '2026-11-12T23:00:00Z' });
  const doc = f.assess({ prs: [pr(901, 'chore/x', { title: 'Follow-up T1 docs' })] });
  assert.equal(doc.rows.R9.denominator, 0); assert.equal(doc.rows.R1.numerator, 0);
});

const ghPrs = (prs) => (cmd, args) => (args[0] === 'repo' ? JSON.stringify({ defaultBranchRef: { name: 'main' } }) : JSON.stringify(prs));
test('a gh PR list cut at its limit → R1 and R9 "no data"', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'a1', ref: 'T1' }); done(f, 'T1');
  let query;
  const list = Array.from({ length: PR_LIMIT }, (_, k) => pr(5000 + k, k ? `chore/${k}` : 'feat/t1', { at: '2026-11-15T00:00:00Z' }));
  const exec = (cmd, args) => { if (args[0] === 'pr') query = args; return ghPrs(list)(cmd, args); };
  const { rows } = f.assess({ prs: undefined, exec });
  assert.deepEqual(query.slice(-2), ['--search', 'merged:>=2026-11-10'], 'gh is asked only for PRs merged since the period start');
  for (const r of ['R1', 'R9']) {
    assert.equal(rows[r].value, 'no data'); assert.equal(rows[r].numerator, null);
    assert.match(rows[r].reason, /truncated/);
  }
});

test('a gh PR list at its limit gives "no data" even when one PR predates since: search results are not in merge order', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'a1', ref: 'T1' }); done(f, 'T1');
  const list = Array.from({ length: PR_LIMIT }, (_, k) => pr(5000 + k, k ? `chore/${k}` : 'feat/t1', { at: k === PR_LIMIT - 1 ? '2026-11-09T00:00:00Z' : '2026-11-15T00:00:00Z' }));
  const { rows } = f.assess({ prs: undefined, exec: ghPrs(list) });
  for (const r of ['R1', 'R9']) { assert.equal(rows[r].value, 'no data'); assert.match(rows[r].reason, /truncated/); }
});

test('a gh PR list under its limit gives numbers', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'a1', ref: 'T1' }); done(f, 'T1');
  const { rows } = f.assess({ prs: undefined, exec: ghPrs([pr(5000, 'feat/t1', { at: '2026-11-15T00:00:00Z' })]) });
  assert.equal(rows.R1.numerator, 1); assert.equal(rows.R1.denominator, 1);
});

test('R2 and R7: a step with no recorded start is left out of the period and counted in the method', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'a1', ref: 'T1' });
  f.snaps.push(snapshotFromTranscript({ firstTs: null, lastRecordAt: null, records: 0, complete: false, last_uuid: null, messages: {}, firstUserText: '' }, { session: 's', agent_id: 'nostart', agent_type: 'js-dev', description: '', now: NOW }));
  const { R2, R7 } = f.assess().rows;
  assert.equal(R2.denominator, 1); assert.equal(R2.no_start, 1); assert.equal(R7.no_start, 1);
  assert.match(R2.method, /left out: 1 step with no recorded start/); assert.match(R7.method, /left out: 1 step with no recorded start/);
});

test('R1: PRs with no valid mergedAt or no baseRefName are dropped from P and counted', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'a1', ref: 'T1' }); done(f, 'T1');
  const { R1, R9 } = f.assess({ prs: [pr(1, 'feat/t1'), { ...pr(2, 'feat/t2'), mergedAt: 'soon' }, { ...pr(3, 'feat/t3'), mergedAt: null }, { ...pr(4, 'feat/t3'), baseRefName: undefined }, 'not a PR'] }).rows;
  assert.equal(R1.denominator, 1);
  assert.deepEqual(R1.dropped, { merged_at: 3, base: 1 }); assert.deepEqual(R9.dropped, R1.dropped);
  assert.match(R1.method, /dropped from P: 3 with no valid mergedAt, 1 with no baseRefName/);
  assert.match(R9.method, /dropped from P: 3 with no valid mergedAt, 1 with no baseRefName/);
});

test('R8: the plan-range bucket is the best-effort guard, never "enforced at runtime"', (t) => {
  const f = fixture(t, { budgeted: ['T1'] });
  subagent(f, { agent: 'a1', ref: 'T1' });
  const { R8 } = f.assess().rows;
  assert.equal(R8.limits.plan_range.enforced, 'checked by the best-effort budget guard (fails open, not a ceiling)');
  assert.doesNotMatch(JSON.stringify(R8), /enforced at runtime|runtime \(budget guard\)/);
  assert.match(R8.method, /best-effort budget guard, which fails open and is not a ceiling/);
});

test('R1: a "chore(skills): …" PR with no linked plan item is left out of P and listed as housekeeping', (t) => {
  const f = fixture(t);
  writeFileSync(join(deliveryDir(f.repo), 'profile.json'), JSON.stringify({ housekeepingTypes: ['board'] }));
  subagent(f, { agent: 'a1', ref: 'T1' });
  done(f, 'T1');
  const { R1, R9 } = f.assess({ prs: [pr(1, 'feat/t1'), pr(9, 'x/b', { title: 'chore(skills): tidy' }), pr(5, 'x/a', { title: 'Board: sync' })] }).rows;
  assert.equal(R1.denominator, 1); assert.equal(R1.numerator, 1);
  assert.deepEqual(R1.misses.map((m) => m.pr), []);
  assert.deepEqual(R1.housekeeping.map((h) => h.pr), [5, 9]);
  assert.deepEqual(Object.keys(R1.housekeeping[0]).sort(), ['head', 'merged_at', 'pr', 'title', 'url']);
  assert.deepEqual(R9.housekeeping, R1.housekeeping);
  assert.match(R1.method, /; left out of P: 2 housekeeping PRs \(title type chore, docs, ci or board, and no done event names it\); dropped from P:/);
});

test('R1: a "chore: …" PR named by a done event stays in P', (t) => {
  const f = fixture(t);
  const sha = 'c0ffee'.padEnd(40, '0');
  subagent(f, { agent: 'a1', ref: 'T1' });
  done(f, 'T1', { sha });
  const { R1, R9 } = f.assess({ prs: [pr(1, 'x/1', { title: 'chore: T1 cleanup', sha })] }).rows;
  assert.equal(R1.denominator, 1); assert.equal(R1.numerator, 1);
  assert.deepEqual(R1.housekeeping, []); assert.equal(R9.denominator, 1);
});

test('R1: a "board: … T1.1" PR linked only by its title ref is left out as housekeeping and is not in L', (t) => {
  const f = fixture(t);
  writeFileSync(join(deliveryDir(f.repo), 'profile.json'), JSON.stringify({ housekeepingTypes: ['board'] }));
  f.run.items.find((i) => i.item_id === id('T1')).ref = 'T1.1'; saveRun(f.repo, f.run);
  done(f, 'T1');
  const { R1, R9 } = f.assess({ prs: [pr(1, 'x/1', { title: 'board: sec T1.1 stopped re-attach step' }), pr(2, 'feat/t1', { title: 'board: other' })] }).rows;
  assert.equal(R1.denominator, 0); assert.deepEqual(R1.housekeeping.map((h) => h.pr), [1, 2]);
  assert.equal(R9.denominator, 0); assert.deepEqual(R9.misses, []); assert.deepEqual(R9.outside, []);
  assert.deepEqual(R1.misses, []);
});

test('R1: housekeeping titles match case-insensitively; "choreography:", "fix(chore):" and an untitled PR do not match', (t) => {
  const f = fixture(t);
  writeFileSync(join(deliveryDir(f.repo), 'profile.json'), JSON.stringify({ housekeepingTypes: ['board', 'ledgers', 'tokenomics'] }));
  const bad = [pr(2, 'x/2', { title: 'choreography: x' }), pr(3, 'x/3', { title: 'fix(chore): x' }), pr(4, 'x/4', { title: 'fix: chore stuff' }), pr(5, 'x/5', { title: 'chore x' }), { ...pr(6, 'x/6'), title: null }, { ...pr(7, 'x/7'), title: 42 }];
  const good = ['Board: x', 'ledgers(push-speed): x', 'docs(qa-brief): x', 'TOKENOMICS: x', 'ci: x', 'chore: x'].map((title, i) => pr(20 + i, `y/${i}`, { title }));
  const { R1 } = f.assess({ prs: [...bad, ...good] }).rows;
  assert.deepEqual(R1.housekeeping.map((h) => h.pr), [20, 21, 22, 23, 24, 25]);
  assert.equal(R1.denominator, 6);
});

test('R1: with no profile types, only chore, docs and ci are housekeeping; a "board:" PR stays in P', (t) => {
  const f = fixture(t);
  const { R1 } = f.assess({ prs: [pr(1, 'x/1', { title: 'board: sync' }), pr(2, 'x/2', { title: 'tokenomics: x' }), pr(3, 'x/3', { title: 'docs: y' })] }).rows;
  assert.deepEqual(R1.housekeeping.map((h) => h.pr), [3]);
  assert.equal(R1.denominator, 2);
  assert.match(R1.method, /\(title type chore, docs or ci, and no done event names it\)/);
});

test('R1: a profile housekeepingTypes that is not a list of words is refused', (t) => {
  for (const bad of ['board', [''], ['a b'], [3], ['x|y']]) {
    const f = fixture(t);
    writeFileSync(join(deliveryDir(f.repo), 'profile.json'), JSON.stringify({ housekeepingTypes: bad }));
    assert.throws(() => f.assess({ prs: [pr(1, 'x/1')] }), (e) => e.code === 'USAGE' && /housekeepingTypes/.test(e.message), JSON.stringify(bad));
  }
});

test('R1: every PR housekeeping → no value with the housekeeping reason', (t) => {
  const f = fixture(t);
  const { R1 } = f.assess({ prs: [pr(1, 'x/1', { title: 'chore: a' }), pr(2, 'x/2', { title: 'docs: b' })] }).rows;
  assert.equal(R1.value, 'no data'); assert.equal(R1.denominator, 0);
  assert.equal(R1.reason, 'every PR merged into main in the period is housekeeping');
  assert.equal(R1.housekeeping.length, 2);
});

test('R9: housekeeping PRs are not in outside', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'a1', ref: 'T1' });
  done(f, 'T1');
  const { R9 } = f.assess({ prs: [pr(1, 'feat/t1'), pr(2, 'x/2', { title: 'ci: pin' }), pr(3, 'x/3', { title: 'feat: loose' })] }).rows;
  assert.deepEqual(R9.outside.map((o) => o.pr), [3]);
  assert.deepEqual(R9.housekeeping.map((h) => h.pr), [2]);
  assert.equal(R9.denominator, 1);
});

test('mission with two tasks, one done → not done; its PR is not in L', (t) => {
  const f = fixture(t);
  f.run.items.find((i) => i.item_id === id('T3')).cancelled = true; saveRun(f.repo, f.run);
  done(f, 'T1');
  const { R9 } = f.assess({ prs: [pr(5, 'feat/g1')] }).rows;
  assert.equal(R9.denominator, 0); assert.deepEqual(R9.outside.map((o) => o.pr), [5]);
});

test('mission with two tasks, both done → done; its PR is in L', (t) => {
  const f = fixture(t);
  f.run.items.find((i) => i.item_id === id('T3')).cancelled = true; saveRun(f.repo, f.run);
  done(f, 'T1'); done(f, 'T2');
  const { R9 } = f.assess({ prs: [pr(5, 'feat/g1')] }).rows;
  assert.equal(R9.denominator, 1); assert.deepEqual(R9.outside, []);
});

test('mission with its own done event and no done task → done', (t) => {
  const f = fixture(t);
  done(f, 'G1');
  const { R9 } = f.assess({ prs: [pr(5, 'feat/g1')] }).rows;
  assert.equal(R9.denominator, 1);
});

test('mission with no task and no done event → not done', (t) => {
  const f = fixture(t);
  f.run.items = f.run.items.filter((i) => i.level !== 'task'); saveRun(f.repo, f.run);
  const { R9 } = f.assess({ prs: [pr(5, 'feat/g1')] }).rows;
  assert.equal(R9.denominator, 0); assert.deepEqual(R9.outside.map((o) => o.pr), [5]);
});

// ---------- link reasons and the campaign anchor ----------
const O = 'ops/run-1';
/** A second open plan, campaign `ops`, with a task T2 (done when `doneT2`). */
function opsPlan(f, { doneT2 = false } = {}) {
  saveRun(f.repo, { run: O, campaign_id: 'ops', run_id: 'run-1', status: 'open', version: 1, observation_start: '2026-11-01T00:00:00Z', source_epoch: { from: '2026-11-01T00:00:00Z', until: null, integration_ref: 'main' }, roster: f.run.roster,
    items: [{ item_id: `${O}/campaign`, ref: 'ops', level: 'campaign' }, { item_id: `${O}/t2`, ref: 'T2', level: 'task', parent_item_id: `${O}/campaign` }] });
  if (doneT2) f.obs.push(mk({ plan: O, item_id: `${O}/t2`, ref: 'T2', event: 'done', at: DONE, source: 'cli', host: 'cli', source_record_id: 'done-ops-t2', transition_id: `${O}/t2/done/episode-1`, meta: { version: 1 } }));
}
const miss = (doc, n) => [...doc.rows.R9.misses, ...doc.rows.R9.outside].find((m) => m.pr === n);

test('link: a title ref needs the campaign; without it the PR is outside with cause no-campaign', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'a1', ref: 'T2' }); done(f, 'T2');
  const doc = f.assess({ prs: [pr(1, 'x/1', { title: 'T2 polish' }), pr(2, 'x/2', { title: 'sec: T2 polish' })] });
  assert.deepEqual(doc.rows.R9.outside.map((m) => [m.pr, m.cause]), [[1, 'no-campaign']]);
  assert.match(miss(doc, 1).reason, /title names T2 but not campaign sec/);
  assert.equal(doc.rows.R9.numerator, 1); assert.equal(doc.rows.R9.denominator, 1);
});
test('link: title matches in two plans, one done and one not, are ambiguous and link nothing', (t) => {
  const f = fixture(t); opsPlan(f);
  subagent(f, { agent: 'a1', ref: 'T2' }); done(f, 'T2');
  const doc = f.assess({ prs: [pr(3, 'x/3', { title: 'sec/ops: T2' })] });
  assert.equal(doc.rows.R9.denominator, 0);
  assert.equal(miss(doc, 3).cause, 'ambiguous'); assert.match(miss(doc, 3).reason, /ops\/run-1 T2.*sec\/run-1 T2/);
});
test('link: an explicit match in one plan beats a title match in another; a not-done winner is not-done; nothing is no-item', (t) => {
  const f = fixture(t); opsPlan(f, { doneT2: true });
  const doc = f.assess({ prs: [pr(4, 'feat/t2', { title: 'ops: T2' }), pr(5, 'nothing/here')] });
  assert.equal(miss(doc, 4).cause, 'not-done'); assert.match(miss(doc, 4).reason, /sec\/run-1 T2 is not done/);
  assert.equal(miss(doc, 5).cause, 'no-item');
});
test('link: an inferred done event counts only while resolvePr still gives its PR that plan and item; event done and backfill --git events stay trusted', (t) => {
  const f = fixture(t); opsPlan(f);
  const inferred = (n, plan, ref, head, title = `PR ${n}`) => f.obs.push(mk({ plan, item_id: plan === R ? id(ref) : `${O}/${ref.toLowerCase()}`, ref, event: 'done', at: DONE, source: 'git', host: 'git', source_record_id: `pr:${n}`, transition_id: `${plan}/${ref}/done/pr${n}`, raw: title, meta: { version: 1, pr: n, git_sha: String(n).padStart(40, 'a'), head_ref: head, base_ref: 'main' } }));
  inferred(11, R, 'T2', 'x/11', 'T2 tidy'); // title without campaign: no longer supported
  inferred(12, R, 'T3', 'feat/t3x', 'sec: T2 again'); // resolvePr now gives T2: another item
  inferred(13, O, 'T2', 'feat/t2'); // resolvePr now gives sec/run-1 T2: another plan
  inferred(14, R, 'T1', 'feat/t1'); // still supported
  f.obs.push(mk({ plan: R, item_id: id('T2'), ref: 'T2', event: 'done', at: DONE, source: 'git', host: 'git', source_record_id: 'b'.repeat(40), transition_id: 'git-t2', meta: { version: 1, git_sha: 'b'.repeat(40) } }));
  const doc = f.assess({ prs: [pr(11, 'x/11', { title: 'T2 tidy' }), pr(12, 'feat/t3x', { title: 'sec: T2 again' }), pr(13, 'feat/t2'), pr(14, 'feat/t1'), pr(15, 'x/15', { sha: 'b'.repeat(40) })] });
  const linked = [...doc.rows.R9.misses].map((m) => [m.pr, m.linked_by]).sort((a, b) => a[0] - b[0]);
  assert.deepEqual(linked, [[12, 'title'], [13, 'alias'], [14, 'done event'], [15, 'done event']], 'PR 12 and 13 fall back to resolvePr: T2 is done by the backfill --git event');
  assert.deepEqual(doc.rows.R9.outside.map((m) => [m.pr, m.cause]), [[11, 'no-campaign']]);
});
test('backfill: assess, then backfill --pr for every plan, then assess gives the same L', (t) => {
  const f = fixture(t); opsPlan(f, { doneT2: true });
  for (const ref of ['T1', 'T2', 'T3']) done(f, ref);
  const prs = [pr(20, 'feat/g1'), pr(21, 'x/21', { title: 'sec and ops: T2' }), pr(22, 'x/22', { title: 'T2 tidy' })];
  const before = f.assess({ prs }).rows.R9;
  const runs = listRuns(f.repo);
  for (const run of runs) {
    const { records } = derivePrObservations({ run, runs, prs, now: NOW, cutoff: UNTIL });
    assert.deepEqual(records.map((r) => r.source_record_id), run.run === R ? ['pr:20'] : [], run.run);
    for (const rec of records) assert.equal(appendObservation(f.repo, rec, { now: NOW }).result, 'EVENT');
  }
  const after = f.assess({ prs }).rows.R9;
  assert.equal(before.denominator, 1); assert.equal(after.denominator, before.denominator);
  assert.deepEqual(after.outside.map((m) => [m.pr, m.cause]), before.outside.map((m) => [m.pr, m.cause]));
});

// ---------- C: why a linked PR has no priced step ----------
test('C: unpriced: steps on the item, none priced (unknown price, zero cost, no model or tokens)', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'u', ref: 'T1', model: 'zzz' }); subagent(f, { agent: 'z', ref: 'T2', model: 'free' }); subagent(f, { agent: 'n', ref: 'T3', usd: 0 });
  for (const ref of ['T1', 'T2', 'T3']) done(f, ref);
  const doc = f.assess({ prs: [pr(1, 'feat/t1'), pr(2, 'feat/t2'), pr(3, 'feat/t3')] });
  assert.deepEqual([1, 2, 3].map((n) => miss(doc, n).cause), ['unpriced', 'unpriced', 'unpriced']);
  assert.match(miss(doc, 1).reason, /^1 recorded step on its own item, none with a model, tokens and a cost above zero: unpriced model zzz$/);
  assert.match(miss(doc, 2).reason, /: zero cost$/); assert.match(miss(doc, 3).reason, /: no model or tokens$/);
  assert.equal(miss(doc, 1).branch_evidence, undefined);
});
test('C: a pre-period step counts; a mission PR finds a step on its child task; several done-event items are all searched', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'old', ref: 'T1', model: 'zzz', at: '2026-11-05T10:00:00.000Z' }); done(f, 'T1');
  subagent(f, { agent: 'kid', ref: 'T3', model: 'zzz' }); done(f, 'G1');
  const sha = 'd'.repeat(40); done(f, 'T2', { sha }); f.obs.push(mk({ plan: R, item_id: id('T3'), ref: 'T3', event: 'done', at: DONE, source: 'cli', host: 'cli', source_record_id: 'done-T3', transition_id: `${id('T3')}/done/episode-1`, meta: { version: 1, git_sha: sha } }));
  const doc = f.assess({ prs: [pr(1, 'feat/t1'), pr(2, 'feat/g1'), pr(3, 'x/3', { sha })] });
  for (const n of [1, 2, 3]) assert.equal(miss(doc, n).cause, 'unpriced', `PR ${n}`);
});
test('C: branch evidence: unbound, plan-level and elsewhere, with counts, sessions, the hint and the tie order', (t) => {
  const f = fixture(t);
  for (const ref of ['T1', 'T2', 'T3']) done(f, ref);
  subagent(f, { agent: 'u1', ledger: false, branch: 'feat/t1', session: 'sess-one-1234' }); subagent(f, { agent: 'u2', ledger: false, branch: 'feat/t1', session: 'sess-two' });
  subagent(f, { agent: 'e1', ref: 'T3', branch: 'feat/t1' });
  subagent(f, { agent: 'p1', ref: null, branch: 'feat/t2' }); subagent(f, { agent: 'u3', ledger: false, branch: 'feat/t2' });
  subagent(f, { agent: 'old', ledger: false, branch: 'feat/t2', at: '2026-10-01T00:00:00.000Z' }); subagent(f, { agent: 'p2', ref: null, branch: 'feat/t2' });
  const doc = f.assess({ prs: [pr(1, 'feat/t1'), pr(2, 'feat/t2')] });
  const m1 = miss(doc, 1), m2 = miss(doc, 2);
  assert.equal(m1.cause, 'unbound'); assert.deepEqual(m1.branch_evidence, { unbound: 2, plan_level: 0, elsewhere: 1 });
  assert.equal(m1.reason, `recorded steps sharing branch feat/t1: 2 bound to no plan (sessions sess-one, sess-two), 1 on other items (${R} T3); bind such sessions with node .claude/skills/delivery-monitor/scripts/delivery.mjs session set ${R}`);
  assert.equal(m2.cause, 'plan-level', 'a tie (2 and 2, the pre-period step included) goes to plan-level'); assert.deepEqual(m2.branch_evidence, { unbound: 2, plan_level: 2, elsewhere: 0 });
  assert.match(m2.reason, new RegExp(`2 bound to ${R} but on no item; give the dispatch a task ref, or a branch that maps to one item$`));
});
test('C: a Codex run launched at plan level is plan-level, not unbound', (t) => {
  const f = fixture(t); done(f, 'T1');
  recordLaunch(f.repo, { run: f.run, item: null, session: 's', toolUseId: 'toolu_p', cwd: f.repo, now: Date.parse(T) });
  codexStep(f, { thread: 'th1', tool: 'toolu_p', at: later(T, 30_000), branch: 'feat/t1' });
  const m = miss(f.assess({ prs: [pr(1, 'feat/t1')] }), 1);
  assert.equal(m.cause, 'plan-level'); assert.deepEqual(m.branch_evidence, { unbound: 0, plan_level: 1, elsewhere: 0 });
});
test('C: none, and the captureBranch-off wording', (t) => {
  const f = fixture(t); done(f, 'T1');
  assert.deepEqual([miss(f.assess({ prs: [pr(1, 'feat/t1')] }), 1)].map((m) => [m.cause, m.reason]), [['none', 'no recorded step shares branch feat/t1']]);
  writeFileSync(join(deliveryDir(f.repo), 'profile.json'), JSON.stringify({ captureBranch: false }));
  assert.equal(miss(f.assess({ prs: [pr(1, 'feat/t1')] }), 1).reason, 'no recorded step shares branch feat/t1 (captureBranch is off now; older steps may still carry a branch)');
});
test('C: a PR outside L keeps its cause and gets the count of steps on its branch appended', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'a', ledger: false, branch: 'feat/loose' }); subagent(f, { agent: 'b', ledger: false, branch: 'feat/loose' });
  const doc = f.assess({ prs: [pr(1, 'feat/loose'), pr(2, 'feat/other')] });
  assert.equal(miss(doc, 1).cause, 'no-item'); assert.match(miss(doc, 1).reason, /; 2 recorded steps share branch feat\/loose$/);
  assert.doesNotMatch(miss(doc, 2).reason, /share branch/);
  assert.deepEqual(doc.rows.R1.misses.map((m) => m.cause), ['no-item', 'no-item']);
});

// ---------- D: R2 steps bound to no plan, by session ----------
test('D: unbound_sessions groups period steps with no plan by session; roster-only misses and bound segments are left out', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'gp', ref: 'T1', role: 'general-purpose' });
  subagent(f, { agent: 'x1', ledger: false, session: 'loose' }); subagent(f, { agent: 'x2', ledger: false, session: 'loose', role: 'tech-lead' });
  mainStep(f, { session: 'm1', bound: true }); mainStep(f, { session: 'm1', bound: false });
  subagent(f, { agent: 'old', ledger: false, session: 'loose', at: '2026-10-01T00:00:00.000Z' });
  const { R2 } = f.assess().rows;
  assert.deepEqual(R2.unbound_sessions, [{ host: 'claude', session: 'loose', steps: 2, roles: ['js-dev', 'tech-lead'] }, { host: 'claude', session: 'm1', steps: 1, roles: ['orchestrator'] }]);
});
test('D: more than 5 sessions: JSON holds every group, Markdown lists 5', (t) => {
  const f = fixture(t);
  for (let k = 0; k < 7; k++) for (let j = 0; j <= k; j++) subagent(f, { agent: `a${k}-${j}`, ledger: false, session: `s${k}-abcdefgh` });
  const assessed = f.assess();
  assert.equal(assessed.rows.R2.unbound_sessions.length, 7); assert.equal(assessed.rows.R2.unbound_sessions[0].session, 's6-abcdefgh');
  const md = renderAssessMarkdown({ assessed, effort: { shares: { 120: 'no data', 300: 'no data', 900: 'no data' }, human_s: 0, agent_clock_s: 0, agent_hours_s: 0, human_events: 0, method: 'm' }, generated_at: 'now', paths: [] });
  const line = md.split('\n').find((l) => l.includes('bound to no plan'));
  assert.equal(line, '- bound to no plan: 7 sessions, 28 steps; largest: s6-abcde 7 (js-dev), s5-abcde 6 (js-dev), s4-abcde 5 (js-dev), s3-abcde 4 (js-dev), s2-abcde 3 (js-dev), …');
});

test('totals: each misses list gets a by-cause line over the whole list, most first, ties by name; none for an empty list', (t) => {
  const f = fixture(t);
  done(f, 'T1');
  const prs = [pr(1, 'feat/t1'), ...Array.from({ length: 12 }, (_, k) => pr(10 + k, `feat/loose-${k}`))];
  const assessed = f.assess({ prs });
  const md = renderAssessMarkdown({ assessed, effort: { shares: { 120: 'no data', 300: 'no data', 900: 'no data' }, human_s: 0, agent_clock_s: 0, agent_hours_s: 0, human_events: 0, method: 'm' }, generated_at: 'now', paths: [] });
  const lines = md.split('\n').filter((l) => l.includes('by cause:'));
  assert.ok(lines.some((l) => l.endsWith('by cause: no-item 12, none 1')), lines.join('\n'));
  assert.ok(lines.some((l) => l.endsWith('by cause: none 1')), 'R9 misses');
  assert.ok(lines.some((l) => l.endsWith('by cause: no-item 12')), 'R9 outside, though cut at the list limit');
  const empty = renderAssessMarkdown({ assessed: f.assess({ prs: [] }), effort: { shares: { 120: 'no data', 300: 'no data', 900: 'no data' }, human_s: 0, agent_clock_s: 0, agent_hours_s: 0, human_events: 0, method: 'm' }, generated_at: 'now', paths: [] });
  assert.ok(!empty.includes('by cause:'));
});

// ---------- inferred done events are checked from their own evidence ----------
/** A `backfill --pr` done event as derivePrObservations writes it: the source PR's number, head, base and title travel with it. */
const inferredDone = (f, { ref, n, head, base = 'main', title = `PR ${n}`, at = DONE, sha = String(n).padStart(40, 'a'), extra = {} }) => f.obs.push(mk({ plan: R, item_id: id(ref), ref, level: ref.startsWith('G') ? 'mission' : 'task', event: 'done', at,
  source: 'git', host: 'git', source_record_id: `pr:${n}`, transition_id: `${id(ref)}/done/episode-1`, raw: title, meta: { version: 1, pr: n, git_sha: sha, head_ref: head, base_ref: base, ...extra } }));
/** A second mission G2 on feat/g2, with no task. */
const withG2 = (f) => { f.run.items.push({ item_id: id('G2'), ref: 'G2', level: 'mission', parent_item_id: `${R}/campaign`, branch: 'feat/g2' }); saveRun(f.repo, f.run); };

test('an inferred done event its own PR no longer supports does not mark the item done, for a task or a mission through its tasks', (t) => {
  const f = fixture(t);
  subagent(f, { agent: 'a2', ref: 'T2' });
  inferredDone(f, { ref: 'T1', n: 60, head: 'x/60', title: 'T1 tidy' }); inferredDone(f, { ref: 'T2', n: 61, head: 'x/61', title: 'T2 tidy' }); inferredDone(f, { ref: 'T3', n: 62, head: 'x/62', title: 'T3 tidy' });
  const doc = f.assess({ prs: [pr(63, 'feat/t2'), pr(64, 'feat/g1')] });
  assert.equal(doc.rows.R9.denominator, 0, 'no explicit done event: nothing is done');
  assert.deepEqual(doc.rows.R9.outside.map((m) => [m.pr, m.cause]), [[63, 'not-done'], [64, 'not-done']]);
});
test('a stacked inferred event gives the same result whether its source PR is in the list or not', (t) => {
  const f = fixture(t); withG2(f);
  subagent(f, { agent: 'a', ref: null }); // unrelated, keeps the store non-empty
  const landing = 'e'.repeat(40);
  inferredDone(f, { ref: 'G2', n: 70, head: 'feat/g2', base: 'feat/g1', title: 'stack G2', sha: landing, extra: { stacked_into: 'G1', landing_pr: 71, landing: true } });
  const src = pr(70, 'feat/g2', { base: 'feat/g1', at: '2026-11-01T09:00:00Z' }), main = pr(71, 'feat/g1', { sha: landing });
  const rows = (prs) => { const r = f.assess({ prs }).rows.R9; return [r.denominator, r.numerator, r.misses.map((m) => [m.pr, m.ref, m.linked_by])]; };
  assert.deepEqual(rows([main]), [1, 0, [[71, 'G2', 'done event']]]);
  assert.deepEqual(rows([src, main]), rows([main]));
});
test('a stale stacked event (title-only link to G1 landing through a valid G2 PR) does not credit the G2 PR with G1\'s steps', (t) => {
  const f = fixture(t); withG2(f);
  subagent(f, { agent: 'g1', ref: 'T1' }); // priced, on G1's task
  f.obs.push(mk({ plan: R, item_id: id('G2'), ref: 'G2', level: 'mission', event: 'done', at: DONE, source: 'cli', host: 'cli', source_record_id: 'done-G2', transition_id: `${id('G2')}/done/cli`, meta: { version: 1 } }));
  const landing = 'f'.repeat(40);
  inferredDone(f, { ref: 'G1', n: 80, head: 'x/80', base: 'feat/g2', title: 'G1 stuff', sha: landing, extra: { stacked_into: 'G2', landing_pr: 81, landing: true } });
  const { R9 } = f.assess({ prs: [pr(81, 'feat/g2', { sha: landing })] }).rows;
  assert.equal(R9.denominator, 1); assert.equal(R9.numerator, 0);
  assert.deepEqual(R9.misses.map((m) => [m.pr, m.ref, m.linked_by]), [[81, 'G2', 'alias']]);
});
test('an older inferred done event without its source PR fields is kept as explicit evidence', (t) => {
  const f = fixture(t);
  f.obs.push(mk({ plan: R, item_id: id('T2'), ref: 'T2', event: 'done', at: DONE, source: 'git', host: 'git', source_record_id: 'pr:90', transition_id: `${id('T2')}/done/episode-1`, meta: { version: 1, pr: 90 } }));
  const { R9 } = f.assess({ prs: [pr(90, 'x/90', { title: 'T2 tidy' })] }).rows;
  assert.deepEqual(R9.misses.map((m) => [m.pr, m.ref, m.linked_by]), [[90, 'T2', 'done event']]);
});
