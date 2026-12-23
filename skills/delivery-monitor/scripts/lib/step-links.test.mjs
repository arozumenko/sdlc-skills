// What an agent's own commands prove about commits and pull requests. Every command below really runs, in a real repository;
// only the clock is set by hand. The written expectation is the rule: no evidence means an empty list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from './paths.mjs';
import { within } from './git.mjs';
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
  assert.deepEqual(done(w, 'gh pr diff 12 -R o/other').map((e) => e.repo), ['o/other']); assert.deepEqual(done(w, 'gh pr diff https://github.com/o/r/pull/3').map((e) => e.repo), ['github.com/o/r']); assert.deepEqual(done(w, 'gh pr diff 3').map((e) => e.repo), [null]);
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

test('a command that may not have run proves nothing', (t) => {
  const w = world(t); assert.deepEqual(acts(done(w, 'false && gh pr review 13 --approve || true')), []); assert.deepEqual(acts(done(w, 'cd . && gh pr review 13 --approve; ls')), [['review', 13]]);
});
test('a repository named in any way is kept; one named in the environment leaves the number unknown', (t) => {
  const w = world(t), repo = (c) => done(w, c).map((e) => [e.pr, e.repo]);
  for (const c of ['gh pr diff 42 --repo=x/y', 'gh pr diff 42 -R x/y', 'gh pr diff 42 -Rx/y', 'gh pr -R x/y diff 42', 'gh -R x/y pr diff 42']) assert.deepEqual(repo(c), [[42, 'x/y']], c);
  for (const c of ['GH_REPO=x/y gh pr diff 42', 'export GH_REPO=x/y; gh pr diff 42']) assert.deepEqual(repo(c), [], c);
});
test('a message that only starts with somebody else\'s is not theirs', (t) => {
  const w = world(t), r = w.run('git commit -q -m "fix docs"', { during: () => w.git('commit', '-q', '--allow-empty', '-m', 'fix') }); assert.deepEqual(commits(w.of(r)), []);
});
test('an act on a branch is about the tip it had then', (t) => {
  const w = world(t), tip = other(w), r = w.run('git diff main...feat/p'); w.run('true'); w.git('switch', '-q', 'feat/p'); w.git('commit', '-q', '--allow-empty', '-m', 'later'); w.git('switch', '-q', 'main');
  assert.deepEqual(acts(w.of(r)), [['diff', tip]]); w.git('branch', '-q', '-D', 'feat/p'); w.run('true'); w.git('branch', 'feat/p', 'main~0'); assert.deepEqual(acts(w.of(r)), []);
});
test('an act keeps its time', (t) => { const w = world(t), r = { ...w.run('true'), command: 'gh pr diff 12' }; assert.equal(w.of(r)[0].at, r.start); });
test('many test runs at one tip ask git once', (t) => {
  const w = world(t); w.git('switch', '-q', '-c', 'feat/t'); w.git('commit', '-q', '--allow-empty', '-m', 'x'); const one = { ...w.run('true'), command: 'npm test' }, log = join(w.root, 'calls'), bin = join(w.root, 'bin'); mkdirSync(bin);
  const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim(); writeFileSync(join(bin, 'git'), `#!/bin/sh\necho x >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 }); const path = process.env.PATH; process.env.PATH = `${bin}:${path}`;
  try { assert.equal(w.of(...Array(100).fill(one)).length, 1); } finally { process.env.PATH = path; } const calls = readFileSync(log, 'utf8').length / 2; assert.ok(calls < 25, `${calls} git calls`);
});
test('steps read one after another share what git said, not each other\'s evidence', (t) => {
  const w = world(t), a = w.run('git commit -q --allow-empty -m "a1" && git commit -q --amend --allow-empty -m "a2"'), b = w.run('git commit -q --allow-empty -m "b1"'), cache = {};
  const of = (r, o) => stepEvidence({ repo: w.dir, runs: [r], ...o }), alone = [of(a), of(b)]; assert.deepEqual([of(a, { cache }), of(b, { cache }), of(a, { cache })], [...alone, alone[0]]); assert.equal(of(b, { cache }).length, 1);
  const git = process.env.PATH; process.env.PATH = '/nowhere'; try { assert.deepEqual(of(b, { cache }), alone[1]); } finally { process.env.PATH = git; }
});
test('git answers but its log cannot be read: an error, not "no commits"', (t) => {
  const w = world(t), r = w.run('git commit -q --allow-empty -m "one"'), bin = join(w.root, 'bin'); mkdirSync(bin); const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in *reflog*) kill -9 $$;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 }); const path = process.env.PATH; process.env.PATH = `${bin}:${path}`;
  try { assert.throws(() => w.of(r), /git reflog/); } finally { process.env.PATH = path; }
});
test('git dropped the old entries of the folder\'s log: the commit is kept by its message, without a branch', (t) => {
  const w = world(t), r = w.run('git commit -q --allow-empty -m "long ago"'); w.git('reflog', 'expire', '--expire=now', '--all'); const at = (days) => stepEvidence({ repo: w.dir, runs: [r], now: r.start + days * 86_400_000 }).map((e) => [e.sha, e.kind, e.how, e.branch, e.said]);
  assert.deepEqual(at(1), []); assert.deepEqual(at(40), [[null, 'unclear', 'not in log', null, [sha256('long ago').slice(0, 16)]]]);
});

test('one command, two commits with its message: neither is certain; an id in the output is', (t) => {
  const w = world(t), twin = (o) => w.run(`git commit ${o} --allow-empty -m "Fix"`, { during: () => w.git('commit', '-q', '--allow-empty', '-m', 'Fix') });
  assert.deepEqual(commits(w.of(twin('-q'))).map((c) => c[1]), ['unclear', 'unclear']); assert.deepEqual(commits(w.of(twin(''))).map((c) => c[1]), ['wrote', 'unclear']);
});
test('a folder that could not be entered: what came after it did not run', (t) => {
  const w = world(t); assert.deepEqual(w.of({ ...w.run('cd /nowhere-at-all && gh pr diff 7; true') }), []); assert.deepEqual(w.of(w.run('mkdir / 2>/dev/null && gh pr diff 7; true')), []);
});
test('options before the number of a pull request, and a target that is not known', (t) => {
  const w = world(t); other(w); w.git('switch', '-q', 'feat/p'); assert.deepEqual(acts(done(w, 'gh pr diff --color never 7')), [['diff', 7]]); assert.deepEqual(acts(done(w, 'gh pr review --approve -b "looks 3" 7')), [['review', 7]]);
  assert.deepEqual(acts(done(w, 'gh pr diff --color never "$N"')), []); assert.deepEqual(acts(done(w, 'gh pr review --approve -b "good"')), []);
});
test('the host of a named repository is kept, and a git folder given by option is not this one', (t) => {
  const w = world(t), repo = (c) => done(w, c).map((e) => [e.pr, e.repo]);
  assert.deepEqual(repo('gh pr diff 7 -R git.example.com/o/r'), [[7, 'git.example.com/o/r']]); assert.deepEqual(repo('gh pr diff https://git.example.com/o/r/pull/7'), [[7, 'git.example.com/o/r']]); assert.deepEqual(repo('gh pr diff 7 -R github.com/o/r'), [[7, 'github.com/o/r']]);
  const r = w.run('true', { during: () => w.git('commit', '-q', '--allow-empty', '-m', 'Fix') }); assert.deepEqual(w.of({ ...r, command: 'git --git-dir=/other/.git commit -qm Fix' }), []);
});
test('a test belongs to the branch that was checked out when it ran', (t) => {
  const w = world(t), tip = other(w); w.git('switch', '-q', '-c', 'feat/q'); w.git('commit', '-q', '--allow-empty', '-m', 'q'); const q = w.head(), at = (c) => { w.run('true'); w.git('switch', '-q', 'feat/q'); const r = w.run(c.replace('npm test', 'true')); return acts(w.of({ ...r, command: c })).filter((a) => a[0] === 'test'); };
  assert.deepEqual(at('npm test && git switch -q feat/p'), [['test', q]]); assert.deepEqual(at('git switch -q feat/p && npm test'), [['test', tip]]); assert.deepEqual(at('git switch -q main && npm test && git switch -q feat/p'), []);
});
test('a branch tested before it was merged is still known after', (t) => {
  const w = world(t); w.git('switch', '-q', '-c', 'feat/m'); w.git('commit', '-q', '--allow-empty', '-m', 'work'); const tip = w.head(), r = { ...w.run('true'), command: 'npm test' }; w.run('true'); w.git('switch', '-q', 'main'); w.git('merge', '-q', 'feat/m');
  assert.deepEqual(acts(w.of(r)), [['test', tip]]);
});
const fakeGit = (w, body, work) => { const bin = join(w.root, `bin${Math.random()}`); mkdirSync(bin); const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), path = process.env.PATH; writeFileSync(join(bin, 'git'), `#!/bin/sh\n${body}\nexec '${real}' "$@"\n`, { mode: 0o755 }); process.env.PATH = `${bin}:${path}`; try { return work(); } finally { process.env.PATH = path; } };
test('a slow git is cut off at the time limit, and the caller is told', (t) => {
  const w = world(t), r = w.run('git commit -q --allow-empty -m "one"'); let told = null; const began = Date.now();
  fakeGit(w, 'case "$*" in *reflog*) exec sleep 20;; esac', () => within(1500, () => assert.deepEqual(stepEvidence({ repo: w.dir, runs: [r], onPartial: (...x) => { told = x; } }), []))); assert.deepEqual(told, [0, 1, 'out of time']); assert.ok(Date.now() - began < 6000);
});
test('git says it cannot read the log: an error', (t) => {
  const w = world(t), r = w.run('git commit -q --allow-empty -m "one"'); fakeGit(w, 'case "$*" in *reflog*) echo "fatal: unable to read log" >&2; exit 128;; esac', () => assert.throws(() => w.of(r), /git reflog.*unable to read log/));
});
test('a test between two switches is not one of the branch it started and ended on', (t) => {
  const w = world(t); other(w); w.git('switch', '-q', '-c', 'feat/q'); w.git('commit', '-q', '--allow-empty', '-m', 'q'); w.run('true');
  const r = w.run('git switch -q feat/p && true && git switch -q -'); assert.deepEqual(acts(w.of({ ...r, command: 'git switch -q feat/p && npm test && git switch -q -' })).filter((a) => a[0] === 'test'), []);
});
test('one folder git cannot read: what the other calls proved is kept, and the caller is told', (t) => {
  const w = world(t), bad = join(w.root, 'bad'); w.git('worktree', 'add', '-q', '-b', 'feat/bad', bad); const a = w.run('git commit -q --allow-empty -m "one"'), b = w.run('git commit -q --allow-empty -m "two"', { cwd: bad }), c = w.run('git commit -q --allow-empty -m "three"'); let told = null;
  fakeGit(w, `case "$*" in *"${bad} reflog"*) echo "fatal: unable to read log" >&2; exit 128;; esac`, () => assert.equal(commits(stepEvidence({ repo: w.dir, runs: [a, b, c], onPartial: (...x) => { told = x; } })).length, 2)); assert.deepEqual(told.slice(0, 2), [2, 3]); assert.match(told[2], /unable to read log/);
});
test('a commit known by its id uses up its command: another at that time is not its own', (t) => {
  const w = world(t); w.file('m'); writeFileSync(join(w.root, 'msg'), 'mine'); const r = w.run('git commit --allow-empty -F ../msg && true', { during: () => w.git('commit', '-q', '--allow-empty', '-m', 'by a person') });
  assert.deepEqual(commits(w.of(r)), [[w.head('HEAD~1'), 'wrote']]);
});
test('a host given to gh in any way is kept, or the number is not known', (t) => {
  const w = world(t), repo = (c) => done(w, c).map((e) => e.repo);
  for (const c of ['gh api --hostname=git.example.com repos/o/r/pulls/7/files', 'gh api --hostname git.example.com repos/o/r/pulls/7/files']) assert.deepEqual(repo(c), ['git.example.com/o/r'], c);
  assert.deepEqual(repo('GH_HOST=git.example.com gh pr diff 7 -R o/r'), []); assert.deepEqual(repo('GH_HOST=x.example.com gh pr diff 7 -R git.example.com/o/r'), ['git.example.com/o/r']);
});
test('a submodule is another repository', (t) => {
  const w = world(t), lib = join(w.root, 'lib'); execFileSync('git', ['init', '-q', '-b', 'main', lib], { env: BASE }); execFileSync('git', ['-C', lib, 'commit', '-q', '--allow-empty', '-m', 'l'], { env: BASE });
  execFileSync('git', ['-C', w.dir, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', lib, 'vendor'], { env: BASE }); assert.deepEqual(done(w, 'cd vendor && gh pr diff 7'), []); assert.deepEqual(w.of(w.run('cd vendor && git commit -q --allow-empty -m "x"')), []);
});
test('an endpoint that names another repository in part is not this one\'s', (t) => {
  const w = world(t), at = (c) => done(w, c).map((e) => [e.pr, e.repo]); for (const c of ['gh api repos/{owner}/other/pulls/7/files', 'gh api --hostname git.example.com repos/{owner}/{repo}/pulls/7/files']) assert.deepEqual(at(c), [], c); assert.deepEqual(at('gh api repos/{owner}/{repo}/pulls/7/files'), [[7, null]]);
});
test('asking for help is not taking part', (t) => {
  const w = world(t); other(w); w.git('switch', '-q', 'feat/p'); for (const c of ['gh pr review --help', 'gh pr diff 7 -h', 'pytest --help']) assert.deepEqual(done(w, c), [], c);
});
test('a commit command that may not have run, with a message nobody can see: somebody else\'s commit is not certain', (t) => {
  const w = world(t), r = w.run('false && git commit -q --allow-empty -F msg; true', { during: () => w.git('commit', '-q', '--allow-empty', '-m', 'by a person') }); assert.deepEqual(commits(w.of(r)).map((c) => c[1]), ['unclear']);
});
test('a test before the branch was moved elsewhere is about what it was before', (t) => {
  const w = world(t), tip = other(w); w.git('switch', '-q', '-c', 'feat/q'); w.git('commit', '-q', '--allow-empty', '-m', 'q'); const q = w.head(); w.run('true');
  const r = w.run(`true && git reset -q --hard ${tip}`); assert.deepEqual(acts(w.of({ ...r, command: `npm test && git reset -q --hard ${tip}` })), [['test', q]]);
});
test('more acts than are kept: the caller is told', (t) => {
  const w = world(t), r = { ...w.run('true'), command: Array.from({ length: 1100 }, (_, i) => `gh pr diff ${i + 1}`).join('\n') }; let told = null; const ev = stepEvidence({ repo: w.dir, runs: [r], onPartial: (...x) => { told = x[2]; } }); assert.ok(ev.length >= 1000 && ev.length < 1100); assert.match(told, /acts/);
});
test('a pull request that gh had to look up itself is not known here: the local branch may be an old one', (t) => {
  const w = world(t); other(w); w.git('switch', '-q', 'feat/p'); for (const c of ['gh pr diff', 'gh pr diff feat/p', 'gh pr merge --squash']) assert.deepEqual(done(w, c), [], c);
});
test('installing packages or asking for a version is not testing', (t) => {
  const w = world(t), tip = other(w); w.git('switch', '-q', 'feat/p'); for (const c of ['npm ci --ignore-scripts', 'npx tsc --version', 'npx tsc -v', 'pytest -V',
    'npx playwright install chromium', 'npx playwright-cli open https://x.test', './gradlew dependencies', './gradlew -p test-app dependencies', './gradlew --stop', 'mvn dependency:tree', 'mvn -pl test-utils dependency:tree',
    'xcodebuild -list', 'bundle exec rake db:migrate', 'npm run test:install', 'pytest --help',
    'npx tsc --showConfig', 'npx jest -v', 'npx eslint -v', 'npx vitest list', 'npx tsc --init', 'ruff rule F401', 'npx jest --listTests', 'npx playwright test --list', 'pytest --collect-only', 'npx eslint --print-config a.js', './gradlew test --dry-run', 'make -n test', 'swiftlint rules']) assert.deepEqual(done(w, c), [], c);
  for (const c of ['npm run ci', 'npx tsc --noEmit', 'pytest -v']) assert.deepEqual(acts(done(w, c)), [['test', tip]], c);
});

test('building, checking and testing count as a test of the checked-out change', (t) => {
  const w = world(t), tip = other(w); w.git('switch', '-q', 'feat/p');
  for (const c of ['npx playwright test a.spec.ts', './gradlew :app:testDebugUnitTest --tests X', './gradlew clean build -x lint', './gradlew ktlintCheck', 'mvn -q verify', 'mvn surefire:test', 'xcodebuild -scheme A test', 'bundle exec rake', 'bundle exec rspec', 'npm test', 'npm run test:e2e', 'npx tsc --noEmit', 'npx tsc -p .', 'npx tsc --listFiles', 'npx jest a.test.js', 'pytest -v', 'ruff check .', 'ruff format --check .', 'swiftlint', 'swiftlint lint --strict', 'make -j4 check'])
    assert.deepEqual(acts(done(w, c)), [['test', tip]], c);
});
