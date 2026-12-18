import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { plansDir } from './lib/paths.mjs';

const CLI = fileURLToPath(new URL('./delivery.mjs', import.meta.url));
const run = (cwd, args, env = {}) => {
  try { return { code: 0, stdout: execFileSync('node', [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, DELIVERY_NO_SYNC: '1', CLAUDE_CODE_SESSION_ID: '', ...env }, stdio: ['pipe', 'pipe', 'pipe'] }), stderr: '' }; }
  catch (e) { return { code: e.status, stdout: e.stdout ?? '', stderr: e.stderr ?? '' }; }
};
const git = (repo, ...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
const repo = () => { const r = mkdtempSync(join(tmpdir(), 'dm-check-')); git(r, 'init', '-q', '-b', 'main'); git(r, 'config', 'user.email', 't@x'); git(r, 'config', 'user.name', 'T'); git(r, 'commit', '-q', '--allow-empty', '-m', 'init'); return r; };
const plan = (v, tasks, { campaign = 'cart-retry-flow', board = 'cart-retry-flow-board-folder', runId = 'run-1' } = {}) => ({
  campaign_id: campaign, run_id: runId, version: v, factory: 'feature-development', observation_start: '2026-12-01T08:00:00Z',
  source_epoch: { from: '2026-12-01T08:00:00Z', until: null, integration_ref: 'main' }, campaign: { ref: board }, mission_kind: 'group',
  missions: [{ ref: 'M1', sequence: 1, tasks }],
});
const register = (r, p, token, extra = []) => { const f = join(r, `${token}.md`); writeFileSync(f, `# p\n\`\`\`json delivery-plan\n${JSON.stringify(p)}\n\`\`\`\n`); const x = run(r, ['plan', 'register', '--from', f, '--id', token, '--no-calibrate', ...extra]); assert.equal(x.code, 0, x.stderr); };
const withPlan = () => { const r = repo(); register(r, plan(1, [{ ref: 'T1.1' }, { ref: 'T1.2' }]), 'reg-1'); return r; };
const snapshot = (dir) => readdirSync(dir, { recursive: true }).sort().map((n) => { try { return `${n}:${readFileSync(join(dir, n), 'utf8')}`; } catch { return n; } }).join('\n');

test('plan check: ok by campaign id or by the campaign item ref, case-insensitive; the ref may be a task or a mission', () => {
  const r = withPlan();
  for (const [c, ref] of [['cart-retry-flow', 'T1.1'], ['CART-RETRY-FLOW', 't1.2'], ['cart-retry-flow-board-folder', 'T1.1'], ['cart-retry-flow', 'M1']]) {
    const x = run(r, ['plan', 'check', c, ref]);
    assert.equal(x.code, 0, `${c} ${ref}: ${x.stdout}${x.stderr}`); assert.equal(x.stdout, `PLAN-CHECK ok cart-retry-flow/run-1 ${ref}\n`);
  }
  const noRef = run(r, ['plan', 'check', 'cart-retry-flow']); assert.equal(noRef.code, 0); assert.equal(noRef.stdout, 'PLAN-CHECK ok cart-retry-flow/run-1\n');
});

test('plan check: 3 when no open plan belongs to the campaign (none at all, a prefix only, a closed plan)', () => {
  const empty = run(repo(), ['plan', 'check', 'cart-retry-flow', 'T1.1']);
  assert.equal(empty.code, 3); assert.equal(empty.stdout, 'PLAN-CHECK no-plan cart-retry-flow\n'); assert.match(empty.stderr, /plan register --from <plan\.md> --id <fresh token>/);
  const r = withPlan();
  for (const c of ['cart', 'cart-retry', 'retry-flow']) assert.equal(run(r, ['plan', 'check', c, 'T1.1']).code, 3, c);
  assert.equal(run(r, ['plan', 'close', 'cart-retry-flow/run-1']).code, 0);
  assert.equal(run(r, ['plan', 'check', 'cart-retry-flow', 'T1.1']).code, 3);
});

test('plan check: 4 when the plan is open but the ref is not a live task or mission item (missing, cancelled, the campaign itself)', () => {
  const r = withPlan();
  const miss = run(r, ['plan', 'check', 'cart-retry-flow', 'T9.9']);
  assert.equal(miss.code, 4); assert.equal(miss.stdout, 'PLAN-CHECK no-item cart-retry-flow T9.9 (open: cart-retry-flow/run-1)\n'); assert.match(miss.stderr, /re-register the plan with it/);
  assert.equal(run(r, ['plan', 'check', 'cart-retry-flow', 'cart-retry-flow-board-folder']).code, 4);
  register(r, plan(2, [{ ref: 'T1.1' }]), 'reg-2', ['--at', '2026-12-02T08:00:00Z']);
  assert.equal(run(r, ['plan', 'check', 'cart-retry-flow', 'T1.2']).code, 4, 'T1.2 left out of v2 is cancelled');
  assert.equal(run(r, ['plan', 'check', 'cart-retry-flow', 'T1.1']).code, 0);
});

test('plan check: with several open runs of the campaign, any run holding the ref answers ok and is named', () => {
  const r = withPlan();
  register(r, plan(1, [{ ref: 'T2.1' }], { runId: 'run-2' }), 'reg-run2');
  const x = run(r, ['plan', 'check', 'cart-retry-flow', 'T2.1']); assert.equal(x.code, 0); assert.equal(x.stdout, 'PLAN-CHECK ok cart-retry-flow/run-2 T2.1\n');
  assert.equal(run(r, ['plan', 'check', 'cart-retry-flow', 'T7']).stdout, 'PLAN-CHECK no-item cart-retry-flow T7 (open: cart-retry-flow/run-1, cart-retry-flow/run-2)\n');
});

test('plan check --json prints the result object and keeps the exit code', () => {
  const r = withPlan();
  const x = run(r, ['plan', 'check', 'cart-retry-flow', 'T9', '--json']);
  assert.equal(x.code, 4); assert.deepEqual(JSON.parse(x.stdout), { result: 'no-item', campaign: 'cart-retry-flow', ref: 'T9', runs: ['cart-retry-flow/run-1'] });
});

test('plan check: a damaged plan file is exit 2, even next to a matching run; usage errors are exit 2', () => {
  const r = withPlan();
  writeFileSync(join(plansDir(r), 'broken%2Frun-1.json'), '{not json');
  const x = run(r, ['plan', 'check', 'cart-retry-flow', 'T1.1']); assert.equal(x.code, 2, x.stdout); assert.match(x.stderr, /RUN-UNREADABLE|broken/);
  assert.equal(run(r, ['plan', 'check']).code, 2);
});

test('plan check writes nothing, with sync enabled, and reads the main checkout from a linked worktree', () => {
  const r = withPlan();
  git(r, 'add', '-A'); git(r, 'commit', '-q', '-m', 'plans');
  const before = snapshot(join(r, '.agents')), status = git(r, 'status', '--porcelain');
  for (const args of [['cart-retry-flow', 'T1.1'], ['nope'], ['cart-retry-flow', 'T9']]) run(r, ['plan', 'check', ...args], { DELIVERY_NO_SYNC: '' });
  assert.equal(snapshot(join(r, '.agents')), before); assert.equal(git(r, 'status', '--porcelain'), status);
  const wt = join(mkdtempSync(join(tmpdir(), 'dm-check-wt-')), 'wt'); git(r, 'worktree', 'add', '-q', '-b', 'wt', wt);
  mkdirSync(join(wt, '.agents'), { recursive: true });
  assert.equal(run(wt, ['plan', 'check', 'cart-retry-flow', 'T1.1']).code, 0);
});
