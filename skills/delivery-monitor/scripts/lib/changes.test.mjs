// Which change each piece of evidence belongs to. Pull requests join on commits; a branch name alone never joins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { directCommits, linkSteps, readPullRequests } from './changes.mjs';
import { sha256 } from './paths.mjs';

const sha = (c) => c.repeat(40), T = Date.parse('2026-11-02T10:00:00Z'), iso = (min) => new Date(T + min * 60_000).toISOString();
const pr = (number, shas, o = {}) => ({ number, title: `PR ${number}`, head: `feat/${number}`, base: 'main', state: 'MERGED', created: iso(0), ended: iso(60), mergeSha: sha('f').slice(0, 38) + String(number).padStart(2, '0'), commits: shas.map((s) => ({ sha: s, at: T, subject: `c ${s[0]}` })), ...o });
const commit = (s, kind = 'wrote', o = {}) => ({ t: 'commit', sha: s, kind, at: T, branch: 'b', ...o });
const step = (...evidence) => new Map([['claude:s:a', { step: 'claude:s:a', evidence }]]);
const links = (steps, prs, direct = []) => linkSteps(steps, { defaultBranch: 'main', repository: 'o/r', prs, direct }).map((l) => [l.change.number ?? l.change.sha, l.kind]);

test('a commit in one merged pull request', () => assert.deepEqual(links(step(commit(sha('1'))), [pr(1, [sha('1')]), pr(2, [sha('2')])]), [[1, 'wrote']]));
test('one step, two pull requests: linked to both and shared', () => {
  const l = linkSteps(step(commit(sha('1')), commit(sha('2'))), { defaultBranch: 'main', repository: 'o/r', prs: [pr(1, [sha('1')]), pr(2, [sha('2')])], direct: [] });
  assert.deepEqual(l.map((x) => [x.change.number, x.kind, x.shared]), [[1, 'wrote', true], [2, 'wrote', true]]);
});
test('one commit in two merged pull requests is unclear for both; in a closed one and a merged one it is not', () => {
  assert.deepEqual(links(step(commit(sha('1'))), [pr(1, [sha('1')]), pr(2, [sha('1')])]), [[1, 'unclear'], [2, 'unclear']]);
  assert.deepEqual(links(step(commit(sha('1'))), [pr(1, [sha('1')], { state: 'CLOSED' }), pr(2, [sha('1')])]), [[1, 'wrote'], [2, 'wrote']]);
});
test('rebased and amended after the step: followed through what git\'s log said replaced it, also when another step saw it', () => {
  const steps = step(commit(sha('1'))); steps.set('claude:s:b', { step: 'claude:s:b', evidence: [{ t: 'replaced', from: sha('1'), to: sha('2') }, { t: 'replaced', from: sha('2'), to: sha('3') }] });
  assert.deepEqual(links(steps, [pr(1, [sha('3')])]), [[1, 'wrote']]);
});
test('a pull request into another branch: followed to the one that brought it to the default branch, squashed or not', () => {
  const inner = pr(1, [sha('1')], { base: 'mission', mergeSha: sha('9') });
  assert.deepEqual(links(step(commit(sha('1'))), [inner, pr(2, [sha('9')])]), [[1, 'wrote'], [2, 'wrote']]);
  assert.deepEqual(links(step({ t: 'act', verb: 'review', pr: 1, repo: null }), [inner, pr(2, [sha('9')])]), [[1, 'took part'], [2, 'took part']]);
});
test('a reused branch name never links', () => assert.deepEqual(links(step(commit(sha('1'), 'wrote', { branch: 'feat/2' })), [pr(2, [sha('2')])]), []));
test('acts link by number in this repository only, or by the tip they were made on', () => {
  assert.deepEqual(links(step({ t: 'act', verb: 'diff', pr: 1, repo: null }), [pr(1, [sha('1')])]), [[1, 'took part']]);
  assert.deepEqual(links(step({ t: 'act', verb: 'diff', pr: 1, repo: 'O/R' }), [pr(1, [sha('1')])]), [[1, 'took part']]);
  assert.deepEqual(links(step({ t: 'act', verb: 'diff', pr: 1, repo: 'o/other' }), [pr(1, [sha('1')])]), []);
  assert.deepEqual(links(step({ t: 'act', verb: 'test', sha: sha('1') }), [pr(1, [sha('1'), sha('2')])]), [[1, 'took part']]);
});
test('writing outranks taking part; an unclear commit does not', () => {
  const act = { t: 'act', verb: 'diff', pr: 1, repo: null };
  assert.deepEqual(links(step(act, commit(sha('1'))), [pr(1, [sha('1')])]), [[1, 'wrote']]); assert.deepEqual(links(step(act, commit(sha('1'), 'unclear')), [pr(1, [sha('1')])]), [[1, 'took part']]);
});
test('a commit whose log is gone: found by its message and time, else it stays without a change', () => {
  const lost = (o) => commit(null, 'unclear', { how: 'log gone', branch: 'feat/1', from: T - 1000, to: T + 1000, said: [sha256('c 1').slice(0, 16)], ...o });
  assert.deepEqual(links(step(lost()), [pr(1, [sha('1')])]), [[1, 'wrote']]);
  assert.deepEqual(links(step(lost({ said: [] })), [pr(1, [sha('1')])]), []); assert.deepEqual(links(step(lost({ from: T + 5000, to: T + 6000 })), [pr(1, [sha('1')])]), []);
  assert.deepEqual(links(step(lost()), [], [{ sha: sha('1'), at: T, authored: T, subject: 'c 1', shas: [sha('1')] }]), [[sha('1'), 'wrote']]);
  const twin = { sha: sha('2'), at: T, subject: 'c 1' }; assert.deepEqual(links(step(lost()), [pr(1, [sha('1')]), pr(2, [], { commits: [twin] })]), [[1, 'unclear'], [2, 'unclear']], 'it fits two commits');
  const two = step(lost()); two.set('claude:s:b', { step: 'claude:s:b', evidence: [lost()] }); assert.deepEqual(links(two, [pr(1, [sha('1')])]), [[1, 'unclear'], [1, 'unclear']], 'two steps fit one commit');
  two.set('claude:s:b', { step: 'claude:s:b', evidence: [commit(sha('1'))] }); assert.deepEqual(linkSteps(two, { defaultBranch: 'main', repository: 'o/r', prs: [pr(1, [sha('1')])], direct: [] }).map((l) => [l.step, l.kind]), [['claude:s:b', 'wrote']], 'another step proved it is its own');
});
test('a commit straight to the default branch is a change of its own', () => assert.deepEqual(links(step(commit(sha('1'))), [], [{ sha: sha('1'), at: T, subject: 'x', shas: [sha('1')] }]), [[sha('1'), 'wrote']]));

test('direct commits: those on the default branch that no pull request brought, by merge, squash or rebase', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dm-chg-'))); t.after(() => rmSync(dir, { recursive: true, force: true })); let clock = T;
  const git = (...a) => { clock += 60_000; const d = new Date(clock).toISOString(); return execFileSync('git', ['-C', dir, ...a], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x', GIT_AUTHOR_DATE: d, GIT_COMMITTER_DATE: d }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); };
  const c = (f) => { writeFileSync(join(dir, f), f); git('add', '-A'); git('commit', '-q', '-m', `add ${f}`); return git('rev-parse', 'HEAD'); };
  const info = (...range) => git('log', '--reverse', '--format=%H%x1f%at%x1f%s', ...range).split('\n').map((l) => { const [s, at, subject] = l.split('\x1f'); return { sha: s, at: Number(at) * 1000, subject }; });
  git('init', '-q', '-b', 'main'); const first = c('first');
  git('switch', '-q', '-c', 'one'); c('a'); git('switch', '-q', 'main'); git('merge', '-q', '--no-ff', '--no-edit', 'one'); const p1 = pr(1, [], { mergeSha: git('rev-parse', 'HEAD'), commits: info('main^1..one') });
  git('switch', '-q', '-c', 'two'); c('b'); c('b2'); const two = info('main..two'); git('switch', '-q', 'main'); git('merge', '-q', '--squash', 'two'); git('commit', '-q', '-m', 'two (#2)'); const p2 = pr(2, [], { mergeSha: git('rev-parse', 'HEAD'), commits: two });
  git('switch', '-q', '-c', 'three', 'main~1'); c('d'); c('e'); const three = info('main..three'); git('switch', '-q', '-c', 'x', 'three'); git('rebase', '-q', 'main'); git('switch', '-q', 'main'); git('merge', '-q', '--ff-only', 'x'); const p3 = pr(3, [], { mergeSha: git('rev-parse', 'HEAD'), commits: three });
  const mine = c('direct'); git('switch', '-q', '-c', 'local'); const inside = c('g'); git('switch', '-q', 'main'); git('merge', '-q', '--no-ff', '--no-edit', 'local'); const merge = git('rev-parse', 'HEAD');
  const d = directCommits(dir, 'main', [p1, p2, p3]);
  assert.deepEqual(d.map((x) => x.sha), [first, mine, merge]); assert.deepEqual(d.at(-1).shas.sort(), [merge, inside].sort(), 'a branch merged without a pull request brings its commits');
});

test('pull requests come from gh, with every commit; a list that may be cut short is refused', () => {
  const list = [{ number: 7, title: 't', headRefName: 'h', baseRefName: 'main', state: 'MERGED', createdAt: iso(0), closedAt: iso(5), mergedAt: iso(5), mergeCommit: { oid: sha('9') }, headRefOid: sha('1') }], calls = [];
  const exec = (cmd, args) => { calls.push(args.slice(0, 2).join(' ')); if (args[0] === 'repo') return JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' }, url: 'https://github.com/o/r' }); if (args[0] === 'pr' && args[1] === 'list') return JSON.stringify(args.includes('merged') ? list : []); return JSON.stringify({ data: { repository: { defaultBranchRef: { target: { oid: sha('8') } }, p7: { commits: { totalCount: 1, nodes: [{ commit: { oid: sha('1'), authoredDate: iso(0), message: 'one\n\nmore' } }] } } } } }); };
  const r = readPullRequests('/x', { exec, since: iso(-60) });
  assert.deepEqual(r, { repository: 'o/r', host: 'github.com', defaultBranch: 'main', tip: sha('8'), prs: [{ number: 7, title: 't', head: 'h', base: 'main', state: 'MERGED', created: iso(0), ended: iso(5), mergeSha: sha('9'), commits: [{ sha: sha('1'), at: T, subject: 'one' }] }] });
  assert.throws(() => readPullRequests('/x', { exec: (c, a) => (a[1] === 'list' ? JSON.stringify(Array(1000).fill(list[0])) : exec(c, a)), since: null }), /may be incomplete/);
  assert.throws(() => readPullRequests('/x', { exec: () => { throw new Error('no gh'); } }), /gh/);
});
test('more pull requests than one list holds are read in slices of time', () => {
  const all = Array.from({ length: 2500 }, (_, i) => ({ number: i + 1, title: 't', headRefName: 'h', baseRefName: 'main', state: 'MERGED', createdAt: iso(0), closedAt: iso(0), mergedAt: new Date(T + i * 3_600_000).toISOString(), mergeCommit: { oid: sha('9') } })); let widest = 0;
  const exec = (cmd, a) => { if (a[0] === 'repo') return JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }); if (a[1] !== 'list') return JSON.stringify({ data: { repository: Object.fromEntries([...a.at(-1).matchAll(/p(\d+):/g)].map((m) => [m[0].slice(0, -1), { commits: { totalCount: 0, nodes: [] } }])) } });
    if (!a.includes('merged')) return '[]'; const [, from, to] = /merged:(\S+)\.\.(\S+)/.exec(a.at(-1)), hit = all.filter((p) => p.mergedAt.slice(0, 10) >= from && p.mergedAt.slice(0, 10) <= to).slice(0, 1000); widest = Math.max(widest, hit.length); return JSON.stringify(hit); };
  const r = readPullRequests('/x', { exec, since: iso(0), now: T + 2600 * 3_600_000 }); assert.equal(widest, 1000); assert.deepEqual(r.prs.map((p) => p.number).sort((a, b) => a - b), all.map((p) => p.number));
});
test('an act on a commit of two merged pull requests is unclear; one that names its pull request is not; two bases of a chain are not two', () => {
  const act = { t: 'act', verb: 'test', sha: sha('1') }, both = [pr(1, [sha('1')]), pr(2, [sha('1')])];
  assert.deepEqual(links(step(act), both), [[1, 'unclear'], [2, 'unclear']]); assert.deepEqual(links(step(act, { t: 'act', verb: 'diff', pr: 1, repo: null }), both), [[1, 'took part'], [2, 'unclear']]);
  assert.deepEqual(links(step(commit(sha('1'))), [pr(1, [sha('1')], { base: 'release' }), pr(2, [sha('1')], { base: 'release' })]), [[1, 'unclear'], [2, 'unclear']]);
  assert.deepEqual(links(step(commit(sha('1'))), [pr(1, [sha('1')], { base: 'mission', mergeSha: sha('9') }), pr(2, [sha('1'), sha('9')])]), [[1, 'wrote'], [2, 'wrote']]);
});

test('the change that brought a commit to the default branch first has it; one that only carried it along later does not', () => {
  const work = pr(1, [sha('1')], { base: 'mission', mergeSha: sha('9'), ended: iso(10) }), mission = pr(2, [sha('1'), sha('9')], { ended: iso(20) });
  const sync = pr(3, [sha('1'), sha('9')], { base: 'other', mergeSha: sha('8'), ended: iso(30) }), other = pr(4, [sha('8')], { ended: iso(40) }), late = pr(5, [sha('1')], { ended: iso(50) });
  assert.deepEqual(links(step(commit(sha('1'))), [late, other, sync, mission, work]), [[2, 'wrote'], [1, 'wrote']]);
  const early = { ...sync, ended: iso(15) }; assert.deepEqual(links(step(commit(sha('1'))), [work, mission, early, other]), [[1, 'wrote'], [2, 'wrote']], 'another branch took it along before it landed');
});
test('nothing landed yet: the first merge has the commit, a branch that took it along is unclear, and so are two open pull requests', () => {
  const work = pr(1, [sha('1')], { base: 'mission', mergeSha: sha('9'), ended: iso(10) }), open = (n, s) => pr(n, s, { state: 'OPEN', ended: null, mergeSha: null });
  assert.deepEqual(links(step(commit(sha('1'))), [work, open(2, [sha('1'), sha('9')]), pr(3, [sha('1')], { base: 'other', ended: iso(30) })]), [[1, 'wrote'], [2, 'wrote'], [3, 'unclear']]);
  assert.deepEqual(links(step(commit(sha('1'))), [open(2, [sha('1')]), open(3, [sha('1')])]), [[2, 'unclear'], [3, 'unclear']]);
});
test('a review of a change that two others took on is unclear for both', () => {
  const inner = pr(1, [sha('1')], { base: 'mission', mergeSha: sha('9'), ended: iso(10) });
  assert.deepEqual(links(step({ t: 'act', verb: 'review', pr: 1, repo: null }), [inner, pr(2, [sha('9')]), pr(3, [sha('9')])]), [[1, 'took part'], [2, 'unclear'], [3, 'unclear']]);
});
test('a number on another host is not this repository\'s', () => {
  const act = (repo) => links(step({ t: 'act', verb: 'diff', pr: 1, repo }), [pr(1, [sha('1')])]); assert.deepEqual(act('git.example.com/o/r'), []);
  assert.deepEqual(linkSteps(step({ t: 'act', verb: 'diff', pr: 1, repo: 'git.example.com/o/r' }), { defaultBranch: 'main', repository: 'o/r', host: 'git.example.com', prs: [pr(1, [])], direct: [] }).length, 1);
});
test('once landed, a merge into a branch that led nowhere is not certain', () => {
  const dead = pr(1, [sha('1')], { base: 'experimental', mergeSha: sha('7'), ended: iso(5) }), way = pr(2, [sha('1')], { base: 'release', mergeSha: sha('9'), ended: iso(10) });
  assert.deepEqual(links(step(commit(sha('1'))), [dead, way, pr(3, [sha('9')], { ended: iso(20) })]), [[1, 'unclear'], [2, 'wrote'], [3, 'wrote']]);
});
test('a direct commit that a pull request into another branch, or an open one, also lists stays a direct commit', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-ch-')); t.after(() => rmSync(dir, { recursive: true, force: true })); const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=a', '-c', 'user.email=a@x', ...a], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'direct'); const a = git('rev-parse', 'HEAD');
  for (const o of [{ base: 'other' }, { state: 'OPEN', ended: null }]) assert.deepEqual(directCommits(dir, 'main', [pr(1, [a], o)]).map((d) => d.sha), [a]); assert.deepEqual(directCommits(dir, 'main', [pr(1, [a])]), []);
});
test('a repository named with its host is that one only', () => {
  const at = (host, repo) => linkSteps(step({ t: 'act', verb: 'diff', pr: 1, repo }), { defaultBranch: 'main', repository: 'o/r', host, prs: [pr(1, [])], direct: [] }).length;
  assert.deepEqual([at('git.example.com', 'github.com/o/r'), at('github.com', 'github.com/o/r'), at('github.com', 'o/r')], [0, 1, 1]);
});
