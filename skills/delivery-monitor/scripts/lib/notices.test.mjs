import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs, { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addNotice, hasNotice, openNotices, takeNotices, taskNoticeId } from './notices.mjs';
import { noticeText } from './step-notices.mjs';
import { overLimit, stepBudgetMode, stepBudgetProblem } from './budget.mjs';
import { deliveryDir } from './paths.mjs';

const NOW = Date.parse('2026-12-23T12:00:00Z');
const project = (t) => { const repo = realpathSync(mkdtempSync(join(tmpdir(), 'dm-notices-'))); t.after(() => rmSync(repo, { recursive: true, force: true })); return repo; };
const run = (over = {}) => ({ id: 'run:a1', kind: 'run', session: 's', agent_id: 'a1', role: 'js-dev', cost_usd: 10.4, minimum: false, tokens: 1000, limit_usd: 10, ...over });

test('a notice is made once and each listener of its session is told once', (t) => {
  const repo = project(t);
  assert.equal(hasNotice(repo, 'run:a1'), false);
  assert.equal(addNotice(repo, run(), { now: NOW }), true); assert.equal(addNotice(repo, run({ cost_usd: 12 }), { now: NOW }), false);
  assert.equal(hasNotice(repo, 'run:a1'), true);
  assert.deepEqual(takeNotices(repo, 'other', 'user'), []);
  assert.deepEqual(takeNotices(repo, 's', 'user').map((n) => n.cost_usd), [10.4]); assert.deepEqual(takeNotices(repo, 's', 'user'), []);
  assert.equal(takeNotices(repo, 's', 'session').length, 1); assert.deepEqual(takeNotices(repo, 's', 'session'), []);
});
test('of eight processes at the same moment one makes the notice and one tells the user', async (t) => {
  const repo = project(t), code = `import { addNotice, takeNotices } from ${JSON.stringify(new URL('./notices.mjs', import.meta.url).href)};
    const until = Number(process.argv[2]); while (Date.now() < until);
    const made = addNotice(process.argv[1], ${JSON.stringify(run())}); let told = 0; const end = Date.now() + 300; while (Date.now() < end) told += takeNotices(process.argv[1], 's', 'user').length;
    console.log(JSON.stringify([made, told]));`;
  const at = String(Date.now() + 1500);
  const all = await Promise.all(Array.from({ length: 8 }, () => new Promise((done) => { let out = ''; const p = spawn(process.execPath, ['--input-type=module', '-e', code, repo, at]); p.stdout.on('data', (d) => { out += d; }); p.on('close', () => done(JSON.parse(out))); })));
  assert.equal(all.filter(([made]) => made).length, 1); assert.equal(all.reduce((n, [, told]) => n + told, 0), 1);
});
test('status sees what nobody was told, for seven days; a damaged file is passed over', (t) => {
  const repo = project(t); addNotice(repo, run(), { now: NOW }); addNotice(repo, run({ id: 'run:a2', agent_id: 'a2', session: 'z' }), { now: NOW });
  writeFileSync(join(deliveryDir(repo), '.pending-notice-bad.json'), '{"id":');
  assert.equal(openNotices(repo, { now: NOW }).length, 2);
  takeNotices(repo, 's', 'session'); assert.deepEqual(openNotices(repo, { now: NOW }).map((n) => n.agent_id), ['a2']);
  assert.deepEqual(openNotices(repo, { now: NOW + 8 * 86_400_000 }), []);
});
test('the files are ignored by git with the block every install has', (t) => {
  const repo = project(t); execFileSync('git', ['init', '-q'], { cwd: repo }); writeFileSync(join(repo, '.gitignore'), '.agents/telemetry/delivery/.pending-*\n');
  addNotice(repo, run(), { now: NOW }); takeNotices(repo, 's', 'user'); assert.equal(readdirSync(deliveryDir(repo)).length, 2);
  assert.equal(execFileSync('git', ['status', '--porcelain', '-uall'], { cwd: repo, encoding: 'utf8' }), '?? .gitignore\n');
});
test('the text says what was counted, and against which limit', () => {
  assert.equal(noticeText(run()), 'js-dev agent a1: this run cost USD 10.40, limit USD 10.00');
  assert.equal(noticeText(run({ minimum: true })), 'js-dev agent a1: this run cost at least USD 10.40 (a model has no price), limit USD 10.00');
  assert.equal(noticeText({ kind: 'task', run: 'c/r', ref: 'T1', cost_usd: 4, limit_usd: 3, high_usd: 3 }), 'task T1 of c/r: all its runs together cost at least USD 4.00, planned up to USD 3.00');
  assert.equal(noticeText({ kind: 'task', run: 'c/r', ref: 'T1', cost_usd: 4, limit_usd: 1.5, high_usd: 3 }), 'task T1 of c/r: all its runs together cost at least USD 4.00, warning set at USD 1.50, planned up to USD 3.00');
  assert.equal(noticeText({ kind: 'main', session: 's', plan: 'c/r', cost_usd: 260, limit_usd: 250 }), 'main session, on plan c/r: cost USD 260.00, limit USD 250.00');
  assert.equal(noticeText({ kind: 'main', session: 's', plan: null, cost_usd: 260, limit_usd: 250 }), 'main session, on no plan: cost USD 260.00, limit USD 250.00');
});
test('a renamed task keeps its notice', (t) => {
  const repo = project(t), plan = { run: 'c/r', items: [{ item_id: 'c/r/new' }], supersedes: { run: 'c/r', item_map: { 'c/r/old': 'c/r/new' } } };
  addNotice(repo, { id: 'task:c/r:c/r/old', kind: 'task', session: 's', run: 'c/r', item_id: 'c/r/old', ref: 'T', cost_usd: 4, limit_usd: 3 }, { now: NOW });
  assert.equal(taskNoticeId(repo, plan, { item_id: 'c/r/new' }), 'task:c/r:c/r/old'); assert.equal(taskNoticeId(repo, { ...plan, run: 'c/x' }, { item_id: 'c/r/new' }), 'task:c/x:c/r/new');
});
test('stepBudget: warn unless the profile says off', () => {
  assert.deepEqual([stepBudgetMode({}), stepBudgetMode({ stepBudget: 'off' })], ['warn', 'off']); assert.throws(() => stepBudgetMode({ stepBudget: 'stop' }), /stepBudget/);
  assert.equal(stepBudgetProblem('warn'), null); assert.match(stepBudgetProblem(1), /"warn", "off"/);
});
test('over a limit means strictly over, without floating-point noise', () => {
  assert.equal(overLimit(10, 10), false); assert.equal(overLimit(0.1 + 0.2, 0.3), false); assert.equal(overLimit(10.000001, 10), true);
});
test('a listener that cannot be marked for one notice still gets the others, and that one stays open', (t) => {
  const repo = project(t); addNotice(repo, run(), { now: NOW }); addNotice(repo, run({ id: 'run:a2', agent_id: 'a2' }), { now: NOW });
  const write = fs.writeFileSync; let n = 0; fs.writeFileSync = (...a) => { if (++n === 2) throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); return write(...a); }; syncBuiltinESMExports();
  let told; try { told = takeNotices(repo, 's', 'user'); } finally { fs.writeFileSync = write; syncBuiltinESMExports(); }
  assert.equal(told.length, 1); assert.equal(openNotices(repo, { now: NOW }).length, 1); assert.equal(takeNotices(repo, 's', 'user').length, 1);
});
