import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, utimesSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveOwnerRepo, ownerRepo, deliveryDir, encodeSegment, decodeSegment, runPath, eventsPath, sessionPath, withLock, retryBusy, sleepMs, nowIso, sha256, whoAmI, cliError, isInputError } from './paths.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'dm-paths-'));

test('deliveryDir is .agents/telemetry/delivery under the repo', () => {
  const repo = tmp();
  assert.equal(deliveryDir(repo), join(repo, '.agents', 'telemetry', 'delivery'));
});

test('owner is shared before telemetry exists, from linked and nested directories', () => {
  const repo = tmp();
  const g = (...args) => execFileSync('git', ['-C', repo, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } });
  g('init', '-q', '-b', 'main'); g('commit', '-q', '--allow-empty', '-m', 'init');
  const wt = join(tmp(), 'arbitrary'); g('worktree', 'add', '-q', '-b', 'work', wt);
  mkdirSync(join(wt, 'nested'));
  assert.equal(resolveOwnerRepo(join(wt, 'nested')), realpathSync(repo));
  assert.equal(ownerRepo({ cwd: wt }, { CLAUDE_PROJECT_DIR: tmp() }), realpathSync(repo));
  assert.equal(deliveryDir(wt), deliveryDir(repo));
  assert.equal(runPath(wt, 'a/b'), runPath(repo, 'a/b'));
  assert.equal(sessionPath(wt, 'claude', 's'), sessionPath(repo, 'claude', 's'));
  assert.equal(resolveOwnerRepo(tmp()).startsWith('/'), true);
});

test('a folder inside a git submodule belongs to the project that contains it', () => {
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' };
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const sub = tmp(); git(sub, 'init', '-q', '-b', 'main'); mkdirSync(join(sub, 'experiments', 'x'), { recursive: true });
  writeFileSync(join(sub, 'experiments', 'x', 'f'), '1'); git(sub, 'add', '.'); git(sub, 'commit', '-q', '-m', 'sub');
  const project = tmp(); git(project, 'init', '-q', '-b', 'main'); git(project, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(project, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, '.agents/telemetry'); git(project, 'commit', '-q', '-m', 'sm');
  const inSub = join(project, '.agents', 'telemetry');
  assert.equal(resolveOwnerRepo(inSub), realpathSync(project));
  assert.equal(resolveOwnerRepo(join(inSub, 'experiments', 'x')), realpathSync(project));
  assert.equal(deliveryDir(join(inSub, 'experiments')), deliveryDir(project));
  // A superproject that is itself a linked worktree maps on to its main checkout.
  const wt = join(tmp(), 'arbitrary'); git(project, 'worktree', 'add', '-q', '-b', 'work', wt);
  git(wt, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init');
  assert.equal(existsSync(join(wt, '.agents', 'telemetry', 'experiments')), true);
  assert.equal(resolveOwnerRepo(join(wt, '.agents', 'telemetry', 'experiments', 'x')), realpathSync(project));
  // A plain repo and a non-git folder resolve as before.
  assert.equal(resolveOwnerRepo(sub), realpathSync(sub));
  const plain = tmp(); assert.equal(resolveOwnerRepo(plain), plain);
  // The injected runner is used for the climb too.
  const calls = [];
  const run = (cwd, args) => { calls.push(args[0] + ' ' + (args[1] ?? '')); try { return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };
  const other = join(inSub, 'experiments', 'x', '..');
  assert.equal(resolveOwnerRepo(other, run), realpathSync(project));
  assert.ok(calls.includes('rev-parse --show-superproject-working-tree'), calls.join('|'));
});

test('encodeSegment percent-encodes / % : reversibly and leaves the rest', () => {
  assert.equal(encodeSegment('sec/run-1'), 'sec%2Frun-1');
  assert.equal(encodeSegment('a%b'), 'a%25b');
  assert.equal(decodeSegment(encodeSegment('x/y%z%2F:q')), 'x/y%z%2F:q');
  assert.equal(encodeSegment('TASK-023'), 'TASK-023');
});

test('runPath / eventsPath / sessionPath', () => {
  const repo = tmp();
  assert.equal(runPath(repo, 'sec/run-1'), join(deliveryDir(repo), 'plans', 'sec%2Frun-1.json'));
  assert.equal(eventsPath(repo, 'daniel-sallai'), join(deliveryDir(repo), 'events-daniel-sallai.jsonl'));
  assert.equal(sessionPath(repo, 'claude', 'sess/1'), join(deliveryDir(repo), 'sessions', 'claude%3Asess%2F1.json'));
});

test('withLock: mkdir lock, LOCK-BUSY while fresh, reclaimed when stale', () => {
  const repo = tmp();
  let ran = 0;
  withLock(repo, () => { ran++; assert.ok(existsSync(join(deliveryDir(repo), '.lock'))); });
  assert.equal(ran, 1); assert.ok(!existsSync(join(deliveryDir(repo), '.lock')));
  mkdirSync(join(deliveryDir(repo), '.lock'), { recursive: true });
  assert.throws(() => withLock(repo, () => {}, { now: Date.now() }), (e) => e.code === 'LOCK-BUSY' && e.exit === 2);
  const old = (Date.now() - 120000) / 1000;
  utimesSync(join(deliveryDir(repo), '.lock'), old, old);
  withLock(repo, () => { ran++; }, { now: Date.now() });
  assert.equal(ran, 2);
});

test('retryBusy: a lock released within the retry window runs fn; one held through every retry is still LOCK-BUSY', () => {
  const repo = tmp(), lock = join(deliveryDir(repo), '.lock');
  mkdirSync(lock, { recursive: true });
  let waits = 0;
  const released = retryBusy(() => withLock(repo, () => 'ran'), { sleep: () => { waits++; if (waits === 2) rmSync(lock, { recursive: true }); } });
  assert.equal(released, 'ran'); assert.equal(waits, 2);
  mkdirSync(lock, { recursive: true }); waits = 0;
  assert.throws(() => retryBusy(() => withLock(repo, () => 'ran'), { sleep: () => { waits++; } }), (e) => e.code === 'LOCK-BUSY');
  assert.equal(waits, 5, 'five retries, then the error');
  // Any other error is not retried.
  waits = 0; assert.throws(() => retryBusy(() => { throw new Error('boom'); }, { sleep: () => { waits++; } }), /boom/); assert.equal(waits, 0);
});

test('sleepMs blocks for about the time asked, without a busy loop', () => {
  const t = process.hrtime.bigint(), cpu = process.cpuUsage();
  sleepMs(40);
  const ms = Number(process.hrtime.bigint() - t) / 1e6, used = process.cpuUsage(cpu);
  assert.ok(ms >= 35, `slept ${ms} ms`);
  assert.ok((used.user + used.system) / 1000 < ms / 2, 'the wait does not spin the CPU');
});

test('nowIso, sha256, cliError, whoAmI', () => {
  assert.equal(nowIso(0), '1970-01-01T00:00:00.000Z');
  assert.match(sha256('x'), /^[0-9a-f]{64}$/);
  assert.equal(sha256(Buffer.from('x')), sha256('x'));
  const e = cliError('NO-PLAN', 'a\nb');
  assert.equal(e.exit, 3); assert.equal(e.message, 'NO-PLAN(a b)');
  assert.equal(cliError('USAGE', 'x').exit, 2); assert.equal(cliError('WHAT', 'x').exit, 1);
  assert.match(whoAmI(tmp()).slug, /^[a-z0-9-]+$/);
});
test('isInputError: known cliError codes and Node file-system errors; never a raw SyntaxError, a TypeError or an unknown code', () => {
  assert.ok(isInputError(cliError('RUN-UNREADABLE', 'x'))); assert.equal(cliError('RUN-UNREADABLE', 'x').exit, 2);
  assert.ok(isInputError(Object.assign(new Error('x'), { code: 'EISDIR', syscall: 'read' })));
  assert.ok(!isInputError(new SyntaxError('x')), 'a raw SyntaxError is not tagged by a reader'); assert.ok(!isInputError(Object.assign(new Error('x'), { code: 'EISDIR' })), 'no syscall: not a file-system error');
  assert.ok(!isInputError(Object.assign(new TypeError('x'), { code: 'EBUG' }))); assert.ok(!isInputError(new TypeError('x'))); assert.ok(!isInputError(cliError('WHAT', 'x'))); assert.ok(!isInputError(Object.assign(new TypeError('x'), { code: 'ERR_INVALID_ARG_TYPE' })));
});
