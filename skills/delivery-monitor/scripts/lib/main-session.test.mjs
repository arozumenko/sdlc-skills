import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMainDelta, recordMainSession, CHUNK } from './main-session.mjs';
import { ingestDispatch, readDispatches, reduce, snapshotFromTranscript } from './dispatches.mjs';
import { deliveryDir, runPath, sha256, whoAmI } from './paths.mjs';
import { writeBinding } from './history.mjs';
import { makeObservation } from './events.mjs';
import { taskCosts } from './task-costs.mjs';
import { budgetSummary } from './budget.mjs';
import { collect } from './calibrate.mjs';
import { spendReport } from './spend.mjs';
import { readDiagnostics } from './report.mjs';
import { main } from '../delivery.mjs';
import { installClaude, MARKER } from '../install-hooks.mjs';
import { handleSessionStop } from '../../hooks/dispatch-hook.mjs';
import { serializeTaskCosts } from '../../fixtures/task-costs-unbounded/scenario.mjs';

const HOOK = fileURLToPath(new URL('../../hooks/dispatch-hook.mjs', import.meta.url));
const NOW = Date.parse('2026-11-20T12:00:00Z');
const T0 = Date.parse('2026-11-20T09:00:00Z');
const at = (s) => new Date(T0 + s * 1000).toISOString();
const tmp = () => mkdtempSync(join(tmpdir(), 'dm-main-'));
const repoOf = () => { const r = tmp(); mkdirSync(deliveryDir(r), { recursive: true }); writeFileSync(join(deliveryDir(r), 'prices.json'), JSON.stringify({ as_of: '2026-11-01', models: { m: { input: 1, output: 2, cache_write: 3, cache_read: 0.1 } } })); return r; };
const A = (id, s, { input = 100, output = 10, ...extra } = {}) => ({ type: 'assistant', timestamp: at(s), uuid: `a-${id}-${s}`, message: { id, model: 'm', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: input, output_tokens: output } }, ...extra });
const U = (s, content, extra = {}) => ({ type: 'user', timestamp: at(s), uuid: `u-${s}`, message: { role: 'user', content }, ...extra });
const H = (s, text = 'please do it') => U(s, text, { origin: { kind: 'human' } });
const jsonl = (records) => records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';
const transcript = (records) => { const p = join(tmp(), 'sess.jsonl'); writeFileSync(p, jsonl(records)); return p; };
const grow = (p, records) => appendFileSync(p, jsonl(records));
const mainKeys = (repo) => [...reduce(readDispatches(repo)).entries()].filter(([k]) => k.includes(':main.'));
const pair = (a, b) => [at(a), at(b)];

test('two Stops on a growing transcript: reduce gives one key whose usage is the sum of both turns', () => {
  const repo = repoOf(), p = transcript([H(0), A('m1', 5, { input: 100, output: 10 })]);
  recordMainSession(repo, { session: 'S', transcriptPath: p, now: NOW });
  grow(p, [H(60), A('m2', 65, { input: 200, output: 20 })]);
  recordMainSession(repo, { session: 'S', transcriptPath: p, now: NOW + 1000 });
  const store = readDispatches(repo);
  assert.equal(store.snapshots.length, 2, 'one delta per Stop');
  const keys = mainKeys(repo);
  assert.equal(keys.length, 1);
  const [key, s] = keys[0];
  assert.equal(key, 'claude:S:main.unbound');
  assert.equal(s.agent_type, 'orchestrator');
  assert.deepEqual(s.usage.m, { input: 300, output: 30, cache_write: 0, cache_write_1h: 0, cache_read: 0 });
  assert.deepEqual(s.refs, { desc: [], msg: [], truncated: false });
  assert.deepEqual(s.follow_ups, []);
  assert.equal(s.branch, null);
});

test('no plan bound → key ends in main.unbound', () => {
  const repo = repoOf(), p = transcript([H(0), A('m1', 5)]);
  const { key } = recordMainSession(repo, { session: 'S', transcriptPath: p, now: NOW });
  assert.equal(key, 'claude:S:main.unbound');
  assert.deepEqual(mainKeys(repo).map(([k]) => k), [key]);
});

test('binding changes between Stops → two keys, each with its own turns', () => {
  const repo = repoOf(), p = transcript([H(0), A('m1', 5, { input: 100 })]);
  const first = recordMainSession(repo, { session: 'S', transcriptPath: p, now: NOW });
  const run = { run: 'camp/r1', status: 'open', version: 1, items: [] };
  mkdirSync(join(deliveryDir(repo), 'plans'), { recursive: true }); writeFileSync(runPath(repo, run.run), JSON.stringify(run));
  writeBinding(repo, 'claude', 'S', run.run, NOW);
  grow(p, [H(60), A('m2', 65, { input: 700 })]);
  const second = recordMainSession(repo, { session: 'S', transcriptPath: p, now: NOW + 1000 });
  assert.equal(first.key, 'claude:S:main.unbound');
  assert.equal(second.key, `claude:S:main.${sha256('camp/r1').slice(0, 8)}`);
  const keys = new Map(mainKeys(repo));
  assert.equal(keys.size, 2);
  assert.equal(keys.get(first.key).usage.m.input, 100);
  assert.equal(keys.get(second.key).usage.m.input, 700);
});

test('second call reads only appended bytes', () => {
  const p = transcript([H(0), A('m1', 5)]), size1 = statSync(p).size;
  const r1 = readMainDelta(p, {});
  assert.equal(r1.bytes, size1);
  grow(p, [H(60), A('m2', 65)]);
  const size2 = statSync(p).size, r2 = readMainDelta(p, r1.cursor);
  assert.equal(r2.bytes, size2 - size1);
  assert.deepEqual(Object.keys(r2.messages), ['m2']);
  assert.equal(r2.records, 2);
  assert.equal(readMainDelta(p, r2.cursor).bytes, 0, 'nothing appended, nothing read');
});

test('records that cross chunk boundaries, and a line longer than one chunk, are read whole', () => {
  const pad = 'x'.repeat(CHUNK * 2 + 17), recs = [H(0, pad)];
  for (let i = 1; i <= 400; i++) recs.push(A(`m${i}`, i, { input: i }));
  const p = transcript(recs), r = readMainDelta(p, {});
  assert.equal(r.records, 401);
  assert.equal(Object.keys(r.messages).length, 400);
  assert.equal(r.cursor.offset, statSync(p).size);
  assert.equal(Object.values(r.messages).reduce((n, m) => n + m.input, 0), (400 * 401) / 2);
});

test('human events become [prev, t] pairs; a meta, sidechain or tool-result user record is not human', () => {
  const p = transcript([
    H(0),                                                                         // first record: no earlier time → [0, 0]
    A('m1', 60),
    U(120, [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]),         // tool result: not human
    A('m2', 180),
    U(240, 'injected', { isMeta: true, origin: { kind: 'human' } }),              // meta: not human
    U(300, 'child brief', { isSidechain: true, origin: { kind: 'human' } }),      // sidechain: not human
    A('m3', 360),
    U(420, '<command-name>/model</command-name>'),                                 // slash command: human
    U(480, [{ type: 'text', text: '<bash-input>ls</bash-input>' }]),               // ! command: human
  ]);
  const r1 = readMainDelta(p, {});
  assert.deepEqual(r1.human, [pair(0, 0), pair(360, 420), pair(420, 480)]);
  grow(p, [H(1200)]);
  const r2 = readMainDelta(p, r1.cursor);
  assert.deepEqual(r2.human, [pair(480, 1200)], 'prev is carried in the cursor across Stops');
});

test('agent stretches split at gaps over 300 s and continue across Stops', () => {
  const p = transcript([A('a', 0), A('b', 100), A('c', 500), A('d', 700), A('side', 720, { isSidechain: true })]);
  const r1 = readMainDelta(p, {});
  assert.deepEqual(r1.agent, [pair(0, 100), pair(500, 700)], 'a sidechain record does not extend a stretch');
  grow(p, [A('e', 900), A('f', 1500)]);
  const r2 = readMainDelta(p, r1.cursor);
  assert.deepEqual(r2.agent, [pair(700, 900), pair(1500, 1500)], 'the open stretch continues from the last Stop');
  grow(p, [A('g', 2000)]);
  const r3 = readMainDelta(p, r2.cursor);
  assert.deepEqual(r3.agent, [pair(2000, 2000)], 'a gap over 300 s across Stops starts a new stretch, with no empty carry-over');
});

test('reduce joins a key\'s human and agent intervals across delta snapshots', () => {
  const repo = repoOf(), p = transcript([H(0), A('m1', 10), A('m2', 20)]);
  recordMainSession(repo, { session: 'S', transcriptPath: p, now: NOW });
  grow(p, [H(400), A('m3', 410)]);
  recordMainSession(repo, { session: 'S', transcriptPath: p, now: NOW + 1000 });
  const [[, s]] = mainKeys(repo);
  assert.deepEqual(s.human, [pair(0, 0), pair(20, 400)]);
  assert.deepEqual(s.agent, [pair(10, 20), pair(410, 410)]);
  // The same delta line written twice is one delta, not two.
  const file = join(deliveryDir(repo), `dispatches-${whoAmI(repo).slug}.jsonl`), lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  appendFileSync(file, `${lines[1]}\n`);
  const [[, again]] = mainKeys(repo);
  assert.deepEqual([again.human, again.agent], [s.human, s.agent]);
  // Intervals belong to main.* keys only.
  const sub = snapshotFromTranscript({ firstTs: at(0), records: 1, messages: {} }, { session: 'S', agent_id: 'abc', now: NOW });
  assert.throws(() => ingestDispatch(repo, { ...sub, human: [pair(0, 1)] }), /SCHEMA-INVALID/);
  assert.throws(() => ingestDispatch(repo, { ...sub, dispatch_key: 'claude:S:main.x', agent_id: 'main.x', agent: [pair(5, 1)] }), /SCHEMA-INVALID/, 'an interval must not end before it starts');
});

test('sidechain assistant records are not counted', () => {
  const r = readMainDelta(transcript([H(0), A('child', 5, { isSidechain: true }), A('own', 6)]), {});
  assert.deepEqual(Object.keys(r.messages), ['own']);
});

test('a malformed line is skipped and the cursor moves past it', () => {
  const p = transcript([A('m1', 0), '{"type":"assistant", not json', A('m2', 5)]);
  const r1 = readMainDelta(p, {});
  assert.deepEqual(Object.keys(r1.messages).sort(), ['m1', 'm2']);
  assert.equal(r1.cursor.skipped, 1);
  assert.equal(r1.cursor.offset, statSync(p).size);
  const r2 = readMainDelta(p, r1.cursor);
  assert.equal(r2.bytes, 0); assert.equal(r2.cursor.skipped, 1); assert.deepEqual(r2.messages, {});
  // A trailing line with no newline yet is a write in flight: it is left for the next Stop, not skipped.
  appendFileSync(p, JSON.stringify(A('m3', 9)).slice(0, 40));
  const r3 = readMainDelta(p, r2.cursor);
  assert.deepEqual(r3.messages, {}); assert.equal(r3.cursor.skipped, 1); assert.equal(r3.cursor.offset, r1.cursor.offset);
  writeFileSync(p, readFileSync(p, 'utf8').slice(0, r1.cursor.offset) + jsonl([A('m3', 9)]));
  assert.deepEqual(Object.keys(readMainDelta(p, r3.cursor).messages), ['m3']);
});

test('a main.* key changes no task cost, no budget verdict, no calibration input', async () => {
  const repo = repoOf(); execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  const io = { repo, now: NOW, env: { DELIVERY_NO_SYNC: '1', CLAUDE_CODE_SESSION_ID: '' }, stdout: { write() {} }, stderr: { write() {} } };
  const estimate = { unit: 'usd', low: 2, high: 3, tier: 'budgetary', proposed_by: 'test', proposed_at: '2026-11-01T00:00:00Z' };
  const plan = { campaign_id: 'camp', run_id: 'r1', version: 1, factory: 'feature-development', observation_start: '2026-11-01T00:00:00Z',
    source_epoch: { from: '2026-11-01T00:00:00Z', until: null, integration_ref: 'main' }, campaign: { ref: 'camp' }, mission_kind: 'group',
    missions: [{ ref: 'G1', sequence: 1, tasks: [{ ref: 'T1', role: 'js-dev', type: 'feature', estimate }, { ref: 'T2', role: 'js-dev', type: 'feature', estimate }] }] };
  writeFileSync(join(repo, 'plan.md'), `# p\n\`\`\`json delivery-plan\n${JSON.stringify(plan)}\n\`\`\`\n`);
  assert.equal(await main(['plan', 'register', '--from', 'plan.md', '--id', 'reg-1', '--no-calibrate', '--no-bind', '--created-at', '2026-11-01T00:00:00Z'], io), 0);
  const run = JSON.parse(readFileSync(runPath(repo, 'camp/r1'), 'utf8')), id = (ref) => run.items.find((i) => i.item_id && i.ref === ref).item_id;
  ingestDispatch(repo, snapshotFromTranscript({ firstTs: at(0), lastRecordAt: at(600), records: 2, complete: true, last_uuid: 'u', messages: { x: { model: 'm', input: 2e6 } } }, { session: 's', agent_id: 'r1', description: 'Implement T1', now: NOW }));
  const done = makeObservation({ user: null, host: 'cli', basis: 'observed', level: 'task', plan: 'camp/r1', item_id: id('T1'), ref: 'T1', event: 'done', at: at(3600), source: 'cli', source_record_id: 'done-T1', transition_id: `${id('T1')}/done/episode-1`, meta: { version: 1 } }, { now: NOW });
  appendFileSync(join(deliveryDir(repo), 'events-t.jsonl'), `${JSON.stringify(done)}\n`);
  const view = () => { const tc = taskCosts(repo); return { tc: serializeTaskCosts(tc), budget: budgetSummary(repo), calibration: collect(repo, { now: NOW }) }; };
  const before = view();
  assert.ok(before.tc.tasks.length >= 1, 'the fixture has a task cost to protect');
  // The orchestrator, bound to the plan, talks about T1 and T2 and spends far more than the sub-agent.
  writeBinding(repo, 'claude', 'S', 'camp/r1', NOW);
  const p = transcript([H(0, 'Implement T1 then T2 on branch task/t1'), A('big', 10, { input: 50e6, output: 1e6 })]);
  const { key } = recordMainSession(repo, { session: 'S', transcriptPath: p, now: NOW });
  assert.ok(spendReport(repo).keys.some((k) => k.dispatch_key === key && k.usd > 0), 'the main key is in the store and priced');
  assert.deepEqual(view(), before);
});

test('main-session privacy: no prompt, reply, folder, branch or e-mail from the transcript reaches the store, the cursor or the events', () => {
  const repo = repoOf(), M = 'PRIVACY-MARKER-7f3', extra = { cwd: `/Users/${M}-cwd/proj`, gitBranch: `${M}-branch`, userEmail: `${M}-mail@example.invalid` };
  const reply = (id, s) => { const a = A(id, s, extra); a.message.content = [{ type: 'text', text: `${M} assistant reply` }]; return a; };
  const p = transcript([{ ...H(0, `${M} user prompt on branch task/${M}`), ...extra }, reply('m1', 5)]);
  writeBinding(repo, 'claude', 'S', 'camp/r1', NOW);
  assert.ok(handleSessionStop({ session_id: 'S', transcript_path: p, cwd: repo }, { repo, now: NOW })?.wrote);
  grow(p, [{ ...H(60, `${M} second prompt`), ...extra }, reply('m2', 65)]);
  assert.ok(handleSessionStop({ session_id: 'S', transcript_path: p, cwd: repo }, { repo, now: NOW + 1000 })?.wrote);
  const dir = deliveryDir(repo), scanned = readdirSync(dir).filter((n) => /^(dispatches-.*\.jsonl|\.pending-main-.*\.json|events-.*\.jsonl|diagnostics-.*\.jsonl)$/.test(n));
  assert.ok(scanned.some((n) => n.startsWith('dispatches-')) && scanned.some((n) => n.startsWith('.pending-main-')), scanned.join(','));
  for (const n of scanned) { const body = readFileSync(join(dir, n), 'utf8'); assert.ok(!body.includes(M) && !body.includes('example.invalid'), `${n} holds transcript text`); }
});

test('the cursor persists through recordMainSession: a second Stop stores only the new message and human pair; a Stop with no new bytes stores nothing', () => {
  const repo = repoOf(), p = transcript([H(0), A('m1', 5, { input: 100 })]);
  recordMainSession(repo, { session: 'S', transcriptPath: p, now: NOW });
  grow(p, [H(60), A('m2', 65, { input: 700 })]);
  assert.equal(recordMainSession(repo, { session: 'S', transcriptPath: p, now: NOW + 1000 }).wrote, true);
  const snaps = readDispatches(repo).snapshots, second = snaps[1];
  assert.equal(snaps.length, 2);
  assert.equal(Object.keys(second.messages).length, 1, 'only the new message');
  assert.equal(Object.values(second.messages)[0].input, 700);
  assert.deepEqual(second.human, [pair(5, 60)], 'only the new human pair');
  const cursor = JSON.parse(readFileSync(join(deliveryDir(repo), `.pending-main-${sha256('S')}.json`), 'utf8'));
  assert.equal(cursor.offset, statSync(p).size);
  assert.equal(recordMainSession(repo, { session: 'S', transcriptPath: p, now: NOW + 2000 }).wrote, false);
  assert.equal(readDispatches(repo).snapshots.length, 2, 'no snapshot for a Stop with no new bytes');
});

test('main-key intervals: a reversed pair, a string that is not a date and a 3-element pair are refused', () => {
  const repo = repoOf();
  const snap = { ...snapshotFromTranscript({ firstTs: at(0), records: 1, messages: {} }, { session: 'S', agent_id: 'main.x', agent_type: 'orchestrator', now: NOW }), branch: null };
  assert.equal(ingestDispatch(repo, { ...snap, human: [pair(0, 1)], agent: [pair(0, 1)] }).result, 'ingested', 'the valid form is admitted');
  for (const bad of [[pair(5, 1)], [['not a date', at(1)]], [[at(0), at(1), at(2)]]]) {
    for (const f of ['human', 'agent']) assert.throws(() => ingestDispatch(repo, { ...snap, [f]: bad }), /SCHEMA-INVALID/, `${f} ${JSON.stringify(bad)}`);
  }
});

test('reduce joins a main key with more intervals than a call can take as arguments', () => {
  const n = 150_000, base = Date.parse(at(0)), iso = (ms) => new Date(ms).toISOString();
  const snap = { ...snapshotFromTranscript({ firstTs: at(0), records: 1, messages: {} }, { session: 'S', agent_id: 'main.x', agent_type: 'orchestrator', now: NOW }), branch: null };
  const agent = Array.from({ length: n }, (_, i) => [iso(base + i * 2000), iso(base + i * 2000 + 1000)]);
  const [[, s]] = [...reduce([{ ...snap, human: [], agent }]).entries()];
  assert.equal(s.agent.length, n);
});

test('installClaude wires Stop with --session-stop; --remove removes it', () => {
  const repo = tmp(), file = installClaude(repo, '.claude/skills/delivery-monitor', {});
  let s = JSON.parse(readFileSync(file, 'utf8'));
  const ours = (s.hooks.Stop ?? []).filter((e) => e[MARKER]);
  assert.equal(ours.length, 1);
  assert.match(ours[0].hooks[0].command, /hooks\/dispatch-hook\.mjs" --session-stop$/);
  assert.notEqual(ours[0].hooks[0].async, true);
  installClaude(repo, '.claude/skills/delivery-monitor', {}); s = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(s.hooks.Stop.length, 1, 'idempotent');
  installClaude(repo, '.claude/skills/delivery-monitor', { remove: true }); s = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(s.hooks?.Stop, undefined);
});

test('the Stop hook never fails the host: a capture failure is a main-session-capture-failed diagnostic', () => {
  const repo = repoOf();
  assert.equal(handleSessionStop({ session_id: 'S', transcript_path: join(repo, 'missing.jsonl'), cwd: repo }, { repo, now: NOW }), null);
  assert.equal(readDiagnostics(repo)['main-session-capture-failed'], 1);
  assert.equal(readDiagnostics(repo).malformed, 0);
});

test('a busy lock released within the retry window: the main session is recorded and no diagnostic is written', () => {
  const repo = repoOf(), p = transcript([H(0), A('m1', 5)]), lock = join(deliveryDir(repo), '.lock');
  mkdirSync(lock);
  let waits = 0;
  const r = handleSessionStop({ session_id: 'S', transcript_path: p, cwd: repo }, { repo, now: NOW, lockRetry: { sleep: () => { if (++waits === 2) rmSync(lock, { recursive: true }); } } });
  assert.equal(r?.wrote, true); assert.equal(waits, 2);
  assert.deepEqual(mainKeys(repo).map(([k]) => k), ['claude:S:main.unbound']);
  assert.equal(readDiagnostics(repo)['main-session-capture-failed'] ?? 0, 0);
});

test('a lock held through every retry: one main-session-capture-failed diagnostic, and the turn is read again at the next Stop', () => {
  const repo = repoOf(), p = transcript([H(0), A('m1', 5)]), lock = join(deliveryDir(repo), '.lock');
  mkdirSync(lock);
  let waits = 0;
  assert.equal(handleSessionStop({ session_id: 'S', transcript_path: p, cwd: repo }, { repo, now: NOW, lockRetry: { sleep: () => { waits++; } } }), null);
  assert.equal(waits, 5); assert.equal(readDiagnostics(repo)['main-session-capture-failed'], 1);
  rmSync(lock, { recursive: true });
  assert.equal(handleSessionStop({ session_id: 'S', transcript_path: p, cwd: repo }, { repo, now: NOW + 1000 })?.wrote, true);
  assert.deepEqual(mainKeys(repo).map(([k]) => k), ['claude:S:main.unbound']);
});

test('dispatch-hook.mjs --session-stop records the main session, prints nothing and exits 0', () => {
  const repo = repoOf(), p = transcript([H(0), A('m1', 5)]);
  const r = spawnSync('node', [HOOK, '--session-stop'], { input: JSON.stringify({ session_id: 'S', transcript_path: p, cwd: repo, hook_event_name: 'Stop' }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: repo, DELIVERY_NO_SYNC: '' } });
  assert.equal(r.status, 0); assert.equal(r.stdout, '');
  assert.deepEqual(mainKeys(repo).map(([k]) => k), ['claude:S:main.unbound']);
});

test('a lost cursor replays the transcript under the new plan key, and each message and human event still counts once', () => {
  const repo = repoOf(), p = transcript([H(0), A('m1', 5, { input: 100 })]);
  const first = recordMainSession(repo, { session: 'S', transcriptPath: p, now: NOW });
  rmSync(join(deliveryDir(repo), `.pending-main-${sha256('S')}.json`));
  const run = { run: 'camp/r1', status: 'open', version: 1, items: [] };
  mkdirSync(join(deliveryDir(repo), 'plans'), { recursive: true }); writeFileSync(runPath(repo, run.run), JSON.stringify(run));
  writeBinding(repo, 'claude', 'S', run.run, NOW);
  grow(p, [H(60), A('m2', 65, { input: 700 })]);
  const second = recordMainSession(repo, { session: 'S', transcriptPath: p, now: NOW + 1000 });
  const keys = new Map(mainKeys(repo));
  assert.equal(keys.get(first.key).usage.m.input, 100);
  assert.equal(keys.get(second.key).usage.m.input, 700);
  assert.deepEqual(keys.get(second.key).human, [pair(5, 60)]);
});

test('a transcript line that cannot be read leaves an incomplete-transcript diagnostic, once per new skip', () => {
  const repo = repoOf(), p = transcript([H(0), '{"type":"assistant",', A('m1', 5)]);
  handleSessionStop({ session_id: 'S', transcript_path: p, cwd: repo }, { repo, now: NOW });
  assert.equal(readDiagnostics(repo)['incomplete-transcript'], 1);
  grow(p, [H(60), A('m2', 65)]);
  handleSessionStop({ session_id: 'S', transcript_path: p, cwd: repo }, { repo, now: NOW + 1000 });
  assert.equal(readDiagnostics(repo)['incomplete-transcript'], 1, 'no new skip, no new diagnostic');
});
