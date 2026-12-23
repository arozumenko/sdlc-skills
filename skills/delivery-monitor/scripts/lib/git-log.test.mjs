// What git's own local log says about a folder: which commits were made there, when, on which branch, and what replaced what.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { folderLog, replacedCommits } from './git-log.mjs';

function repo(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dm-log-'))); t.after(() => rmSync(dir, { recursive: true, force: true }));
  let clock = Date.parse('2026-11-02T10:00:00Z');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'c', GIT_COMMITTER_EMAIL: 'c@x', GIT_EDITOR: 'true' };
  const git = (...args) => { clock += 60_000; const d = new Date(clock).toISOString(); return execFileSync('git', ['-C', dir, ...args], { env: { ...env, GIT_AUTHOR_DATE: d, GIT_COMMITTER_DATE: d }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); };
  const commit = (name, ...args) => { writeFileSync(join(dir, name), `${name} ${clock}`); git('add', '-A'); git('commit', '-q', '-m', `add ${name}`, ...args); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'main'); const first = commit('first');
  return { dir, git, commit, first };
}
const made = (log) => log.filter((e) => e.made).map((e) => [e.sha, e.branch, e.made]);

test('commits carry the branch they were made on, before and after switches', (t) => {
  const r = repo(t); r.git('switch', '-q', '-c', 'feat/a'); const a = r.commit('a'); r.git('switch', '-q', 'main'); const m = r.commit('m'); r.git('checkout', '-q', '-b', 'feat/b'); const b = r.commit('b');
  assert.deepEqual(made(folderLog(r.dir)), [[r.first, 'main', 'commit'], [a, 'feat/a', 'commit'], [m, 'main', 'commit'], [b, 'feat/b', 'commit']]);
});
test('a commit without a branch has none', (t) => {
  const r = repo(t); r.git('checkout', '-q', '--detach'); const d = r.commit('d');
  assert.deepEqual(made(folderLog(r.dir)).at(-1), [d, null, 'commit']);
});
test('an entry has the time it was written and the subject of the commit', (t) => {
  const r = repo(t), [e] = folderLog(r.dir);
  assert.equal(e.subject, 'add first'); assert.ok(Math.abs(e.at - Date.parse('2026-11-02T10:02:00Z')) < 120_000);
});
test('an amend and a merge are told apart from a commit; a fast-forward, a pull and a pick make none', (t) => {
  const r = repo(t); r.git('switch', '-q', '-c', 'side'); const side = r.commit('side'); r.git('switch', '-q', 'main'); r.git('merge', '-q', 'side');
  r.commit('x'); const x = r.git('rev-parse', 'HEAD'); r.git('commit', '-q', '--amend', '--no-edit'); const amended = r.git('rev-parse', 'HEAD');
  r.git('switch', '-q', '-c', 'other', side); const o = r.commit('o'); r.git('cherry-pick', amended); r.git('merge', '-q', '--no-edit', 'main'); const merge = r.git('rev-parse', 'HEAD');
  const log = folderLog(r.dir);
  assert.deepEqual(made(log), [[r.first, 'main', 'commit'], [side, 'side', 'commit'], [x, 'main', 'commit'], [amended, 'main', 'amend'], [o, 'other', 'commit'], [merge, 'other', 'merge']]);
});
test('a rebase and an amend say which commit replaced which', (t) => {
  const r = repo(t); r.git('switch', '-q', '-c', 'feat/a'); const a1 = r.commit('a1'), a2 = r.commit('a2'); r.git('switch', '-q', 'main'); r.commit('m'); r.git('switch', '-q', 'feat/a'); r.git('rebase', '-q', 'main');
  const [b1, b2] = r.git('rev-list', '--reverse', 'main..HEAD').split('\n'); r.git('commit', '-q', '--amend', '-m', 'new words'); const c2 = r.git('rev-parse', 'HEAD');
  const pairs = replacedCommits(r.dir, folderLog(r.dir));
  assert.deepEqual(new Set(pairs.map((p) => p.join())), new Set([[a1, b1].join(), [a2, b2].join(), [b2, c2].join()]));
});
test('a cherry-pick replaces the commit it copied when that one is known', (t) => {
  const r = repo(t); r.git('switch', '-q', '-c', 'feat/a'); const a = r.commit('a'); r.git('switch', '-q', 'main'); r.git('switch', '-q', '-c', 'feat/b'); r.commit('b'); r.git('cherry-pick', a); const copy = r.git('rev-parse', 'HEAD');
  assert.deepEqual(replacedCommits(r.dir, folderLog(r.dir)), []);
  assert.deepEqual(replacedCommits(r.dir, folderLog(r.dir), [a]), [[a, copy]]);
});
test('a worktree has its own log; a folder that is gone has none', (t) => {
  const r = repo(t), w = join(r.dir, 'wt'); r.git('worktree', 'add', '-q', '-b', 'feat/w', w); const before = folderLog(r.dir).length;
  r.git('-C', w, 'commit', '-q', '--allow-empty', '-m', 'in the worktree');
  assert.equal(folderLog(r.dir).length, before); assert.deepEqual(made(folderLog(w)).map((x) => x[1]), ['feat/w']);
  assert.equal(folderLog(join(r.dir, 'gone')), null);
  r.git('worktree', 'remove', '--force', w);
  assert.deepEqual(made(folderLog(r.dir, 'feat/w')).map((x) => x[1]), ['feat/w'], "the branch's own log");
});
