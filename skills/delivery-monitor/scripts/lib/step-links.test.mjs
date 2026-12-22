// What an agent's own commands prove about commits and pull requests. Every command below really runs, in a real repository;
// only the clock is set by hand. The written expectation is the rule: no evidence means an empty list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from './paths.mjs';
import { stepEvidence, worktreesOf } from './step-links.mjs';

const BASE = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x', GIT_EDITOR: 'true' };
function world(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dm-step-'))), dir = join(root, 'p'); t.after(() => rmSync(root, { recursive: true, force: true }));
  let clock = Date.parse('2026-11-02T10:00:00Z');
  const env = (at) => { const d = new Date(at).toISOString(); return { ...BASE, GIT_AUTHOR_DATE: d, GIT_COMMITTER_DATE: d }; };
  /** Somebody else, at the time the clock shows. */
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { env: env(clock), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  /** The agent runs `command`; `during` happens while it runs. */
  const run = (command, { cwd = dir, during = null, branch = null, ...over } = {}) => {
    clock += 60_000; const start = clock; clock += 5000;
    const r = spawnSync('bash', ['-c', command], { cwd, env: env(clock), encoding: 'utf8' }); during?.();
    const one = { command, cwd, branch, start, end: clock + 5000, text: r.stdout + r.stderr, ok: r.status === 0, background: false, ...over };
    clock += 10_000; return one;
  };
  execFileSync('git', ['init', '-q', '-b', 'main', dir], { env: BASE });
  git('commit', '-q', '--allow-empty', '-m', 'first'); clock += 60_000;
  const file = (name) => writeFileSync(join(dir, name), `${name} ${clock}`);
  return { root, dir, git, run, file, head: (ref = 'HEAD') => git('rev-parse', ref), of: (...runs) => stepEvidence({ repo: dir, runs: runs.flat() }) };
}
const commits = (ev) => ev.filter((e) => e.t === 'commit').map((e) => [e.sha, e.kind]);
const acts = (ev) => ev.filter((e) => e.t === 'act').map((e) => [e.verb, e.pr ?? e.sha]);

test('a quiet commit in a normal checkout, on the branch it was made on', (t) => {
  const w = world(t), r = w.run('git switch -q -c feat/a && git commit -q --allow-empty -m "add a"', { branch: 'main' });
  const [c] = w.of(r).filter((e) => e.t === 'commit');
  assert.deepEqual([c.sha, c.kind, c.branch], [w.head(), 'wrote', 'feat/a'], 'the branch the transcript shows is stale, the log is not');
});
test('a commit in a worktree, named by cd', (t) => {
  const w = world(t), r = [w.run('git worktree add -q -b feat/w ../w'), w.run("cd ../w && git commit -q --allow-empty -F - <<'EOF'\nadd w\n\nmore\nEOF")];
  assert.deepEqual(commits(w.of(r)), [[w.head('feat/w'), 'wrote']]);
});
test('a commit straight to the default branch', (t) => {
  const w = world(t), r = w.run('git commit -q --allow-empty -m "on main"');
  assert.deepEqual(commits(w.of(r)), [[w.head(), 'wrote']]);
});
test('several commits in one command are all its own', (t) => {
  const w = world(t), r = w.run('git commit -q --allow-empty -m one-thing; git commit -q --allow-empty -m other-thing');
  assert.deepEqual(commits(w.of(r)), [[w.head('HEAD~1'), 'wrote'], [w.head(), 'wrote']]);
});
test('a message the command does not show: the only commit of that time is its own', (t) => {
  const w = world(t); writeFileSync(join(w.root, 'msg'), 'from a file');
  assert.deepEqual(commits(w.of(w.run('git commit -q --allow-empty -F ../msg'))), [[w.head(), 'wrote']]);
});
test('a message the command does not show, and a second commit at that time: unclear', (t) => {
  const w = world(t); writeFileSync(join(w.root, 'msg'), 'from a file');
  const r = w.run('git commit -q --allow-empty -F ../msg', { during: () => w.git('commit', '-q', '--allow-empty', '-m', 'by a person') });
  assert.deepEqual(commits(w.of(r)).map((x) => x[1]), ['unclear', 'unclear']);
});
test('a person commits in the same second: only the agent\'s own message is its own', (t) => {
  const w = world(t), r = w.run('git commit -q --allow-empty -m "by the agent"', { during: () => w.git('commit', '-q', '--allow-empty', '-m', 'by a person') });
  assert.deepEqual(commits(w.of(r)), [[w.head('HEAD~1'), 'wrote']]);
});
test('the agent\'s commit fails while a person commits: never its own', (t) => {
  const w = world(t), r = w.run('git commit -q -m "nothing staged"', { during: () => w.git('commit', '-q', '--allow-empty', '-m', 'by a person') });
  assert.deepEqual(commits(w.of(r)), []);
});
test('a commit that worked in a command that failed later still counts', (t) => {
  const w = world(t), r = w.run('git commit -q --allow-empty -m "add it" && false'); assert.equal(r.ok, false);
  assert.deepEqual(commits(w.of(r)), [[w.head(), 'wrote']]);
});
test('commits a command only prints, or shows, or that another command made, are nobody\'s', (t) => {
  const w = world(t); w.git('commit', '-q', '--allow-empty', '-m', 'by a person');
  assert.deepEqual(w.of(w.run('git log --oneline -5; git show HEAD; pwd; ls; git status')), []);
  const r = w.run('git commit -q --allow-empty -m mine-only && git log --oneline -5'); assert.deepEqual(commits(w.of(r)), [[w.head(), 'wrote']]);
});
test('a dry run and an edit without a commit are nothing', (t) => {
  const w = world(t); w.file('f');
  assert.deepEqual(w.of(w.run('git add f && git commit --dry-run -m x; echo y > g')), []);
});
test('a commit in another repository is not this project\'s', (t) => {
  const w = world(t);
  assert.deepEqual(w.of(w.run('git init -q -b main ../other && cd ../other && git commit -q --allow-empty -m "elsewhere"')), []);
});
test('an amend of its own commit stays its own; of somebody else\'s it took part', (t) => {
  const w = world(t), own = w.run('git commit -q --allow-empty -m "own work" && git commit -q --amend --allow-empty -m "own work 2"');
  assert.deepEqual(commits(w.of(own)).at(-1), [w.head(), 'wrote']);
  w.git('commit', '-q', '--allow-empty', '-m', 'by a person');
  assert.deepEqual(commits(w.of(w.run('git commit -q --amend --allow-empty --no-edit'))), [[w.head(), 'took part']]);
});
test('a merge of the default branch into a branch took part', (t) => {
  const w = world(t); w.git('switch', '-q', '-c', 'feat/p'); w.git('commit', '-q', '--allow-empty', '-m', 'by a person'); w.git('switch', '-q', 'main'); w.git('commit', '-q', '--allow-empty', '-m', 'm'); w.git('switch', '-q', 'feat/p');
  assert.deepEqual(commits(w.of(w.run('git merge -q --no-edit main'))), [[w.head(), 'took part']]);
});
test('a rebase of a branch a person wrote gives no commit, and says what replaced what', (t) => {
  const w = world(t); w.git('switch', '-q', '-c', 'feat/p'); w.file('p'); w.git('add', '-A'); w.git('commit', '-q', '-m', 'by a person'); const old = w.head();
  w.git('switch', '-q', 'main'); w.git('commit', '-q', '--allow-empty', '-m', 'm'); w.git('switch', '-q', 'feat/p');
  const ev = w.of(w.run('git rebase -q main'));
  assert.deepEqual(commits(ev), []); assert.deepEqual(ev.filter((e) => e.t === 'replaced').map((e) => [e.from, e.to]), [[old, w.head()]]);
});
test('a folder that is gone: the branch\'s own log still proves the commit', (t) => {
  const w = world(t), r = [w.run('git worktree add -q -b feat/w ../w'), w.run('cd ../w && git commit -q --allow-empty -m "add w"'), w.run('git worktree remove ../w')];
  assert.deepEqual(commits(w.of(r)), [[w.head('feat/w'), 'wrote']]);
});
test('folder and branch are gone, git still has the commit: found by its time and message', (t) => {
  const w = world(t), made = w.run('git worktree add -q -b feat/w ../w && cd ../w && git commit -q --allow-empty -m "add w"'), sha = w.head('feat/w');
  w.git('branch', 'keeps-it', 'feat/w'); const gone = w.run('git worktree remove ../w && git branch -q -D feat/w');
  assert.deepEqual(commits(w.of(made, gone)), [[sha, 'wrote']]);
});
test('a folder another agent of the session made and removed: its branch is known when the caller names it', (t) => {
  const w = world(t), add = w.run('git worktree add -q -b feat/w ../w'), r = w.run('git commit -q --allow-empty -F ../m', { cwd: join(w.root, 'w'), branch: null, ok: true }), gone = w.run('git worktree remove ../w && git branch -q -D feat/w');
  assert.equal(add.ok && gone.ok, true); assert.deepEqual(stepEvidence({ repo: w.dir, runs: [r] }), []);
  assert.deepEqual(stepEvidence({ repo: w.dir, runs: [r], worktrees: worktreesOf([add]) }).map((e) => [e.kind, e.branch]), [['unclear', 'feat/w']]);
});
test('folder and branch are gone: a commit someone else made meanwhile on the branch the record names is not taken', (t) => {
  const w = world(t), add = w.run('git worktree add -q -b feat/w ../w'), during = () => w.git('commit', '-q', '--allow-empty', '-m', 'of somebody');
  const r = w.run('git commit -q --allow-empty -F ../m', { cwd: join(w.root, 'w'), branch: 'main', ok: true, during }); w.run('git worktree remove ../w && git branch -q -D feat/w');
  assert.deepEqual(stepEvidence({ repo: w.dir, runs: [add, r] }).map((e) => [e.sha, e.kind, e.branch]), [[null, 'unclear', 'feat/w']]);
});
test('folder and branch are gone: unclear, with the branch the record names', (t) => {
  const w = world(t), r = [w.run('git worktree add -q -b feat/w ../w'), w.run('git commit -q --allow-empty -m "add w"', { cwd: join(w.root, 'w'), branch: 'feat/w' }), w.run('git worktree remove ../w && git branch -q -D feat/w && git reflog expire --expire=now --all')];
  assert.deepEqual(w.of(r).filter((e) => e.t === 'commit').map((e) => [e.sha, e.kind, e.branch, e.said, e.to > e.from]), [[null, 'unclear', 'feat/w', [sha256('add w').slice(0, 16)], true]]);
});

const other = (w) => { w.git('switch', '-q', '-c', 'feat/p'); w.git('commit', '-q', '--allow-empty', '-m', 'by a person'); const tip = w.head(); w.git('switch', '-q', 'main'); return tip; };
const done = (w, command, o = {}) => w.of({ ...w.run('true', o), command });
test('acting on a pull request by number took part; looking at it did not', (t) => {
  const w = world(t);
  assert.deepEqual(acts(done(w, 'gh pr diff 12 | head; gh pr review 12 --approve -b ok; gh pr merge 13 --squash')), [['diff', 12], ['review', 12], ['merge', 13]]);
  assert.deepEqual(acts(done(w, 'gh pr comment https://github.com/o/r/pull/14 --body hi')), [['comment', 14]]);
  assert.deepEqual(acts(done(w, 'gh api repos/o/r/pulls/15/reviews -X POST -f event=APPROVE')), [['review', 15]]);
  assert.deepEqual(done(w, 'gh pr view 12; gh pr list; gh pr checks 12; gh api repos/o/r/pulls/15/reviews; echo "gh pr merge 9"'), []);
  assert.deepEqual(done(w, 'gh pr diff 12', { ok: false }), []);
});
test('a pull request number typed in another repository is not this project\'s; a revert is a commit', (t) => {
  const w = world(t); w.run('git init -q ../other');
  assert.deepEqual(done(w, 'cd ../other && gh pr diff 12'), []);
  assert.deepEqual(commits(w.of(w.run('echo x > r && git add r && git commit -q -m "one more" && git revert --no-edit HEAD'))).map((x) => x[1]), ['wrote', 'wrote']);
});
test('an act names the repository when the command does', (t) => {
  const w = world(t);
  assert.deepEqual(done(w, 'gh pr diff 12 -R o/other').map((e) => e.repo), ['o/other']); assert.deepEqual(done(w, 'gh pr diff https://github.com/o/r/pull/3').map((e) => e.repo), ['o/r']); assert.deepEqual(done(w, 'gh pr diff 3').map((e) => e.repo), [null]);
});
test('reading a branch\'s diff, checking it out or testing it took part, held by its commit and not its name', (t) => {
  const w = world(t), tip = other(w);
  assert.deepEqual(acts(w.of(w.run('git diff main...feat/p'))), [['diff', tip]]);
  assert.deepEqual(acts(w.of(w.run('git checkout -q feat/p'))), [['checkout', tip]]);
  assert.deepEqual(acts(done(w, 'npm test -- --watch=false')), [['test', tip]]);
  assert.deepEqual(acts(done(w, './gradlew assembleDebug')), [['test', tip]]);
});
test('sitting in a checkout, listing branches, or working on the default branch is not taking part', (t) => {
  const w = world(t); other(w); w.git('branch', 'feat/fresh');
  assert.deepEqual(done(w, 'npm test; git diff; git diff HEAD~1; git checkout main; git checkout feat/fresh'), []);
  w.git('switch', '-q', 'feat/p');
  assert.deepEqual(done(w, 'pwd; ls; git branch -a; git log feat/p; git show feat/p; git status; npm install; git checkout -- f'), []);
});
