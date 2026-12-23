// `report --trace` and `link`, end to end: real commits, transcripts of commands that really ran, a stand-in for GitHub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { main } from './delivery.mjs';
import { appendLinks } from './lib/links.mjs';
import { gap } from './lib/dispatches.mjs';
import { appendObservation, makeObservation } from './lib/events.mjs';
import { deliveryDir } from './lib/paths.mjs';
import { fileURLToPath } from 'node:url';

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };
const DAY = 86_400_000, soon = (days = 0) => new Date(Date.now() + days * DAY + 60_000).toISOString();
function project(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dm-tr-'))), repo = join(root, 'p'), config = join(root, 'claude'); t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: ENV }); execFileSync('git', ['-C', repo, 'commit', '-q', '--allow-empty', '-m', 'first'], { env: { ...ENV, GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' } });
  mkdirSync(deliveryDir(repo), { recursive: true }); writeFileSync(join(deliveryDir(repo), 'prices.json'), JSON.stringify({ models: { m: { input: 1, output: 2, cache_write: 3, cache_read: 0.1 } } }));
  let n = 0;
  const run = (command, { model = 'm', tokens = 1_000_000 } = {}) => { const at = new Date().toISOString(), id = `t${n++}`, r = spawnSync('bash', ['-c', command], { cwd: repo, env: ENV, encoding: 'utf8' });
    return [{ type: 'user', timestamp: at, cwd: repo, gitBranch: 'main', message: { role: 'user', content: 'implement it' } },
      { type: 'assistant', uuid: `u${id}`, timestamp: at, cwd: repo, gitBranch: 'main', message: { id, role: 'assistant', model, usage: { input_tokens: tokens, output_tokens: 0 }, content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } },
      { type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: r.stdout, is_error: false }] } }]; };
  const at = (file, rows) => { const path = join(config, 'projects', repo.replace(/[^a-zA-Z0-9]/g, '-'), file); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${rows.flat().map((r) => JSON.stringify(r)).join('\n')}\n`); return path; };
  const agent = (id, role, ...rows) => writeFileSync(at(`s1/subagents/agent-${id}.jsonl`, rows.flat().map((r) => ({ ...r, agentId: id }))).replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType: role }));
  const session = (...rows) => at('s1.jsonl', rows), prs = [], tip = {};
  const pr = (number, commits, o = {}) => prs.push({ number, title: `T${number}`, headRefName: `h${number}`, baseRefName: 'main', state: 'MERGED', createdAt: soon(), closedAt: soon(), mergedAt: soon(), mergeCommit: { oid: String(number).padStart(40, 'e') }, commits, ...o });
  const gh = (cmd, a) => { if (a[0] === 'repo') return JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } });
    if (a[1] === 'view') { const x = prs.find((y) => String(y.number) === a[2]); if (!x) throw new Error('no such pull request'); const { commits, old, ...rest } = x; return JSON.stringify(rest); }
    if (a[1] === 'list') return JSON.stringify(prs.filter((x) => !x.old).filter((x) => x.state.toLowerCase() === a[a.indexOf('--state') + 1]).map(({ commits, old, ...x }) => x));
    if (/defaultBranchRef/.test(a.at(-1))) return JSON.stringify({ data: { repository: { defaultBranchRef: { target: { oid: tip.sha ?? git('rev-parse', '-q', '--verify', 'HEAD') } } } } });
    return JSON.stringify({ data: { repository: Object.fromEntries(prs.map((x) => [`p${x.number}`, { commits: { totalCount: x.commits.length, nodes: x.commits.map((oid) => ({ commit: { oid, authoredDate: '2026-11-02T10:00:00Z', message: 'm' } })) } }])) } }); };
  const cli = async (argv, exec = gh) => { let out = '', err = ''; const code = await main(argv, { repo, env: { ...ENV, CLAUDE_CONFIG_DIR: config }, gh: exec, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } }); return { code, out, err }; };
  const collect = async () => { for (const how of ['--links', '--transcripts']) { const r = await cli(['backfill', how]); assert.equal(r.code, 0, r.err); } };
  const trace = async (...more) => { const r = await cli(['report', '--trace', '--json', ...more]); assert.equal(r.code, 0, r.err); return JSON.parse(r.out); };
  const trace_ = async () => JSON.parse((await cli(['report', '--trace', '--json'], () => { throw new Error('no gh'); })).out);
  const files = (kind) => readdirSync(deliveryDir(repo)).filter((f) => f.startsWith(`${kind}-`)), lines = () => files('links').flatMap((f) => readFileSync(join(deliveryDir(repo), f), 'utf8').trim().split('\n'));
  const commit = (branch, subject, o) => { git('switch', '-q', 'main'); const rows = run(`git switch -q -c ${branch} && git commit -q --allow-empty -m "${subject}"`, o), sha = git('rev-parse', 'HEAD'); git('switch', '-q', 'main'); return [rows, sha]; };
  return { root, tip, repo, git, run, agent, session, pr, prs, gh, cli, collect, trace, trace_, lines, files, commit };
}
const groupOf = (d) => Object.fromEntries(d.changes.map((c) => [c.number ?? c.subject, c.group]));
const lockHosts = (repo, targets) => writeFileSync(join(repo, '.agents', 'sdlc-skills.lock.json'), JSON.stringify({ v: 1, targets }));

const diagnose = (p, ...rows) => writeFileSync(join(deliveryDir(p.repo), 'diagnostics-x.jsonl'), rows.map(([kind, at, agent_id = null]) => `${JSON.stringify({ at, kind, session: 's1', agent_id, detail: 'x' })}\n`).join(''));

test('each merged change is in one group, by its strongest evidence', async (t) => {
  const p = project(t), [a, sa] = p.commit('a', 'one'), [b, sb] = p.commit('b', 'two'), [c, sc] = p.commit('c', 'three'), [d, sd] = p.commit('d', 'four');
  p.agent('w', 'js-dev', a); p.agent('x', 'Explore', b); p.session(c, p.run('true')); p.agent('r', 'qa-engineer', p.run('gh pr diff 4; true').map((r) => r));
  for (const [n, s] of [[1, sa], [2, sb], [3, sc], [4, sd]]) p.pr(n, [s]);
  p.pr(6, ['9'.repeat(40)]); p.pr(7, ['8'.repeat(40)], { createdAt: '2019-01-01T00:00:00Z', closedAt: '2019-01-02T00:00:00Z', mergedAt: '2019-01-02T00:00:00Z' }); await p.collect();
  appendLinks(p.repo, { step: 'claude:s1:q', role: 'qa-engineer', factory: 'feature-development', evidence: [{ t: 'act', verb: 'review', pr: 4, repo: null, at: Date.now() }] });
  p.pr(5, ['7'.repeat(40)]); appendLinks(p.repo, { step: 'claude:s1:u', role: 'js-dev', factory: 'feature-development', evidence: [{ t: 'commit', sha: '7'.repeat(40), kind: 'unclear', how: 'time', at: Date.now(), branch: null }] });
  const j = await p.trace('--since', '2018-01-01');
  assert.deepEqual(groupOf(j), { 1: 'factory wrote it', 2: 'another agent', 3: 'main session only', 4: 'factory took part', 5: 'unclear', 6: 'no link found', 7: 'cannot link', first: 'cannot link' });
  assert.match(j.changes.find((x) => x.number === 7).reason, /before links were recorded/);
  assert.deepEqual([j.totals.pull_requests, j.totals.direct_commits], [7, 1]);
  assert.deepEqual(Object.values(j.groups).reduce((n, g) => n + g.pull_requests + g.direct_commits, 0), 8, 'the groups add up to the total');
  assert.deepEqual(j.factories, [{ factory: 'feature-development', wrote: 1, took_part: 1 }]);
});
test('every step has its factory, phase, cost and tokens, and where its work went', async (t) => {
  const p = project(t), [a, sa] = p.commit('a', 'landed'), [b, sb] = p.commit('b', 'open'), [c, sc] = p.commit('c', 'dropped'), [d] = p.commit('d', 'nowhere', { model: 'nobody-knows' });
  for (const [id, rows] of Object.entries({ a, b, c, d })) p.agent(id, 'js-dev', rows); p.pr(1, [sa]); p.pr(2, [sb], { state: 'OPEN', mergedAt: null, closedAt: null }); p.pr(3, [sc], { state: 'CLOSED', mergedAt: null }); await p.collect();
  const j = await p.trace(); assert.deepEqual(Object.fromEntries(j.steps.map((s) => [s.step.split(':').pop(), s.place])), { a: 'merged change', b: 'open change', c: 'change closed without a merge', d: 'no change' });
  assert.deepEqual(j.work.map((w) => [w.who, w.inferred, w.phase, w.steps, w.cost_usd, w.tokens, w.without_cost]), [['feature-development', 4, 'build', 4, 3, 4_000_000, 1]]);
  assert.deepEqual(j.places, { 'merged change': 1, 'open change': 1, 'change closed without a merge': 1, 'another branch': 0, unclear: 0, 'no change': 1 });
  const md = (await p.cli(['report', '--trace'])).out; assert.match(md, /1 without a cost/); assert.match(md, /factory is inferred/i);
});
test('only the period counts, its end excluded; housekeeping is counted, marked and listed', async (t) => {
  const p = project(t), [a, sa] = p.commit('a', 'some work'); p.agent('a', 'js-dev', a); p.pr(1, [sa], { title: 'chore: x' }); p.pr(2, ['9'.repeat(40)], { mergedAt: soon(40), closedAt: soon(40) }); await p.collect();
  const j = await p.trace('--since', soon(-1), '--until', soon(5)); assert.deepEqual(groupOf(j), { 1: 'factory wrote it' }); assert.equal(j.changes[0].housekeeping, true); assert.equal(j.totals.housekeeping, 1);
  assert.match((await p.cli(['report', '--trace', '--since', soon(-1)])).out, /#1 .*housekeeping.*js-dev/);
  assert.equal((await p.trace('--since', soon(5), '--until', soon(9))).steps.length, 0);
});
test('without GitHub the report counts commits and says what it cannot see; a list cut short gives no data', async (t) => {
  const p = project(t); p.agent('a', 'js-dev', p.run('git commit -q --allow-empty -m "straight"')); await p.collect();
  const none = () => { throw new Error('gh: not found'); }, r = await p.cli(['report', '--trace', '--json'], none); assert.equal(r.code, 0, r.err); const j = JSON.parse(r.out);
  assert.equal(j.source.kind, 'commits'); assert.match(j.source.reason, /gh: not found/); assert.equal(groupOf(j).straight, 'factory wrote it');
  const md = (await p.cli(['report', '--trace'], none)).out; assert.match(md, /squash/); assert.match(md, /gh: not found/); assert.doesNotMatch(md, /pull requests: 0/i);
  const full = Array.from({ length: 1000 }, (_, i) => ({ number: i + 1, title: 't', headRefName: 'h', baseRefName: 'main', state: 'MERGED', createdAt: soon(), closedAt: soon(), mergedAt: soon(), mergeCommit: null }));
  const cut = await p.cli(['report', '--trace', '--json'], (c, a) => (a[1] === 'list' ? JSON.stringify(full) : p.gh(c, a))); assert.equal(cut.code, 0, cut.err); const k = JSON.parse(cut.out);
  assert.deepEqual([k.source.kind, k.changes, k.groups, k.factories], ['no data', null, null, null]); assert.match(k.source.reason, /incomplete/); assert.equal(k.steps.length, 1, 'the steps are still shown'); assert.match((await p.cli(['report', '--trace'], (c, a) => (a[1] === 'list' ? JSON.stringify(full) : p.gh(c, a)))).out, /no data/);
});
test('what the report cannot see is said: other people, other hosts, lost evidence, commits of a person\'s edits', async (t) => {
  const p = project(t); p.agent('a', 'js-dev', p.run('ls')); await p.collect(); lockHosts(p.repo, ['claude', 'codex', 'cursor']);
  writeFileSync(join(deliveryDir(p.repo), 'events-somebody-else.jsonl'), ''); writeFileSync(join(deliveryDir(p.repo), 'diagnostics-x.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), kind: 'links-failed', session: 's', agent_id: 'q', detail: 'x' })}\n`);
  const j = await p.trace(); assert.equal(j.gaps.people_without_steps, 1); assert.equal(j.gaps.links_failed, 1);
  assert.deepEqual(j.gaps.hosts.map((h) => [h.host, h.sees]), [['claude', 'step and role'], ['codex', 'step without role'], ['cursor', 'nothing']]);
  const md = (await p.cli(['report', '--trace'])).out; for (const re of [/steps are not on this machine/, /cursor: no step/, /does not mean.*by hand/, /left in the folder/]) assert.match(md, re);
  const doctor = await p.cli(['doctor']); assert.match(doctor.out, /steps not on this machine: 1/);
});
test('links switched off: no change is called unlinked', async (t) => {
  const p = project(t); p.agent('a', 'js-dev', p.run('ls')); await p.collect(); p.pr(1, ['9'.repeat(40)]); writeFileSync(join(deliveryDir(p.repo), 'profile.json'), '{"captureBranch": false}');
  const c = (await p.trace()).changes.find((x) => x.number === 1); assert.equal(c.group, 'cannot link'); assert.match(c.reason, /captureBranch/);
});
test('human time and budget limits are in the report as figures, without a verdict', async (t) => {
  const p = project(t); p.agent('a', 'js-dev', p.run('ls', { tokens: 11_000_000 })); await p.collect(); const j = await p.trace(); assert.equal(j.limits.default_dispatch.steps, 1); assert.equal(j.limits.crossed.length, 1); assert.ok('human_s' in j.time);
  const md = (await p.cli(['report', '--trace'])).out; assert.match(md, /Human and agent time/); assert.match(md, /Limits/); assert.doesNotMatch(md, /\b(?:pass|fail|Level \d|maturity)\b/i);
});
test('the old report command takes its old flags, prints the new report and says so on the error stream', async (t) => {
  const p = project(t); p.agent('a', 'js-dev', p.run('ls')); await p.collect(); writeFileSync(join(p.repo, 'd.json'), '{}');
  const r = await p.cli(['report', '--assess', '--since', soon(-3), '--until', soon(3), '--declared', 'd.json', '--prs-json', 'x.json', '--default-branch', 'main', '--codex-dir', 'nowhere']); assert.equal(r.code, 0, r.err); assert.match(r.out, /^# Work and changes/); assert.match(r.err, /--assess is replaced by --trace/);
  for (const bad of [['--html'], ['--plan', 'x'], ['--from-json', 'x'], ['--level', 'task']]) assert.equal((await p.cli(['report', '--trace', ...bad])).code, 2, bad[0]); assert.equal((await p.cli(['report', '--trace', '--since'])).code, 2); assert.equal((await p.cli(['report', '--trace', '--since', soon(3), '--until', soon(1)])).code, 2);
});

test('a project reports work of a tool the library does not know: with a factory role, without one, and twice', async (t) => {
  const p = project(t); p.pr(1, ['1'.repeat(40)]); p.pr(2, ['2'.repeat(40)]); p.agent('a', 'js-dev', p.run('ls')); await p.collect(); const n = p.lines().length;
  writeFileSync(join(p.repo, '.agents', 'sdlc-skills.lock.json'), JSON.stringify({ v: 1, targets: ['claude'], roles: { claude: { 'js-dev': { factory: 'feature-development', version: '1.0' } } } }));
  const link = (...a) => p.cli(['link', ...a]), one = ['--pr', '1', '--role', 'js-dev', '--kind', 'wrote', '--id', 'run-1']; let r = await link(...one); assert.equal(r.code, 0, r.err); assert.match(r.out, /LINKED/);
  r = await link(...one); assert.equal(r.code, 0); assert.match(r.out, /UNCHANGED/); assert.equal((await link('--pr', '2', '--role', 'helper', '--kind', 'took part', '--id', 'run-2')).code, 0); assert.equal(p.lines().length, n + 2);
  const j = await p.trace(); assert.deepEqual([groupOf(j)[1], groupOf(j)[2]], ['factory wrote it', 'another agent']); assert.deepEqual([j.groups['factory wrote it'].declared_links, j.groups['factory wrote it'].only_declared, j.groups['another agent'].declared_links], [1, 1, 1]); assert.equal(j.steps.some((s) => s.step.startsWith('declared:')), false, 'it has no cost, so it is not among the steps with one');
  assert.match((await p.cli(['report', '--trace'])).out, /#1 .*js-dev.*declared/); assert.match((await p.cli(['links', '--list'])).out, /declared:run-1#1 +declared/);
});
test('a declared commit or branch is resolved at once; what cannot be resolved, or would name someone else\'s change, is refused', async (t) => {
  const p = project(t), [, sha] = p.commit('feat/x', 'mine'); p.pr(1, [sha]); const rest = ['--role', 'r', '--factory', 'team', '--kind', 'wrote', '--id'];
  assert.equal((await p.cli(['link', '--branch', 'feat/x', ...rest, 'b'])).code, 0); assert.equal((await p.cli(['link', '--commit', sha.slice(0, 8), ...rest, 'c'])).code, 0); p.git('branch', '-q', '-D', 'feat/x');
  assert.deepEqual(p.lines().map((l) => JSON.parse(l).evidence[0].sha), [sha, sha]); assert.equal(groupOf(await p.trace())[1], 'factory wrote it'); p.git('branch', 'feat/empty');
  for (const bad of [['--branch', 'feat/empty', ...rest, 'z'], ['--branch', 'nope', ...rest, 'z'], ['--commit', 'abcdef1', ...rest, 'z'], ['--pr', 'x', ...rest, 'z'], ['--pr', '1', '--commit', sha, ...rest, 'z'], [...rest, 'z'], ['--pr', '1', '--role', 'r', '--kind', 'helped', '--id', 'z'], ['--pr', '1', '--role', 'r', '--kind', 'wrote'], ['--pr', '1', '--kind', 'wrote', '--id', 'z'], ['--pr', '1', ...rest, 'a b']])
    { const r = await p.cli(['link', ...bad]); assert.equal(r.code, 2, bad.join(' ')); assert.match(r.err, /^USAGE/); }
  assert.equal(p.lines().length, 2); assert.equal(existsSync(join(deliveryDir(p.repo), '.links.lock')), false);
});
test('a step declared and observed is one change, and the count says which links were declared', async (t) => {
  const p = project(t), [a, sha] = p.commit('a', 'some work'); p.agent('a', 'js-dev', a); p.pr(1, [sha]); await p.collect(); await p.cli(['link', '--pr', '1', '--role', 'x', '--factory', 'team', '--kind', 'wrote', '--id', 'k']);
  const j = await p.trace(); assert.equal(j.totals.pull_requests, 1); assert.deepEqual(j.factories.map((f) => [f.factory, f.wrote]), [['feature-development', 1], ['team', 1]]); assert.deepEqual([j.groups['factory wrote it'].pull_requests, j.groups['factory wrote it'].declared_links, j.groups['factory wrote it'].only_declared], [1, 1, 0]);
});
test('the skill names no company scheme: it ships facts, and each project has its own rules', () => {
  const root = fileURLToPath(new URL('..', import.meta.url)), self = fileURLToPath(import.meta.url), walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
  for (const f of walk(root)) if (f !== self) assert.doesNotMatch(readFileSync(f, 'utf8'), /\bmaturity\b|\bLevel [1-5]\b|\bR1–R\d/i, f);
});
test('a person who only wrote events here is not counted as someone else', async (t) => {
  const p = project(t); p.git('config', 'user.name', 'Me Here'); writeFileSync(join(deliveryDir(p.repo), 'events-me-here.jsonl'), ''); assert.equal((await p.trace()).gaps.people_without_steps, 0);
});

test('the direct commits are "no data", not zero, when the default branch is not here or its history is cut short', async (t) => {
  const p = project(t), [a, sha] = p.commit('a', 'some work'); p.agent('a', 'js-dev', a); p.pr(1, [sha]); await p.collect(); p.git('switch', '-q', 'a'); p.git('branch', '-q', '-D', 'main');
  let j = await p.trace(); assert.deepEqual([j.totals.pull_requests, j.totals.direct_commits, j.groups['no link found'].direct_commits], [1, null, null]); assert.match(j.source.direct_reason, /main is not in this checkout/); assert.match((await p.cli(['links', '--list'])).out, /may be missing: main is not in this checkout/);
  assert.match((await p.cli(['report', '--trace'])).out, /made straight to the branch: no data/); assert.equal((await p.trace_()).source.kind, 'no data');
  p.git('switch', '-q', '-c', 'main'); execFileSync('git', ['-C', p.repo, 'commit', '-q', '--allow-empty', '-m', 'tip'], { env: { ...ENV, GIT_COMMITTER_DATE: soon() } }); writeFileSync(join(p.repo, '.git', 'shallow'), `${p.git('rev-parse', 'HEAD')}\n`);
  j = await p.trace(); assert.equal(j.totals.direct_commits, null); assert.match(j.source.direct_reason, /shallow/);
});
test('a checkout behind the default branch on GitHub says how far it knows the direct commits, also when it has every merge', async (t) => {
  const p = project(t), [a, sha] = p.commit('a', 'some work'); p.agent('a', 'js-dev', a); p.pr(1, [sha], { mergeCommit: { oid: p.git('rev-parse', 'main') } }); await p.collect(); p.tip.sha = p.git('rev-parse', 'main'); assert.equal((await p.trace()).source.direct_reason, undefined);
  p.tip.sha = 'f'.repeat(40); const j = await p.trace(); assert.equal(j.totals.direct_commits, null); assert.match(j.source.direct_reason, /behind GitHub, known only up to 2020-01-01/);
  const k = await p.trace('--since', '2019-01-01', '--until', '2019-06-01'); assert.equal(k.totals.direct_commits, 0, 'a period it does know');
});
test('commits of a history that is cut short are in no number', async (t) => {
  const p = project(t); p.agent('a', 'js-dev', p.run('git commit -q --allow-empty -m "straight one"')); await p.collect(); execFileSync('git', ['-C', p.repo, 'commit', '-q', '--allow-empty', '-m', 'chore: tip'], { env: { ...ENV, GIT_COMMITTER_DATE: soon() } });
  writeFileSync(join(p.repo, '.git', 'shallow'), `${p.git('rev-parse', 'HEAD~1')}\n`); const j = await p.trace('--since', soon(-9)); assert.deepEqual([j.totals.direct_commits, j.totals.housekeeping, j.changes, j.factories], [null, 0, [], []]); assert.equal(j.steps[0].place, 'merged change', 'where the step went is still known');
});
test('work declared for an old change moves the start of the period, and the changes since then are all listed', async (t) => {
  const p = project(t), at = (d) => ({ mergedAt: `${d}T00:00:00Z`, closedAt: `${d}T00:00:00Z` }), list = [[1, '2026-01-05'], [2, '2026-02-01']]; for (const [n, d] of list) p.pr(n, [String(n).repeat(40)], at(d));
  const gh = (c, a) => { if (a[1] !== 'list' || !a.includes('merged')) return p.gh(c, a); const from = /merged:(\S+?)\.\./.exec(a.at(-1))[1]; return JSON.stringify(JSON.parse(p.gh(c, a)).filter((x) => x.mergedAt.slice(0, 10) >= from)); };
  await p.cli(['link', '--pr', '1', '--role', 'r', '--factory', 'team', '--kind', 'wrote', '--id', 'x']); const j = JSON.parse((await p.cli(['report', '--trace', '--json'], gh)).out);
  assert.deepEqual([j.period.since.slice(0, 10), groupOf(j)[1], groupOf(j)[2], j.time.period], ['2026-01-05', 'factory wrote it', 'cannot link', undefined]);
});
test('a recording that failed is counted, by what failed', async (t) => {
  const p = project(t); p.agent('a', 'js-dev', p.run('ls')); await p.collect(); writeFileSync(join(deliveryDir(p.repo), 'diagnostics-x.jsonl'), ['main-session-capture-failed', 'stop-hook-failed', 'stop-hook-failed'].map((kind) => `${JSON.stringify({ at: new Date().toISOString(), kind, session: 's', agent_id: null, detail: 'x' })}\n`).join(''));
  assert.equal((await p.trace()).gaps.captures_failed, 3); assert.match((await p.cli(['report', '--trace'])).out, /3 recordings failed/);
});
test('without dates the period starts with the oldest record of any kind, for changes, costs and time alike', async (t) => {
  const p = project(t), old = (rows) => rows.map((r) => ({ ...r, timestamp: r.timestamp.replace(/^\d{4}/, '2025') })); p.agent('o', 'js-dev', old(p.run('ls'))); await p.cli(['backfill', '--transcripts']);
  appendLinks(p.repo, { step: 'claude:s1:n', role: 'js-dev', evidence: [] }); p.pr(1, ['9'.repeat(40)], { mergedAt: '2026-01-05T00:00:00Z', closedAt: '2026-01-05T00:00:00Z' });
  const j = await p.trace(); assert.match(j.period.since, /^2025-/); assert.equal(j.steps.length, 1); assert.equal(groupOf(j)[1], 'cannot link'); assert.match(j.changes.find((c) => c.number === 1).reason, /before links were recorded/);
});
test('records that cannot be read are counted, because their cost is missing', async (t) => {
  const p = project(t); p.agent('a', 'js-dev', p.run('ls')); await p.collect(); writeFileSync(join(deliveryDir(p.repo), 'dispatches-torn.jsonl'), '{"v":"dispatch.v2","dispa\n'); writeFileSync(join(deliveryDir(p.repo), 'events-torn.jsonl'), '{"v\n');
  const j = await p.trace(); assert.deepEqual([j.gaps.malformed_steps, j.gaps.malformed_events], [1, 1]); assert.match((await p.cli(['report', '--trace'])).out, /1 line of the step files cannot be read, so its cost is missing/);
});
test('a branch is taken as it is here, not as it was pushed', async (t) => {
  const p = project(t), [, sha] = p.commit('feat/x', 'some work'); p.git('update-ref', 'refs/remotes/origin/feat/x', 'main');
  const r = await p.cli(['link', '--branch', 'feat/x', '--role', 'r', '--kind', 'wrote', '--id', 'b']); assert.equal(r.code, 0, r.err); assert.equal(JSON.parse(p.lines()[0]).evidence[0].sha, sha);
});
test('a declared merge commit is its pull request; an old declared pull request is found; one that is not found is said', async (t) => {
  const p = project(t); p.git('commit', '-q', '--allow-empty', '-m', 'squashed (#1)'); const squash = p.git('rev-parse', 'HEAD'); p.pr(1, ['1'.repeat(40)], { mergeCommit: { oid: squash } }); const old = { old: true, mergedAt: '2026-01-05T00:00:00Z', closedAt: '2026-01-05T00:00:00Z' }; p.pr(2, ['2'.repeat(40)], old);
  const link = (...a) => p.cli(['link', ...a, '--role', 'r', '--factory', 'team', '--kind', 'wrote']); await link('--commit', squash, '--id', 'a'); await link('--pr', '2', '--id', 'b'); await link('--pr', '99', '--id', 'b');
  const j = await p.trace(); assert.deepEqual([groupOf(j)[1], groupOf(j)[2], j.gaps.declared_without_change], ['factory wrote it', 'factory wrote it', 1]); assert.match((await p.cli(['report', '--trace'])).out, /1 declared link names a change that was not found/);
});
test('an agent stop that left no record is counted in its period only, and a later record settles it', async (t) => {
  const p = project(t); p.agent('a', 'js-dev', p.run('ls')); await p.collect(); gap(p.repo, 'claude:s1:gone'); gap(p.repo, 'claude:s1:old', { now: Date.parse('2025-01-01T00:00:00Z') }); gap(p.repo, 'claude:s1:a', { now: Date.now() - DAY });
  assert.equal((await p.trace('--since', soon(-2))).gaps.stops_without_record, 1); assert.match((await p.cli(['report', '--trace', '--since', soon(-2)])).out, /1 agent stop came without a transcript/); diagnose(p, ['stop-without-transcript', new Date().toISOString(), 'gone'], ['stop-without-transcript', new Date().toISOString(), 'other']); assert.equal((await p.trace('--since', soon(-2))).gaps.stops_without_record, 2, 'each agent once');
});

test('a recording that failed before the first one that worked is counted, and the period starts there', async (t) => {
  const p = project(t); p.agent('a', 'js-dev', p.run('ls')); await p.collect(); diagnose(p, ['stop-hook-failed', '2026-01-20T00:00:00Z']);
  const j = await p.trace(); assert.deepEqual([j.gaps.captures_failed, j.period.since.slice(0, 10)], [1, '2026-01-20']);
  const k = await p.cli(['report', '--trace', '--until', '2026-01-10']); assert.equal(k.code, 2); assert.match(k.err, /nothing is recorded before .*--since/); assert.equal((await p.trace('--until', '2026-01-25')).period.since.slice(0, 10), '2026-01-20');
});
test('a transcript that was read only in part is said, each once', async (t) => {
  const p = project(t); p.agent('a', 'js-dev', p.run('ls')); await p.collect(); const now = new Date().toISOString(); diagnose(p, ['incomplete-transcript', now, 'a'], ['incomplete-transcript', now, 'a'], ['incomplete-transcript', now]);
  assert.equal((await p.trace()).gaps.transcripts_read_in_part, 2); p.agent('torn', 'js-dev', p.run('ls')); const file = join(p.root, 'claude', 'projects', p.repo.replace(/[^a-zA-Z0-9]/g, '-'), 's1/subagents/agent-torn.jsonl'); writeFileSync(file, `${readFileSync(file, 'utf8')}{"type":"assis`); await p.collect(); assert.equal((await p.trace()).gaps.transcripts_read_in_part, 3, 'a backfill of a torn one has no diagnostic'); p.agent('torn', 'js-dev', p.run('ls')); rmSync(file); assert.match((await p.cli(['report', '--trace'])).out, /3 transcripts were read only in part, so their tokens and cost may be too low/);
});
test('one id for two changes keeps the role and factory of each; the same id and change for another role is refused', async (t) => {
  const p = project(t); p.pr(1, ['1'.repeat(40)]); p.pr(2, ['2'.repeat(40)]); const link = (pr, role, factory) => p.cli(['link', '--pr', pr, '--id', 'job', '--role', role, '--factory', factory, '--kind', 'wrote']);
  await link('1', 'dev', 'team1'); assert.equal((await link('2', 'rev', 'team2')).code, 0); assert.deepEqual((await p.trace()).factories.map((f) => [f.factory, f.wrote]), [['team1', 1], ['team2', 1]]);
  const r = await link('1', 'rev', 'team2'); assert.equal(r.code, 2); assert.match(r.err, /already declared by dev \(team1\)/); assert.equal(p.lines().length, 2);
});
test('a stop without a transcript before the first recording is counted, and the period starts there', async (t) => {
  const p = project(t); p.agent('a', 'js-dev', p.run('ls')); await p.collect(); diagnose(p, ['stop-without-transcript', '2026-01-02T00:00:00Z', 'gone']);
  const j = await p.trace(); assert.deepEqual([j.gaps.stops_without_record, j.period.since.slice(0, 10)], [1, '2026-01-02']); assert.equal((await p.trace('--until', '2026-01-03')).gaps.stops_without_record, 1);
});
test('GitHub that fails halfway has still said where the default branch is: a checkout behind it gives no data', async (t) => {
  const p = project(t); p.agent('a', 'js-dev', p.run('git commit -q --allow-empty -m "straight one"')); p.pr(1, ['1'.repeat(40)]); await p.collect();
  const half = (c, a) => { if (a[0] === 'api' && !/defaultBranchRef/.test(a.at(-1))) throw new Error('timed out'); return p.gh(c, a); }, read = async () => JSON.parse((await p.cli(['report', '--trace', '--json'], half)).out);
  const same = await read(); assert.deepEqual([same.source.kind, same.totals.direct_commits], ['commits', 1]);
  p.tip.sha = 'f'.repeat(40); const j = await read(); assert.deepEqual([j.source.kind, j.totals, j.changes], ['no data', null, null]); assert.match(j.source.reason, /timed out.*behind GitHub/);
});
test('one id declared for a branch and later for its pull request is one link, with the stronger kind', async (t) => {
  const p = project(t); p.git('switch', '-q', '-c', 'x'); p.git('commit', '-q', '--allow-empty', '-m', 'some work'); const sha = p.git('rev-parse', 'HEAD'); p.git('switch', '-q', 'main'); p.pr(1, [sha]);
  const link = async (...a) => assert.equal((await p.cli(['link', '--id', 'run', '--role', 'dev', '--factory', 'team', ...a])).code, 0); await link('--branch', 'x', '--kind', 'took part'); await link('--pr', '1', '--kind', 'wrote');
  const j = await p.trace(), c = j.changes.find((x) => x.number === 1); assert.deepEqual([c.links.length, c.links[0].kind, c.links[0].evidence.length, c.group, j.groups['factory wrote it'].declared_links, j.gaps.declared_without_change], [1, 'wrote', 2, 'factory wrote it', 1, 0]);
});
test('recording that is switched off in this project is said', async (t) => {
  const p = project(t); p.agent('a', 'js-dev', p.run('ls')); await p.collect(); const lock = (delivery_tracking) => writeFileSync(join(p.repo, '.agents', 'sdlc-skills.lock.json'), JSON.stringify({ v: 1, targets: ['claude'], delivery_tracking }));
  lock('on'); assert.equal((await p.trace()).gaps.recording_off, false); lock('off'); assert.equal((await p.trace()).gaps.recording_off, true); assert.match((await p.cli(['report', '--trace'])).out, /recording is switched off in this project/i);
});
test('a step that only the events know is counted with its cost, in its period', async (t) => {
  const p = project(t); p.agent('a', 'js-dev', p.run('ls')); await p.collect(); const at = new Date().toISOString(), usage = { m: { input: 2_000_000, output: 0, cache_write: 0, cache_write_1h: 0, cache_read: 0 } };
  for (const [id, agent] of [['gone', { turns: 1, cost_usd: 2, split: 1, usage, unpriced_models: [] }], ['old', { turns: 1 }]]) for (const event of ['dispatched', 'dispatch_ended']) appendObservation(p.repo, makeObservation({ user: null, host: 'claude', plan: 'p/run-1', item_id: null, ref: null, level: null, basis: 'observed', event, at, source: 'hook', source_record_id: `claude:s9:${id}`, transition_id: `unattributed/${event}/${id}`, agentId: id, meta: { unattributed: true, stage: 'build', ...(event === 'dispatch_ended' ? { agent } : {}) } }));
  const j = await p.trace(); assert.deepEqual([j.gaps.steps_only_in_events, j.steps.length], [{ steps: 2, cost_usd: 2, without_cost: 1 }, 1]); assert.match((await p.cli(['report', '--trace'])).out, /2 steps are known only from the events and are not in the tables above: \$2\.00, and 1 without a cost/);
  assert.equal((await p.trace('--since', soon(1))).gaps.steps_only_in_events.steps, 0);
});
test('naming the factory settles a declaration that several factories could own', async (t) => {
  const p = project(t); p.pr(1, ['1'.repeat(40)]); const step = 'declared:job#1', now = Date.now(); appendLinks(p.repo, { step, role: 'dev', factory: null, factory_version: null, disputed: true, capture: 'declared', evidence: [{ t: 'declared', kind: 'wrote', pr: 1, at: now }] }, { now: now - 1000 });
  assert.equal(groupOf(await p.trace())[1], 'another agent'); const say = () => p.cli(['link', '--pr', '1', '--id', 'job', '--role', 'dev', '--factory', 'team-a', '--kind', 'wrote']); assert.equal((await say()).code, 0); assert.equal(groupOf(await p.trace())[1], 'factory wrote it'); await say(); assert.equal(p.lines().length, 2);
});
