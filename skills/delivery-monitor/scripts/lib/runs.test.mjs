// `report --runs`: one row per sub-agent dispatch or Codex run. Fixture stores in temp dirs; the Codex folder is always a temp dir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../delivery.mjs';
import { recordLaunch } from './codex-import.mjs';
import { snapshotFromTranscript } from './dispatches.mjs';
import { appendObservation, makeObservation } from './events.mjs';
import { deliveryDir } from './paths.mjs';
import { saveRun } from './plan.mjs';
import { makeRoster } from './roster.mjs';

const NOW = Date.parse('2026-12-20T12:00:00Z'), R = 'sec/run-1', T1 = `${R}/t1`;
const at = (hms) => `2026-12-18T${hms}.000Z`;
const tok = (usd) => Math.round(usd * 1e6); // model m: $1 per million input tokens

function fixture(t, { supersedes = null } = {}) {
  const repo = mkdtempSync(join(tmpdir(), 'dm-runs-')), codexHome = mkdtempSync(join(tmpdir(), 'dm-runs-codex-'));
  t.after(() => { for (const d of [repo, codexHome]) rmSync(d, { recursive: true, force: true }); });
  mkdirSync(join(repo, '.claude/agents/js-dev'), { recursive: true }); writeFileSync(join(repo, '.claude/agents/js-dev/AGENT.md'), 'role');
  mkdirSync(deliveryDir(repo), { recursive: true });
  writeFileSync(join(deliveryDir(repo), 'prices.json'), JSON.stringify({ models: { m: { input: 1, output: 2, cache_write: 3, cache_read: 0.1 } } }));
  const run = { run: R, campaign_id: 'sec', run_id: 'run-1', status: 'open', version: 1, observation_start: '2026-12-01T00:00:00Z', roster: makeRoster(repo, ['feature-development']),
    items: [{ item_id: `${R}/campaign`, ref: 'sec', level: 'campaign' }, { item_id: T1, ref: 'T1', level: 'task', parent_item_id: `${R}/campaign` }], ...(supersedes ? { supersedes } : {}) };
  saveRun(repo, run);
  const f = { repo, run, snaps: [], codexHome };
  f.cli = async (args) => {
    writeFileSync(join(deliveryDir(repo), 'dispatches-t.jsonl'), f.snaps.map((s) => JSON.stringify(s)).join('\n') + '\n');
    let stdout = '', stderr = '';
    const code = await main(['report', '--runs', ...args], { repo, now: NOW, env: { DELIVERY_NO_SYNC: '1', CLAUDE_CODE_SESSION_ID: '', CODEX_HOME: codexHome, HOME: codexHome },
      stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } } });
    return { code, stdout, stderr };
  };
  return f;
}
function claude(f, { agent, usd = 2, from, to, description = 'Implement T1', effort = null }) {
  f.snaps.push(snapshotFromTranscript({ firstTs: from, lastRecordAt: to, records: 2, complete: true, last_uuid: 'u', messages: { [`${agent}-1`]: { model: 'm', input: tok(usd) } }, firstUserText: '', effort },
    { session: 's', agent_id: agent, agent_type: 'js-dev', description, now: NOW }));
}
function codex(f, { thread, tool = 'none', usd = 1, model = 'm', from, to, effort = null }) {
  const { prompts, ...s } = snapshotFromTranscript({ firstTs: from, lastRecordAt: to, records: 2, complete: true, torn: false, last_uuid: null, messages: { [`${thread}-r1`]: { model, input: tok(usd) } }, anon: { records: 0, usage: {} }, effort },
    { session: thread, agent_id: tool, agent_type: 'codex', capture: 'codex-import', host: 'codex', now: NOW });
  f.snaps.push(s);
}
const fixRound = (f, id, when) => appendObservation(f.repo, makeObservation({ host: 'cli', plan: R, item_id: T1, ref: 'T1', level: 'task', event: 'rework_observed', source: 'cli', source_record_id: id,
  transition_id: `${T1}/rework_observed/${id}`, at: when, meta: {} }, { now: NOW }), { slug: 't', now: NOW });
const rows = (md) => md.split('\n').filter((l) => /^\| 2026-/.test(l));

test('one task: a Claude build and a Codex review, each with its model, effort, wall time, tokens, cost and the task\'s fix rounds', async (t) => {
  const f = fixture(t);
  claude(f, { agent: 'a1', from: at('10:00:00'), to: at('10:30:00'), effort: 'high' });
  recordLaunch(f.repo, { run: f.run, item: f.run.items.find((i) => i.ref === 'T1'), session: 's', toolUseId: 'toolu_1', cwd: f.repo, stage: 'review', now: Date.parse(at('10:59:30')) });
  codex(f, { thread: 'th1', tool: 'toolu_1', usd: 1.5, from: at('11:00:00'), to: at('11:20:00'), effort: 'xhigh' });
  fixRound(f, 'r1', at('11:30:00')); fixRound(f, 'r2', at('12:30:00'));
  const { code, stdout, stderr } = await f.cli([]);
  assert.equal(code, 0, stderr);
  assert.deepEqual(rows(stdout), [
    `| ${at('10:00:00')} | claude | js-dev | build | T1 | m | high | 30 min | 2,000,000 | $2 | 2 |`,
    `| ${at('11:00:00')} | codex | codex | review | T1 | m | xhigh | 20 min | 1,500,000 | $1.5 | 2 |`]);
  const json = JSON.parse((await f.cli(['--json'])).stdout);
  assert.deepEqual(json.runs.map((r) => [r.host, r.stage, r.effort, r.wall_s, r.tokens, r.cost_usd, r.unpriced, r.tasks.map((x) => [x.ref, x.fix_rounds])]), [
    ['claude', 'build', 'high', 1800, 2_000_000, 2, false, [['T1', 2]]], ['codex', 'review', 'xhigh', 1200, 1_500_000, 1.5, false, [['T1', 2]]]]);
  assert.deepEqual(json.codex_import, { imported: 0, skipped: 0 });
});

test('unstated effort: a Claude run shows its session default, a Codex run a dash; an unpriced run says unpriced, never $0; --since leaves earlier runs out', async (t) => {
  const f = fixture(t);
  claude(f, { agent: 'old', from: '2026-12-10T09:00:00.000Z', to: '2026-12-10T09:01:00.000Z' });
  claude(f, { agent: 'a2', description: 'tidy up', from: at('10:00:00'), to: at('10:00:40') });
  codex(f, { thread: 'th2', model: 'gpt-unknown', from: at('11:00:00'), to: at('13:30:00') });
  const all = await f.cli([]);
  assert.equal(rows(all.stdout).length, 3);
  const { code, stdout, stderr } = await f.cli(['--since', '2026-12-18']);
  assert.equal(code, 0, stderr);
  assert.deepEqual(rows(stdout), [
    `| ${at('10:00:00')} | claude | js-dev | other | — | m | default | 40 s | 2,000,000 | $2 | — |`,
    `| ${at('11:00:00')} | codex | codex | other | — | gpt-unknown | — | 2.5 h | 1,000,000 | unpriced | — |`]);
  const json = JSON.parse((await f.cli(['--since', '2026-12-18', '--json'])).stdout);
  assert.deepEqual(json.runs.map((r) => [r.effort, r.cost_usd, r.unpriced]), [[null, 2, false], [null, null, true]]);
  for (const args of [['--html'], ['--plan', R], ['--since']]) assert.equal((await f.cli(args)).code, 2, args.join(' '));
});

test('a Claude dispatch known only from its hook events is a run too: role, stage, effort, model, end and tokens from them, a split counted once', async (t) => {
  const f = fixture(t), key = 'claude:s:legacy', usage = { m: { input: tok(3), output: 0, cache_write: 0, cache_write_1h: 0, cache_read: 0 } };
  const U2 = `${R}/t2`; f.run.items.push({ item_id: U2, ref: 'T2', level: 'task', parent_item_id: `${R}/campaign` }); saveRun(f.repo, f.run);
  const obs = (item_id, ref, event, when, meta) => appendObservation(f.repo, makeObservation({ host: 'claude', plan: R, item_id, ref, level: 'task', event, source: 'hook', source_record_id: key,
    transition_id: `${item_id}/${event}/legacy`, at: when, session: 's', agentId: 'legacy', role: 'js-dev', meta: { stage: 'build', version: 1, ...meta } }, { now: NOW }), { slug: 't', now: NOW });
  for (const [id, ref] of [[T1, 'T1'], [U2, 'T2']]) { obs(id, ref, 'dispatched', at('09:00:00'), { effort: 'high' }); obs(id, ref, 'dispatch_ended', at('09:10:00'), { agent: { usage, cost_usd: 3, split: 2 } }); }
  const { code, stdout, stderr } = await f.cli([]);
  assert.equal(code, 0, stderr);
  assert.deepEqual(rows(stdout), [`| ${at('09:00:00')} | claude | js-dev | build | T1, T2 | m | high | 10 min | 3,000,000 | $3 | 0, 0 |`]);
  const [run] = JSON.parse((await f.cli(['--json'])).stdout).runs;
  assert.deepEqual([run.key, run.tokens, run.wall_s, run.cost_usd, run.last_at], [key, tok(3), 600, 3, at('09:10:00')]);
});

test('a run known only from hook events whose recorded usage is zero shows 0 tokens, not unknown', async (t) => {
  const f = fixture(t), key = 'claude:s:empty', zero = { m: { input: 0, output: 0, cache_write: 0, cache_write_1h: 0, cache_read: 0 } };
  const obs = (event, when, meta) => appendObservation(f.repo, makeObservation({ host: 'claude', plan: R, item_id: T1, ref: 'T1', level: 'task', event, source: 'hook', source_record_id: key,
    transition_id: `${T1}/${event}/empty`, at: when, session: 's', agentId: 'empty', role: 'js-dev', meta: { stage: 'build', version: 1, ...meta } }, { now: NOW }), { slug: 't', now: NOW });
  obs('dispatched', at('09:00:00'), {}); obs('dispatch_ended', at('09:01:00'), { agent: { usage: zero, cost_usd: 0, split: 1 } });
  const [run] = JSON.parse((await f.cli(['--json'])).stdout).runs;
  assert.equal(run.tokens, 0);
  assert.match(rows((await f.cli([])).stdout)[0], /\| 1 min \| 0 \|/);
});

test('a Codex launch on a task renamed since shows the new ref and that task\'s fix rounds', async (t) => {
  const f = fixture(t, { supersedes: { item_map: { [`${R}/t0`]: T1 } } });
  recordLaunch(f.repo, { run: f.run, item: { item_id: `${R}/t0`, ref: 'T0', level: 'task' }, session: 's', toolUseId: 'toolu_r', cwd: f.repo, stage: 'review', now: Date.parse(at('10:59:30')) });
  codex(f, { thread: 'thr', tool: 'toolu_r', from: at('11:00:00'), to: at('11:05:00') });
  fixRound(f, 'r1', at('11:30:00'));
  const { code, stdout, stderr } = await f.cli([]);
  assert.equal(code, 0, stderr);
  assert.deepEqual(rows(stdout), [`| ${at('11:00:00')} | codex | codex | review | T1 | m | — | 5 min | 1,000,000 | $1 | 1 |`]);
});

test('the Markdown shows the Codex import counts, with unreadable files when there are any', async (t) => {
  const f = fixture(t), day = join(f.codexHome, 'sessions', '2026', '12', '18'); mkdirSync(day, { recursive: true });
  writeFileSync(join(day, 'rollout-bad.jsonl'), `${JSON.stringify({ timestamp: at('10:00:00'), type: 'session_meta', payload: { id: 'not a usable id', timestamp: at('10:00:00'), cwd: f.repo } })}\n`);
  const { code, stdout, stderr } = await f.cli([]);
  assert.equal(code, 0, stderr);
  assert.match(stdout, /^Codex import: imported=0 skipped=0 unreadable=1$/m);
});

test('one task with a Claude build, a Codex review and an agy review: one row each, the agy run through its launch', async (t) => {
  const f = fixture(t), task = f.run.items.find((i) => i.ref === 'T1');
  claude(f, { agent: 'a1', from: at('10:00:00'), to: at('10:30:00') });
  recordLaunch(f.repo, { run: f.run, item: task, session: 's', toolUseId: 'toolu_1', cwd: f.repo, stage: 'review', now: Date.parse(at('10:59:30')) });
  codex(f, { thread: 'th1', tool: 'toolu_1', from: at('11:00:00'), to: at('11:10:00'), effort: 'xhigh' });
  recordLaunch(f.repo, { cli: 'agy', run: f.run, item: task, session: 's', toolUseId: 'toolu_2', cwd: f.repo, stage: 'review', model: 'm-high', out: null, now: Date.parse(at('11:20:00')) });
  f.snaps.push({ ...snapshotFromTranscript({ firstTs: at('11:20:00'), lastRecordAt: at('11:25:00'), records: 1, complete: true, messages: { 'agy:toolu_2': { model: 'm', input: tok(0.5) } }, effort: 'high' },
    { session: 's', agent_id: 'toolu_2', agent_type: 'agy', capture: 'agy-import', host: 'agy', now: NOW }), agy: { content_sha256: 'a'.repeat(64), thinking_tokens: 0, num_turns: 1, model: 'm-high' } });
  fixRound(f, 'r1', at('11:30:00'));
  const { code, stdout, stderr } = await f.cli([]);
  assert.equal(code, 0, stderr);
  assert.deepEqual(rows(stdout), [
    `| ${at('10:00:00')} | claude | js-dev | build | T1 | m | default | 30 min | 2,000,000 | $2 | 1 |`,
    `| ${at('11:00:00')} | codex | codex | review | T1 | m | xhigh | 10 min | 1,000,000 | $1 | 1 |`,
    `| ${at('11:20:00')} | agy | agy | review | T1 | m | high | 5 min | 500,000 | $0.5 | 1 |`]);
});
