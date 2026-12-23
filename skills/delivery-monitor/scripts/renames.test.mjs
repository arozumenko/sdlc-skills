// A task renamed by any number of re-cuts keeps what was recorded under its earlier ids. Each step is a real `plan register`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from './delivery.mjs';
import { collectSamples } from './lib/calibrate.mjs';
import { snapshotFromTranscript } from './lib/dispatches.mjs';
import { makeObservation, resolveObservations } from './lib/events.mjs';
import { resolvedUnderCurrentIds } from './lib/renames.mjs';
import { selectOccurrences } from './lib/timeline.mjs';
import { deliveryDir, runPath } from './lib/paths.mjs';

const NOW = Date.parse('2026-11-18T12:00:00Z'), RUN = 'sec/run-1';
const T = '2026-11-02T10:00:00.000Z', END = '2026-11-02T10:10:00.000Z', DONE = '2026-11-03T10:00:00.000Z', RECUT = Date.parse('2026-11-04T10:00:00Z');
const USD = 7, usage = { m: { input: USD * 1e6 } };
const id = (ref) => `${RUN}/task-${ref.toLowerCase()}`;

async function project(t) {
  const repo = mkdtempSync(join(tmpdir(), 'dm-ren-')); t.after(() => rmSync(repo, { recursive: true, force: true }));
  for (const a of [['init', '-q', '-b', 'main'], ['config', 'user.email', 't@x'], ['config', 'user.name', 'Tester']]) execFileSync('git', a, { cwd: repo });
  mkdirSync(deliveryDir(repo), { recursive: true });
  writeFileSync(join(deliveryDir(repo), 'prices.json'), JSON.stringify({ as_of: '2026-11-01', models: { m: { input: 1, output: 2, cache_write: 3, cache_read: 0.1 } } }));
  const cli = async (args, now = NOW) => {
    let out = '', err = '';
    const code = await main(args, { repo, now, env: { CLAUDE_CODE_SESSION_ID: '' }, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
    assert.equal(code, 0, err); return out;
  };
  let version = 0;
  /** Registers the next version of the plan with one task, `ref`, renamed from `from`. */
  const register = async (ref, from, others = [], estimate = null) => {
    version++;
    const plan = { campaign_id: 'sec', run_id: 'run-1', version, factory: 'feature-development', observation_start: '2026-11-01T00:00:00Z', source_epoch: { from: '2026-11-01T00:00:00Z', until: null, integration_ref: 'main' },
      campaign: { ref: 'sec' }, mission_kind: 'group', missions: [{ ref: 'G1', sequence: 1, tasks: [ref, ...others].map((x) => ({ ref: x, ...(estimate ? { estimate } : {}) })) }], ...(from ? { supersedes: { run: RUN, item_map: { [id(from)]: id(ref) } } } : {}) };
    writeFileSync(join(repo, 'plan.md'), `\`\`\`json delivery-plan\n${JSON.stringify(plan)}\n\`\`\`\n`);
    return cli(['plan', 'register', '--from', 'plan.md', '--id', `reg-${version}`, '--no-calibrate', '--no-bind', ...(version > 1 ? ['--at', new Date(RECUT + version * 60_000).toISOString()] : ['--created-at', '2026-11-01T00:00:00Z'])], RECUT + version * 60_000);
  };
  /** A $7 dispatch and a done event, both recorded under the id `ref` has now. */
  const work = (ref, { at = T, end = END, doneAt = DONE } = {}) => {
    const one = { plan: RUN, item_id: id(ref), ref, level: 'task', user: null, basis: 'observed' };
    const hook = { ...one, host: 'claude', source: 'hook', source_record_id: 'claude:s:a', agentId: 'a' }, meta = { stage: 'build', version: 1 };
    const obs = [
      { ...hook, event: 'dispatched', at, transition_id: `${id(ref)}/dispatched/a`, meta },
      { ...hook, event: 'dispatch_ended', at: end, transition_id: `${id(ref)}/dispatch_ended/a`, meta: { ...meta, agent: { turns: 10, usage, cost_usd: USD, split: 1 } } },
      { ...one, host: 'cli', source: 'cli', source_record_id: 'done-1', event: 'done', at: doneAt, transition_id: `${id(ref)}/done/episode-1`, meta: { version: 1 } },
    ];
    writeFileSync(join(deliveryDir(repo), 'events-w.jsonl'), obs.map((o) => JSON.stringify(makeObservation(o, { now: NOW }))).join('\n') + '\n');
    writeFileSync(join(deliveryDir(repo), 'dispatches-t.jsonl'), JSON.stringify(snapshotFromTranscript({ firstTs: at, lastRecordAt: end, records: 2, complete: true, last_uuid: 'u', messages: { x: { model: 'm', input: USD * 1e6 } } }, { session: 's', agent_id: 'a', description: ref, now: NOW })) + '\n');
  };
  const row = async (ref) => {
    const doc = JSON.parse(await cli(['report', '--json']));
    const it = doc.plans[0].items.find((i) => i.ref === ref);
    return { state: it.state, done_at: it.done_at, cost_usd: it.cost_usd };
  };
  const refs = async () => JSON.parse(await cli(['report', '--json'])).plans[0].items.filter((i) => i.level === 'task').map((i) => `${i.ref}:${i.state}`);
  return { repo, cli, register, work, row, refs };
}
const KEPT = { state: 'done', done_at: DONE, cost_usd: USD };

test('without a rename the task is done and costs $7', async (t) => {
  const p = await project(t); await p.register('A'); p.work('A');
  assert.deepEqual(await p.row('A'), KEPT);
});
for (const [name, refs] of [['one rename', ['A', 'B']], ['two renames', ['A', 'B', 'C']], ['three renames', ['A', 'B', 'C', 'D']], ['a rename and back', ['A', 'B', 'A']]]) {
  test(`${name}: work and done recorded before it stay with the task`, async (t) => {
    const p = await project(t); await p.register(refs[0]); p.work(refs[0]);
    for (let i = 1; i < refs.length; i++) await p.register(refs[i], refs[i - 1]);
    assert.deepEqual(await p.row(refs.at(-1)), KEPT);
  });
}
test('work recorded between two renames stays with the task', async (t) => {
  const p = await project(t); await p.register('A'); await p.register('B', 'A'); p.work('B'); await p.register('C', 'B');
  assert.deepEqual(await p.row('C'), KEPT);
});
test('a plan without a dollar estimate keeps its map too', async (t) => {
  const p = await project(t); await p.register('A'); await p.register('B', 'A'); await p.register('C', 'B');
  assert.deepEqual(JSON.parse(readFileSync(runPath(p.repo, RUN), 'utf8')).budget_item_map, { [id('A')]: id('C'), [id('B')]: id('C') });
});
test('calibration learns from the task after two renames', async (t) => {
  const p = await project(t); await p.register('A'); p.work('A'); await p.register('B', 'A'); await p.register('C', 'B');
  assert.deepEqual(collectSamples(p.repo, { now: NOW }).map((x) => ({ ref: x.ref, cost_usd: x.cost_usd, done_at: x.done_at })), [{ ref: 'C', cost_usd: USD, done_at: DONE }]);
});
test('a task renamed, finished, and renamed back is done under its first id', async (t) => {
  const p = await project(t); await p.register('A'); await p.register('B', 'A');
  const at = new Date(RECUT + 150_000).toISOString(), doneAt = new Date(RECUT + 170_000).toISOString();
  p.work('B', { at, end: new Date(RECUT + 160_000).toISOString(), doneAt }); await p.register('A', 'B');
  assert.deepEqual(await p.row('A'), { state: 'done', done_at: doneAt, cost_usd: USD });
});
test('a rename leaves one row, not a second open task under the old id', async (t) => {
  const p = await project(t); await p.register('A'); await p.register('B', 'A');
  assert.deepEqual(await p.refs(), ['B:planned']);
});
test('a new task may not take the earlier id of a renamed one', async (t) => {
  const p = await project(t); await p.register('A'); p.work('A'); await p.register('B', 'A');
  await assert.rejects(p.register('B', null, ['A']), /earlier id of/);
  assert.deepEqual(await p.row('B'), KEPT);
});
test('a task may not be renamed to the earlier id of another task', async (t) => {
  const p = await project(t); await p.register('A', null, ['X']); p.work('A'); await p.register('B', 'A', ['X']);
  await assert.rejects(p.register('A', 'X', ['B']), /earlier id of/);
  assert.deepEqual(await p.row('B'), KEPT);
});
test('a finished task that leaves the plan after a rename is not cancelled', async (t) => {
  const p = await project(t); await p.register('A', null, ['X']); p.work('A'); await p.register('B', 'A', ['X']);
  await p.register('X');
  const ledger = readdirSync(deliveryDir(p.repo)).filter((f) => f.startsWith('events-')).map((f) => readFileSync(join(deliveryDir(p.repo), f), 'utf8')).join('');
  assert.doesNotMatch(ledger, /"event":"cancelled"/);
});
test('done recorded before a rename cannot be recorded again under the new id', async (t) => {
  const p = await project(t); await p.register('A'); p.work('A'); await p.register('B', 'A');
  await assert.rejects(p.cli(['event', 'B', 'done', '--id', 'done-2']), /CONFLICT/);
});
test('a cancellation by hand stays with the task after a rename', async (t) => {
  const p = await project(t); await p.register('A');
  await p.cli(['event', 'A', 'cancelled', '--id', 'c1', '--at', '2026-11-03T10:00:00Z']); await p.register('B', 'A');
  assert.equal((await p.row('B')).state, 'cancelled');
  await assert.rejects(p.cli(['event', 'B', 'done', '--id', 'd1']), /INVALID-TRANSITION/);
});
test('a report that ends before a rename keeps the estimate of that time', async (t) => {
  const estimate = { unit: 'h', low: 1, high: 3, tier: 'budgetary', proposed_by: 'lead', proposed_at: '2026-11-01T00:00:00Z', accepted_by: 'owner', accepted_at: '2026-11-01T01:00:00Z' };
  const p = await project(t); await p.register('A', null, [], estimate); p.work('A');
  const before = async () => { const d = JSON.parse(await p.cli(['report', '--json', '--until', '2026-11-04T00:00:00Z'])).plans[0]; return { items: d.items, metrics: d.metrics }; };
  const was = await before(); assert.match(JSON.stringify(was.metrics.estimate_rows), /"high":3/);
  await p.register('B', 'A', [], estimate);
  assert.deepEqual(await before(), was);
});
test('a cancellation an older version wrote for a rename does not hit the task when it is renamed back', async (t) => {
  const p = await project(t); await p.register('A'); await p.register('B', 'A');
  const old = makeObservation({ plan: RUN, item_id: id('A'), ref: 'A', level: 'task', user: null, basis: 'observed', host: 'cli', source: 'cli', source_record_id: 'reg-2', event: 'cancelled', raw: 'removed-from-plan', at: new Date(RECUT + 120_000).toISOString(), transition_id: `${id('A')}/cancelled/episode-1`, meta: { version: 2 } }, { now: NOW });
  writeFileSync(join(deliveryDir(p.repo), 'events-old.jsonl'), `${JSON.stringify(old)}\n`);
  const at = new Date(RECUT + 150_000).toISOString(), doneAt = new Date(RECUT + 170_000).toISOString();
  p.work('B', { at, end: new Date(RECUT + 160_000).toISOString(), doneAt }); await p.register('A', 'B');
  assert.deepEqual(await p.row('A'), { state: 'done', done_at: doneAt, cost_usd: USD });
});
test('a task that left the plan stays cancelled', async (t) => {
  const p = await project(t); await p.register('A', null, ['X']); await p.register('X');
  assert.equal((await p.row('A')).state, 'cancelled');
});
const record = (p, name, o) => writeFileSync(join(deliveryDir(p.repo), `events-${name}.jsonl`), `${JSON.stringify(makeObservation({ plan: RUN, level: 'task', user: null, basis: 'observed', meta: { version: 1 }, ...o }, { now: NOW }))}\n`);
test('a better source wins also when it was recorded under the new id', async (t) => {
  const p = await project(t); await p.register('A');
  record(p, 'git', { item_id: id('A'), ref: 'A', host: 'git', source: 'git', source_record_id: 'g1', event: 'done', at: '2026-11-03T09:00:00.000Z', transition_id: `${id('A')}/done/episode-1` });
  await p.register('B', 'A'); record(p, 'cli2', { item_id: id('B'), ref: 'B', host: 'cli', source: 'cli', source_record_id: 'c1', event: 'done', at: DONE, transition_id: `${id('B')}/done/episode-1` });
  assert.equal((await p.row('B')).done_at, DONE);
});
test('done recorded before a rename can be corrected and withdrawn under the new id', async (t) => {
  const p = await project(t), later = '2026-11-03T12:00:00.000Z'; await p.register('A'); await p.cli(['event', 'A', 'done', '--id', 'd1', '--at', DONE]); await p.register('B', 'A');
  await p.cli(['event', 'B', 'done', '--id', 'd1', '--at', later, '--revision', '1']); assert.equal((await p.row('B')).done_at, later);
  await p.cli(['event', 'B', 'done', '--id', 'd1', '--at', later, '--revision', '2', '--status', 'retracted']); assert.equal((await p.row('B')).state, 'planned');
});
test('a cancellation by hand counts beside the one an older version wrote for a rename', async (t) => {
  const p = await project(t); await p.register('A'); await p.register('B', 'A');
  record(p, 'old', { item_id: id('A'), ref: 'A', host: 'cli', source: 'cli', source_record_id: 'reg-2', event: 'cancelled', raw: 'removed-from-plan', at: new Date(RECUT + 120_000).toISOString(), transition_id: `${id('A')}/cancelled/episode-1` });
  await p.register('A', 'B'); await p.cli(['event', 'A', 'cancelled', '--id', 'x1', '--at', '2026-11-05T10:00:00Z']); assert.equal((await p.row('A')).state, 'cancelled');
});
test('a defect found before a rename is re-rated and withdrawn under the new id, without repeating its time', async (t) => {
  const p = await project(t); await p.register('A'); await p.cli(['event', 'A', 'done', '--id', 'd1', '--at', DONE]); await p.cli(['event', 'A', 'defect_found', '--defect', 'BUG-1', '--found-stage', 'review', '--severity', 'critical', '--at', '2026-11-03T11:00:00Z']); await p.register('B', 'A');
  const defects = () => resolveObservations(p.repo).active.filter((o) => o.event === 'defect_found').map((o) => [o.meta.severity, o.at]);
  await p.cli(['event', 'B', 'defect_found', '--defect', 'BUG-1', '--found-stage', 'review', '--severity', 'minor', '--revision', '1']); assert.deepEqual(defects(), [['minor', '2026-11-03T11:00:00.000Z']]);
  await p.cli(['event', 'B', 'defect_found', '--defect', 'BUG-1', '--found-stage', 'review', '--severity', 'minor', '--revision', '2', '--status', 'retracted']); assert.deepEqual(defects(), []);
});
test('two disagreeing copies of a record made before a rename are settled by a correction under the new id', async (t) => {
  const p = await project(t); await p.register('A');
  for (const [name, at] of [['one', DONE], ['two', '2026-11-03T09:00:00.000Z']]) record(p, name, { item_id: id('A'), ref: 'A', host: 'cli', source: 'cli', source_record_id: 'd1', event: 'done', at, transition_id: `${id('A')}/done/episode-1` });
  await p.register('B', 'A'); await p.cli(['event', 'B', 'done', '--id', 'd1', '--at', DONE, '--revision', '1']);
  assert.equal(resolveObservations(p.repo).conflicts.length, 0); assert.equal((await p.row('B')).done_at, DONE);
});
for (const renamed of [false, true]) test(`done, reopened${renamed ? ', renamed' : ''} and done again, twice: every completion counts`, async (t) => {
  const p = await project(t), now = renamed ? 'B' : 'A', day = (d, h) => `2026-11-0${d}T${h}:00:00.000Z`; await p.register('A');
  await p.cli(['event', 'A', 'done', '--id', 'd1', '--at', day(1, '12')]); await p.cli(['event', 'A', 'reopened', '--id', 'r1', '--at', day(1, '13')]); if (renamed) await p.register('B', 'A');
  await p.cli(['event', now, 'done', '--id', 'd2', '--at', day(4, '10')]); await p.cli(['event', now, 'reopened', '--id', 'r2', '--at', day(4, '11')]);
  const turns = () => { const c = resolvedUnderCurrentIds(resolveObservations(p.repo), [JSON.parse(readFileSync(runPath(p.repo, RUN), 'utf8'))]); return selectOccurrences(c.active, c.conflicts).occurrences.filter((o) => ['done', 'reopened'].includes(o.event)).map((o) => `${o.event} ${o.at.slice(8, 13)}`); };
  assert.deepEqual(turns(), ['done 01T12', 'reopened 01T13', 'done 04T10', 'reopened 04T11']); await p.cli(['event', now, 'done', '--id', 'd3', '--at', day(5, '10')]);
  assert.equal(turns().at(-1), 'done 05T10'); const r = await p.row(now); assert.deepEqual([r.state, r.done_at], ['done', day(1, '12')]);
});
