// The warnings of a step over its limit, through the real hook processes: told once, never a refusal, never instead of one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { saveRun } from '../scripts/lib/plan.mjs';
import { makeRoster } from '../scripts/lib/roster.mjs';
import { deliveryDir, sessionPath, sha256 } from '../scripts/lib/paths.mjs';
import { resolveObservations } from '../scripts/lib/events.mjs';

const at = (n) => fileURLToPath(new URL(n, import.meta.url)), R = 'c/r';
const put = (p, x) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, typeof x === 'string' ? x : JSON.stringify(x)); };
/** A project with a price for the model `test` (USD 1 per million output tokens); `plan`: session `s` is on a plan with task T, up to USD 3. */
function project(t, { plan = false, profile = {} } = {}) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'dm-step-budget-'))), d = deliveryDir(repo); t.after(() => { try { chmodSync(d, 0o755); } catch { /* not made */ } rmSync(repo, { recursive: true, force: true }); });
  put(join(repo, '.claude/agents/js-dev/AGENT.md'), 'role'); put(join(d, 'profile.json'), profile); put(join(d, 'prices.json'), { models: { test: { input: 0, output: 1, cache_write: 0, cache_read: 0 } } });
  const f = { repo, d };
  if (plan) { f.onPlan = (run, session = 's') => { saveRun(repo, { run, campaign_id: run.split('/')[0], run_id: run.split('/')[1], status: 'open', version: 1, observation_start: '2026-11-01T00:00:00Z', roster: makeRoster(repo, ['feature-development']),
      items: [{ item_id: `${run}/campaign`, ref: 'C', level: 'campaign' }, { item_id: `${run}/task-T`, ref: 'T', level: 'task', estimate: { unit: 'usd', low: 2, high: 3, tier: 'budgetary', proposed_by: 't', proposed_at: '2026-11-01T00:00:00Z' } }] }); put(sessionPath(repo, 'claude', session), { plan: run }); }; f.onPlan(R); }
  return f;
}
const line = (usd, id, model = 'test', time = '2026-12-20T10:01:00Z') => `${JSON.stringify({ type: 'assistant', timestamp: time, message: { id, model, content: 'x', usage: { output_tokens: Math.round(usd * 1e6) } } })}\n`;
/** An agent's transcript; `spend` adds cost to it. */
function agent(f, id, { text = 'look around', session = 's', role = 'js-dev' } = {}) {
  const parent = join(f.repo, 'tr', `${session}.jsonl`), path = join(f.repo, 'tr', session, 'subagents', `agent-${id}.jsonl`); if (!existsSync(parent)) put(parent, '');
  put(path, `${JSON.stringify({ type: 'user', timestamp: '2026-12-20T10:00:00Z', message: { content: text } })}\n`); put(path.replace('.jsonl', '.meta.json'), { description: text, agentType: role, toolUseId: `t-${id}` });
  let n = 0; const base = { session_id: session, agent_id: id, agent_type: role, transcript_path: parent, cwd: f.repo };
  return { path, spend: (usd, model) => appendFileSync(path, line(usd, `${id}-${n++}`, model)), call: { ...base, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }, stop: { ...base, hook_event_name: 'SubagentStop', agent_transcript_path: path } };
}
const launch = (f, text = 'look around', session = 's') => ({ session_id: session, cwd: f.repo, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 'n', tool_input: { description: text, prompt: text, subagent_type: 'js-dev' } });
const env = (f) => ({ ...process.env, CLAUDE_PROJECT_DIR: f.repo });
const parse = (s) => (s.trim() ? JSON.parse(s) : {});
function hook(f, file, args, payload) { const r = spawnSync(process.execPath, [at(file), ...args], { input: JSON.stringify(payload), encoding: 'utf8', env: env(f) }); assert.equal(r.status, 0); assert.equal(r.stderr, ''); return parse(r.stdout); }
const pre = (f, payload) => hook(f, './budget-hook.mjs', [], payload), stop = (f, a) => hook(f, './dispatch-hook.mjs', ['--stop'], a.stop);
/** One turn of the main session that costs `usd`; returns the line for the user. */
function turn(f, usd = 0, { session = 's', id = `m${Math.random()}` } = {}) { const p = join(f.repo, 'tr', `${session}.jsonl`); mkdirSync(dirname(p), { recursive: true }); appendFileSync(p, usd ? line(usd, id) : ''); return hook(f, './dispatch-hook.mjs', ['--session-stop'], { session_id: session, transcript_path: p, cwd: f.repo, hook_event_name: 'Stop' }).systemMessage; }
const context = (r) => r.hookSpecificOutput?.additionalContext, denied = (r) => r.hookSpecificOutput?.permissionDecision === 'deny';
const status = (f, args = []) => spawnSync(process.execPath, [at('../scripts/delivery.mjs'), 'status', ...args], { cwd: f.repo, encoding: 'utf8', env: env(f) }).stdout.split('\n').filter((l) => l.startsWith('NOTICE'));
const kinds = (f) => (existsSync(f.d) ? readdirSync(f.d) : []).filter((n) => n.startsWith('diagnostics-')).flatMap((n) => readFileSync(join(f.d, n), 'utf8').trim().split('\n')).map((l) => JSON.parse(l).kind);
const notices = (f) => readdirSync(f.d).filter((n) => /^\.pending-notice-.*\.json$/.test(n));

test('an agent with no plan: warned once over USD 10, never refused; the session and the user hear it once', (t) => {
  const f = project(t), a = agent(f, 'a1'); a.spend(9); assert.deepEqual(pre(f, a.call), {});
  a.spend(2); const r = pre(f, a.call); assert.equal(denied(r), false); assert.match(context(r), /js-dev agent a1: this run cost USD 11\.00, limit USD 10\.00.*work goes on/is);
  a.spend(50); assert.deepEqual(pre(f, a.call), {}); assert.deepEqual(stop(f, a), {});
  assert.match(context(pre(f, launch(f))), /agent a1: this run cost USD 11\.00/); assert.deepEqual(pre(f, launch(f)), {});
  assert.match(turn(f, 1), /agent a1: this run cost USD 11\.00/); assert.equal(turn(f, 1), undefined); assert.deepEqual(status(f), []);
});
test('an agent that crosses in its last call, and one resumed under the same or a new session', (t) => {
  const f = project(t), a = agent(f, 'a1'); a.spend(12); assert.deepEqual(stop(f, a), {}); assert.match(turn(f), /USD 12\.00/);
  a.spend(12); assert.deepEqual(pre(f, a.call), {}); stop(f, a); assert.equal(turn(f), undefined);
  const again = agent(f, 'a1', { session: 'z' }); again.spend(40); assert.deepEqual(pre(f, again.call), {}); stop(f, again); assert.equal(turn(f, 0, { session: 'z' }), undefined); assert.equal(notices(f).length, 1);
});
test('a session that never gets another turn: status shows the notice', (t) => {
  const f = project(t), a = agent(f, 'a1'); a.spend(12); stop(f, a);
  assert.deepEqual(status(f), ['NOTICE not shown to anyone yet: js-dev agent a1: this run cost USD 12.00, limit USD 10.00']); turn(f); assert.deepEqual(status(f), []);
});
test('a planned task between 1x and 3x: one notice for all its runs together, no default limit', (t) => {
  const f = project(t, { plan: true, profile: { budgetDefaultUsd: 0.5 } }), a = agent(f, 'a1', { text: 'Build T' }), b = agent(f, 'b1', { text: 'Build T' });
  a.spend(2); assert.deepEqual(pre(f, a.call), {}); b.spend(2); assert.deepEqual(pre(f, b.call), {}); stop(f, a); stop(f, b); // only together over 3
  assert.match(turn(f), /^[^]*task T of c\/r: all its runs together cost USD 4\.00, planned up to USD 3\.00/); assert.equal(notices(f).length, 1);
  const c = agent(f, 'c1', { text: 'Build T' }); c.spend(1); assert.deepEqual(pre(f, c.call), {});
});
test('a running task that passes its range tells the agent once', (t) => {
  const f = project(t, { plan: true }), a = agent(f, 'a1', { text: 'Build T' }); a.spend(2); assert.deepEqual(pre(f, a.call), {}); a.spend(2);
  assert.match(context(pre(f, a.call)), /task T of c\/r/); a.spend(1); assert.deepEqual(pre(f, a.call), {});
});
test('over 3x: refused as before and at once, with custom multipliers too; the stop makes the notice', (t) => {
  for (const [profile, usd] of [[{}, 9.5], [{ budgetSoftMultiplier: 0.5, budgetHardMultiplier: 1 }, 3.5]]) {
    const f = project(t, { plan: true, profile }), a = agent(f, 'a1', { text: 'Build T' }); a.spend(usd);
    const r = pre(f, a.call); assert.equal(denied(r), true); assert.equal(context(r), undefined); assert.deepEqual(notices(f), []);
    assert.equal(denied(pre(f, launch(f, 'Build T'))), false, 'nothing of it is recorded yet'); stop(f, a); assert.equal(denied(pre(f, launch(f, 'Build T'))), true); assert.match(turn(f), /task T of c\/r/);
  }
});
test('a crossing recorded elsewhere, with no notice here: status names the task, and the next allowed launch makes the notice', (t) => {
  const f = project(t, { plan: true }), a = agent(f, 'a1', { text: 'Build T' }); a.spend(4); stop(f, a);
  for (const n of readdirSync(f.d).filter((x) => x.startsWith('.pending-notice'))) rmSync(join(f.d, n)); // another computer, or 0.3.11
  assert.equal(resolveObservations(f.repo).active.filter((o) => o.event === 'budget_exceeded').length, 1); assert.deepEqual(status(f), ['NOTICE c/r: T went over the planned range; no notice was made on this computer']);
  assert.match(context(pre(f, launch(f, 'Build T'))), /task T of c\/r/); assert.deepEqual(status(f), []);
});
test('the main session: one notice per segment over USD 250, across turns and plans', (t) => {
  const f = project(t, { plan: true }); assert.equal(turn(f, 140), undefined); f.onPlan('c/q'); assert.equal(turn(f, 120), undefined, 'another segment');
  f.onPlan(R); assert.match(turn(f, 120), /main session, on plan c\/r: cost USD 260\.00, limit USD 250\.00/); assert.equal(turn(f, 300), undefined);
  f.onPlan('c/q'); assert.match(turn(f, 140), /on plan c\/q: cost USD 260\.00/);
});
test('the main session: a message that spans two turns counts once, and the first turn after an update starts from the stored steps', (t) => {
  const f = project(t); assert.equal(turn(f, 100, { id: 'same' }), undefined); assert.equal(turn(f, 130, { id: 'same' }), undefined);
  const cursor = join(f.d, `.pending-main-${sha256('s')}.json`), { segments, ...old } = JSON.parse(readFileSync(cursor, 'utf8')); assert.ok(segments); put(cursor, old); // as 0.3.11 leaves it
  assert.equal(turn(f, 119), undefined); assert.match(turn(f, 2), /cost USD 251\.00/);
});
test('a model without a price: the known part is a minimum, and what cannot be compared is said', (t) => {
  const f = project(t), a = agent(f, 'a1'), b = agent(f, 'b1'); a.spend(12); a.spend(1, 'new'); assert.match(context(pre(f, a.call)), /at least USD 12\.00 \(a model has no price\)/);
  b.spend(2); b.spend(1, 'new'); assert.deepEqual(pre(f, b.call), {}); stop(f, b); assert.match(turn(f), /agent a1/);
  assert.deepEqual(status(f), ['NOTICE cannot be compared with its limit: js-dev agent b1: this run cost at least USD 2.00 (a model has no price), limit USD 10.00']);
});
test('parallel launches and turns tell each listener once', async (t) => {
  const f = project(t), a = agent(f, 'a1'); a.spend(12); stop(f, a);
  const start = (file, args, payload) => new Promise((done) => { let out = ''; const p = spawn(process.execPath, [at(file), ...args], { env: env(f) }); p.stdout.on('data', (d) => { out += d; }); p.on('close', () => done(parse(out))); p.stdin.end(JSON.stringify(payload)); });
  const main = ['./dispatch-hook.mjs', ['--session-stop'], { session_id: 's', transcript_path: join(f.repo, 'tr', 's.jsonl'), cwd: f.repo }], next = ['./budget-hook.mjs', [], launch(f)];
  const all = await Promise.all([next, next, main, main].map((x) => start(...x)));
  assert.equal(all.filter(context).length, 1); assert.equal(all.filter((r) => r.systemMessage).length, 1);
});
test('a plan-link message stays whole beside a notice, and a plan-link refusal stays alone', (t) => {
  for (const mode of ['warn', 'require']) {
    const f = project(t, { plan: true, profile: { planLink: mode } }); const plain = pre(f, launch(f, 'x', 'z')), a = agent(f, 'a1', { session: 'z' }); a.spend(12); stop(f, a);
    const r = pre(f, launch(f, 'x', 'z')); if (mode === 'require') { assert.deepEqual(r, plain); assert.equal(denied(r), true); } else { assert.ok(context(r).startsWith(context(plain))); assert.match(context(r), /agent a1/); }
  }
});
test('stepBudget off: no notice, and the record and the refusal stay', (t) => {
  const f = project(t, { plan: true, profile: { stepBudget: 'off' } }), a = agent(f, 'a1'), b = agent(f, 'b1', { text: 'Build T' }); a.spend(20); b.spend(4);
  assert.deepEqual([pre(f, a.call), pre(f, b.call)], [{}, {}]); stop(f, a); assert.equal(turn(f, 300), undefined); assert.deepEqual([notices(f), status(f)], [[], []]);
  assert.equal(resolveObservations(f.repo).active.filter((o) => o.event === 'budget_exceeded').length, 1); b.spend(6); assert.equal(denied(pre(f, b.call)), true);
});
test('trouble in the notice part never takes away a refusal, and leaves one line', (t) => {
  for (const profile of [{ stepBudget: 'loud' }, { budgetDefaultUsd: 0, budgetSessionUsd: 0 }]) {
    const f = project(t, { plan: true, profile }), a = agent(f, 'a1', { text: 'Build T' }), b = agent(f, 'b1'); a.spend(10); b.spend(20);
    assert.equal(denied(pre(f, a.call)), true); assert.deepEqual([pre(f, b.call), pre(f, b.call)], [{}, {}]); assert.deepEqual(kinds(f), ['notice-failed']);
  }
  const f = project(t, { plan: true }), a = agent(f, 'a1', { text: 'Build T' }), b = agent(f, 'b1'); a.spend(10); b.spend(20); put(join(f.d, `.pending-step-${sha256('claude:s:b1')}.json`), '{"cut');
  assert.match(context(pre(f, b.call)), /agent b1/); assert.equal(denied(pre(f, a.call)), true); const c = agent(f, 'c1'); c.spend(20); chmodSync(f.d, 0o555); assert.equal(denied(pre(f, c.call)), false); stop(f, c); // a folder that cannot be written: no crash, no refusal
});
test('a planned task whose plan file cannot be read at the stop is not compared with the default limit', (t) => {
  for (const damage of ['{"cut', '{}', '{"status":"open"}']) {
    const f = project(t, { plan: true }), a = agent(f, 'a1', { text: 'Build T' }); a.spend(12);
    writeFileSync(join(f.d, 'plans', readdirSync(join(f.d, 'plans'))[0]), damage); assert.equal(context(pre(f, a.call)), undefined, damage); stop(f, a); assert.deepEqual(notices(f), [], damage);
  }
  const f = project(t, { plan: true }), b = agent(f, 'b1', { session: 'free' }); b.spend(12); writeFileSync(join(f.d, 'plans', readdirSync(join(f.d, 'plans'))[0]), '{}'); stop(f, b); assert.equal(notices(f).length, 1, 'a session on no plan has the default limit whatever a plan file looks like');
});
test('the main session: a replaced transcript is not counted twice, and a damaged total is rebuilt', (t) => {
  const f = project(t), p = join(f.repo, 'tr', 's.jsonl'); for (const id of ['x', 'y', 'z']) assert.equal(turn(f, 60, { id }), undefined);
  const text = readFileSync(p, 'utf8'); writeFileSync(`${p}.new`, text); renameSync(`${p}.new`, p); assert.equal(turn(f), undefined); assert.equal(turn(f, 60, { id: 'w' }), undefined);
  const file = join(f.d, `.pending-main-${sha256('s')}.json`), saved = JSON.parse(readFileSync(file, 'utf8'));
  for (const usage of [null, 'x', { test: null }]) { put(file, { ...JSON.parse(readFileSync(file, 'utf8')), segments: { 'main.unbound': { usage, last: null } } }); assert.equal(turn(f, 1), undefined); }
  const half = JSON.parse(readFileSync(file, 'utf8')); half.segments['main.unbound'].usage = {}; put(file, half);
  assert.ok(JSON.parse(readFileSync(file, 'utf8')).offset > saved.offset, 'the reader moved on'); assert.match(turn(f, 8), /cost USD 251\.00/); assert.deepEqual(kinds(f), []);
});
test('a damaged notice does not swallow a good one', (t) => {
  const f = project(t), a = agent(f, 'a1'); a.spend(12); stop(f, a);
  put(join(f.d, '.pending-notice-0.json'), { id: 'run:zz', kind: 'run', session: 's', at: '2026-12-23T00:00:00Z', cost_usd: null, limit_usd: 10 });
  put(join(f.d, '.pending-notice-1.json'), { id: 'task:x', kind: 'task', session: 's', at: '2026-12-23T00:00:00Z', run: 'c/r', ref: 'T', cost_usd: 4, limit_usd: 3, high_usd: '3' }); assert.equal(status(f).length, 1); assert.match(turn(f), /agent a1/);
});
test('a run or segment that could not be compared and then crosses is no longer called incomparable', (t) => {
  const f = project(t), a = agent(f, 'a1'); appendFileSync(join(f.repo, 'tr', 's.jsonl'), line(1, 'n', 'new')); assert.equal(turn(f, 200), undefined); a.spend(2); a.spend(1, 'new'); stop(f, a); assert.equal(status(f).length, 2);
  a.spend(10); stop(f, a); assert.match(turn(f, 60), /at least USD 260\.00/); assert.deepEqual(status(f), []);
});
test('status --plan shows the notices of that plan only', (t) => {
  const f = project(t, { plan: true }), a = agent(f, 'a1', { text: 'Build T' }), b = agent(f, 'b1'); a.spend(4); b.spend(12); stop(f, a); stop(f, b); assert.equal(status(f).length, 2);
  assert.equal(status(f, ['--plan', R]).length, 1); assert.match(status(f, ['--plan', R])[0], /task T/);
});
test('a notice cut short is made again, by whoever finds the step over its limit next', (t) => {
  const f = project(t, { plan: true }), a = agent(f, 'a1', { text: 'Build T' }), b = agent(f, 'b1'); a.spend(4); b.spend(12); stop(f, a); stop(f, b);
  for (const n of notices(f)) writeFileSync(join(f.d, n), '{"v":1,"id"'); assert.match(status(f).join(), /T went over the planned range/);
  stop(f, a); stop(f, b); const said = turn(f); assert.match(said, /task T/); assert.match(said, /agent b1/); assert.deepEqual(status(f), []);
});
test('an agent is told once, also when its notice is damaged and made again', (t) => {
  const f = project(t), a = agent(f, 'a1'); a.spend(12); assert.ok(context(pre(f, a.call)));
  writeFileSync(join(f.d, notices(f)[0]), '{'); assert.deepEqual(pre(f, a.call), {}); assert.match(turn(f), /agent a1/);
});
