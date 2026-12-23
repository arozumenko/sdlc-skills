// `backfill --links` and `links --list`, on transcripts of commands that really ran.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { main } from './delivery.mjs';
import { appendLinks, readLinks } from './lib/links.mjs';
import { deliveryDir } from './lib/paths.mjs';
import { shippedFactory, UNMAPPED_ROLES } from './lib/roster.mjs';
import { fileURLToPath } from 'node:url';

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };
function project(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dm-lc-'))), repo = join(root, 'p'), config = join(root, 'claude'); t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: ENV }); git('commit', '-q', '--allow-empty', '-m', 'first');
  let n = 0;
  const run = (command, { cwd = repo } = {}) => { const at = new Date().toISOString(), id = `t${n++}`, r = spawnSync('bash', ['-c', command], { cwd, env: ENV, encoding: 'utf8' });
    return [{ type: 'assistant', timestamp: at, cwd, gitBranch: 'main', message: { id, role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } },
      { type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: r.stdout, is_error: r.status !== 0 }] } }]; };
  const at = (file, rows) => { const path = join(config, 'projects', repo.replace(/[^a-zA-Z0-9]/g, '-'), file); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${rows.flat().map((r) => JSON.stringify(r)).join('\n')}\n`); return path; };
  const agent = (id, role, ...rows) => writeFileSync(at(`s1/subagents/agent-${id}.jsonl`, rows.flat().map((r) => ({ ...r, agentId: id }))).replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType: role }));
  const session = (...rows) => at('s1.jsonl', rows);
  const cli = async (argv, gh) => { let out = '', err = ''; const code = await main(argv, { repo, env: { ...ENV, CLAUDE_CONFIG_DIR: config }, gh, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } }); return { code, out, err }; };
  const steps = () => Object.fromEntries([...readLinks(repo).steps].map(([k, s]) => [k, [s.role, s.factory, s.capture, s.evidence.map((e) => [e.t, e.sha, e.kind, e.branch])]]));
  const lines = () => (existsSync(deliveryDir(repo)) ? readdirSync(deliveryDir(repo)) : []).filter((f) => f.startsWith('links-')).flatMap((f) => readFileSync(join(deliveryDir(repo), f), 'utf8').trim().split('\n'));
  return { root, repo, git, run, agent, session, cli, steps, lines };
}

test('old work gets its links: a worktree one agent made and another used is known by its branch; twice adds nothing; a dry run writes nothing', async (t) => {
  const p = project(t);
  p.agent('maker', 'tech-lead', p.run('git worktree add -q -b feat/w ../w')); p.agent('writer', 'js-dev', p.run('git commit -q --allow-empty -F <(echo hidden)', { cwd: join(p.root, 'w') }));
  p.session(p.run('git commit -q --allow-empty -m "by the session"')); const own = p.git('rev-parse', 'HEAD');
  p.git('worktree', 'remove', '../w'); p.git('branch', '-q', '-D', 'feat/w');
  const dry = await p.cli(['backfill', '--links', '--dry-run']); assert.equal(dry.code, 0, dry.err); assert.match(dry.out, /^BACKFILL links steps=3 added=3 /); assert.equal(p.lines().length, 0);
  assert.equal((await p.cli(['backfill', '--links'])).code, 0);
  assert.deepEqual(p.steps(), { 'claude:s1:maker': ['tech-lead', null, 'recovered', []], 'claude:s1:writer': ['js-dev', null, 'recovered', [['commit', null, 'unclear', 'feat/w']]], 'claude:s1:main.unbound': [null, null, 'recovered', [['commit', own, 'wrote', 'main']]] });
  const before = p.lines(); assert.match((await p.cli(['backfill', '--links'])).out, / added=0 /); assert.deepEqual(p.lines(), before);
});
test('what a hook recorded stays: its factory, and a session commit is not claimed twice', async (t) => {
  const p = project(t); p.session(p.run('git commit -q --allow-empty -m "one"')); const sha = p.git('rev-parse', 'HEAD'); p.agent('a', 'js-dev', p.run('ls'));
  appendLinks(p.repo, { step: 'claude:s1:main.some-plan', evidence: [{ t: 'commit', sha, kind: 'wrote', how: 'message', at: 1, branch: 'main' }] }); appendLinks(p.repo, { step: 'claude:s1:a', role: 'js-dev', factory: 'team', factory_version: '1', evidence: [] });
  assert.match((await p.cli(['backfill', '--links'])).out, / added=0 /);
  assert.deepEqual(p.steps(), { 'claude:s1:main.some-plan': [null, null, 'hook', [['commit', sha, 'wrote', 'main']]], 'claude:s1:a': ['js-dev', 'team', 'hook', []] });
});
test('backfill --links honours --since and the switch, and refuses to be mixed', async (t) => {
  const p = project(t); p.agent('a', 'js-dev', p.run('ls')); assert.match((await p.cli(['backfill', '--links', '--since', '2100-01-01'])).out, /steps=0 added=0 /);
  assert.equal((await p.cli(['backfill', '--links', '--git'])).code, 2);
  mkdirSync(deliveryDir(p.repo), { recursive: true }); writeFileSync(join(deliveryDir(p.repo), 'profile.json'), '{"captureBranch": false}'); const r = await p.cli(['backfill', '--links']); assert.equal(r.code, 2); assert.match(r.err, /captureBranch/); assert.equal(p.lines().length, 0);
});

const gh = (p, list) => (cmd, a) => { if (a[0] === 'repo') return JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }); if (a[1] === 'list') return JSON.stringify(a.includes('merged') ? list.map(({ commits, ...x }) => x) : []);
  return JSON.stringify({ data: { repository: Object.fromEntries(list.map((x) => [`p${x.number}`, { commits: { totalCount: x.commits.length, nodes: x.commits.map((oid) => ({ commit: { oid, authoredDate: '2026-11-02T10:00:00Z', message: 'm' } })) } }])) } }); };
test('what a sub-agent did is not the session\'s, though the session\'s transcript shows it', async (t) => {
  const p = project(t), rows = p.run('git commit -q --allow-empty -m "by the agent"'), sha = p.git('rev-parse', 'HEAD'); p.agent('a', 'js-dev', rows); p.session(rows.map((r) => ({ ...r, isSidechain: true })));
  await p.cli(['backfill', '--links']); assert.deepEqual(p.steps(), { 'claude:s1:a': ['js-dev', null, 'recovered', [['commit', sha, 'wrote', 'main']]] });
});
test('steps with evidence but no change are named, and a pull request older than the backfill is found', async (t) => {
  const p = project(t), old = (rows) => rows.map((r) => ({ ...r, timestamp: r.timestamp.replace(/^\d{4}/, '2025') })); p.agent('r', 'qa-engineer', old(p.run('true').map((r) => JSON.parse(JSON.stringify(r).replace('"command":"true"', '"command":"gh pr review 7 --approve"')))));
  p.agent('w', 'js-dev', p.run('git switch -q -c feat/x && git commit -q --allow-empty -m "not in a change"')); p.agent('n', 'ba', p.run('ls')); await p.cli(['backfill', '--links']);
  const list = [{ number: 7, title: 'Old', headRefName: 'h', baseRefName: 'main', state: 'MERGED', createdAt: '2025-12-24T00:00:00Z', closedAt: '2025-12-25T00:00:00Z', mergedAt: '2025-12-25T00:00:00Z', mergeCommit: { oid: 'e'.repeat(40) }, commits: ['d'.repeat(40)] }], calls = [];
  const inner = gh(p, list), r = await p.cli(['links', '--list'], (c, a) => { calls.push(a.at(-1)); return inner(c, a); }); assert.equal(r.code, 0, r.err);
  assert.ok(calls.some((c) => /^merged:2025-/.test(c)), 'the period starts with the oldest evidence'); assert.match(r.out, /took part +qa-engineer .*review #7/); assert.match(r.out, /without-evidence=1/); assert.match(r.out, /\nEvidence without a change:\n  js-dev \(.*\)  claude:s1:w  commit [0-9a-f]{7} by message/);
  const j = JSON.parse((await p.cli(['links', '--list', '--json'], gh(p, list))).out); assert.deepEqual(j.unlinked.map((u) => [u.step, u.role]), [['claude:s1:w', 'js-dev']]);
});
test('links --list shows each change with who worked on it, from which factory, and the proof', async (t) => {
  const p = project(t);
  p.agent('w', 'js-dev', p.run('git switch -q -c feat/a && git commit -q --allow-empty -m "add a"')); const sha = p.git('rev-parse', 'HEAD'); p.git('switch', '-q', 'main'); p.agent('r', 'qa-engineer', p.run('gh pr diff 7 || true')); p.session(p.run('git commit -q --allow-empty -m "direct one"')); const direct = p.git('rev-parse', 'HEAD');
  await p.cli(['backfill', '--links']);
  const list = [{ number: 7, title: 'Add a', headRefName: 'feat/a', baseRefName: 'main', state: 'MERGED', createdAt: '2026-11-02T10:00:00Z', closedAt: '2026-11-03T10:00:00Z', mergedAt: '2026-11-03T10:00:00Z', mergeCommit: { oid: 'e'.repeat(40) }, commits: [sha] }];
  const r = await p.cli(['links', '--list'], gh(p, list)); assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^LINKS changes=\d+ linked=2 steps=3 with-links=3 unlinked=0 without-evidence=0 malformed=0/); assert.match(r.out, /#7 merged {2}Add a\n/);
  assert.match(r.out, new RegExp(`  wrote +js-dev \\(feature-development, inferred\\) +claude:s1:w +commit ${sha.slice(0, 7)} by message, recovered`)); assert.match(r.out, /  took part +qa-engineer \(.*\) +claude:s1:r +diff #7/);
  assert.match(r.out, new RegExp(`${direct.slice(0, 7)} direct {2}direct one\\n  wrote +main session +claude:s1:main`));
  const j = JSON.parse((await p.cli(['links', '--list', '--json'], gh(p, list))).out); assert.deepEqual(j.links.filter((l) => l.change.number === 7).map((l) => [l.step, l.kind]).sort(), [['claude:s1:r', 'took part'], ['claude:s1:w', 'wrote']]);
  const bad = await p.cli(['links', '--list'], () => { throw new Error('not logged in'); }); assert.equal(bad.code, 2); assert.match(bad.err, /gh repo view failed \(not logged in\)/);
});

test('a session whose hook recorded a plan later: its older work is not put under that plan', async (t) => {
  const p = project(t), a = p.run('git commit -q --allow-empty -m "before"'), before = p.git('rev-parse', 'HEAD'), b = p.run('git commit -q --allow-empty -m "under the plan"'), sha = p.git('rev-parse', 'HEAD'); p.session(a, b);
  appendLinks(p.repo, { step: 'claude:s1:main.plan-b', evidence: [{ t: 'commit', sha, kind: 'wrote', how: 'message', at: 1, branch: 'main' }] }); await p.cli(['backfill', '--links']);
  assert.deepEqual(p.steps(), { 'claude:s1:main.plan-b': [null, null, 'hook', [['commit', sha, 'wrote', 'main']]], 'claude:s1:main.unbound': [null, null, 'recovered', [['commit', before, 'wrote', 'main']]] });
});
test('a step with one commit in a change and one in none shows both; a step without evidence is named; a disputed factory is not guessed', async (t) => {
  const p = project(t); p.agent('w', 'js-dev', p.run('git switch -q -c feat/a && git commit -q --allow-empty -m "in"'), p.run('git commit -q --allow-empty -m "left out"')); const out = p.git('rev-parse', 'HEAD'), sha = p.git('rev-parse', 'HEAD~1'); p.agent('n', 'ba', p.run('ls')); await p.cli(['backfill', '--links']);
  appendLinks(p.repo, { step: 'claude:s2:d', role: 'js-dev', disputed: true, evidence: [{ t: 'commit', sha, kind: 'took part', how: 'time', at: 1, branch: 'x' }] });
  const list = [{ number: 7, title: 'A', headRefName: 'feat/a', baseRefName: 'main', state: 'MERGED', createdAt: '2026-11-02T10:00:00Z', closedAt: '2026-11-03T10:00:00Z', mergedAt: '2026-11-03T10:00:00Z', mergeCommit: { oid: 'e'.repeat(40) }, commits: [sha] }];
  const j = JSON.parse((await p.cli(['links', '--list', '--json'], gh(p, list))).out); assert.deepEqual(j.unlinked.map((u) => [u.step, u.evidence.map((e) => e.sha)]), [['claude:s1:w', [out]]]); assert.deepEqual(j.no_evidence.map((s) => [s.step, s.role]), [['claude:s1:n', 'ba']]);
  assert.match((await p.cli(['links', '--list'], gh(p, list))).out, /js-dev \(factory disputed\) +claude:s2:d/);
});
test('--since limits what is shown, not who a commit belongs to; steps without evidence are counted by role', async (t) => {
  const p = project(t); p.agent('w', 'js-dev', p.run('git switch -q -c feat/a && git commit -q --allow-empty -m "in"')); const sha = p.git('rev-parse', 'HEAD'); p.agent('n', 'ba', p.run('ls')); await p.cli(['backfill', '--links']);
  const pr = (number, days, base = 'main') => { const at = new Date(Date.now() + days * 86_400_000).toISOString(); return { number, title: `T${number}`, headRefName: 'h', baseRefName: base, state: 'MERGED', createdAt: at, closedAt: at, mergedAt: at, mergeCommit: { oid: String(number).padStart(40, 'e') }, commits: [sha] }; };
  const list = [pr(10, 1), pr(20, 30)], from = (d) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10), inner = gh(p, list);
  const exec = (c, a) => { if (a[1] !== 'list' || !a.includes('merged')) return inner(c, a); const since = /merged:(\S+?)\.\./.exec(a.at(-1))[1]; return JSON.stringify(list.filter((x) => x.mergedAt.slice(0, 10) >= since).map(({ commits, ...x }) => x)); };
  const r = await p.cli(['links', '--list', '--since', from(20)], exec); assert.equal(r.code, 0, r.err); assert.doesNotMatch(r.out, /#10/); assert.match(r.out, /#20 merged {2}T20\n {2}no recorded step/); assert.doesNotMatch(r.out, /Evidence without a change/); assert.match(r.out, /\nSteps without evidence:\n +1 {2}ba \(/);
});
test('a role that more than one shipped factory has is not guessed', () => {
  for (const r of ['designer', 'scout', 'nobody', null]) assert.equal(shippedFactory(r), null, String(r)); assert.equal(shippedFactory('js-dev'), 'feature-development'); assert.equal(shippedFactory('threat-modeler'), 'security-testing');
  const bundles = fileURLToPath(new URL('../../../bundles', import.meta.url)); if (!existsSync(bundles)) return; // an installed copy
  for (const f of Object.keys(UNMAPPED_ROLES)) assert.deepEqual(UNMAPPED_ROLES[f], readdirSync(join(bundles, f, 'agents')).sort(), f);
});
