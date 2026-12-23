// The installed hooks, run as the host runs them, with transcripts shaped like real ones and no plan in the project.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLinks } from '../scripts/lib/links.mjs';
import { deliveryDir } from '../scripts/lib/paths.mjs';

const HOOK = join(dirname(fileURLToPath(import.meta.url)), 'dispatch-hook.mjs');
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };
function project(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dm-lh-'))), repo = join(root, 'p'); t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: ENV }); git('commit', '-q', '--allow-empty', '-m', 'first');
  mkdirSync(join(repo, '.agents'), { recursive: true }); writeFileSync(join(repo, '.agents', 'sdlc-skills.lock.json'), JSON.stringify({ v: 1, roles: { claude: { 'js-dev': { factory: 'some-team', version: '3.1' } } } }));
  /** Runs `commands` for real and returns the transcript rows of an agent that ran them. */
  const rows = (...commands) => [{ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'go' } }, ...commands.flatMap((command, i) => {
    const at = new Date().toISOString(), r = spawnSync('bash', ['-c', command], { cwd: repo, env: ENV, encoding: 'utf8' });
    return [{ type: 'assistant', timestamp: at, cwd: repo, gitBranch: 'main', message: { id: `m${i}`, role: 'assistant', model: 'm', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command } }] } },
      { type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: r.stdout, is_error: r.status !== 0 }] } }];
  }), { type: 'assistant', timestamp: new Date().toISOString(), message: { id: 'end', role: 'assistant', model: 'm', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: 'done' }] } }];
  const write = (file, list) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, `${list.map((r) => JSON.stringify(r)).join('\n')}\n`); };
  const hook = (flag, payload) => { const r = spawnSync('node', [HOOK, flag], { cwd: repo, env: { ...ENV, CLAUDE_PROJECT_DIR: repo }, input: JSON.stringify({ session_id: 's1', cwd: repo, transcript_path: join(root, 's1.jsonl'), ...payload }), encoding: 'utf8' }); assert.equal(r.status, 0); assert.equal(r.stdout, ''); };
  const agent = (id, role, list) => { const base = join(root, 's1', 'subagents', id); write(`${base}.jsonl`, list); writeFileSync(`${base}.meta.json`, JSON.stringify({ agentType: role, description: 'do it' })); hook('--stop', { agent_id: id, hook_event_name: 'SubagentStop' }); };
  const main = (list) => { write(join(root, 's1.jsonl'), list); hook('--session-stop', { hook_event_name: 'Stop' }); };
  const steps = () => Object.fromEntries([...readLinks(repo).steps].map(([k, s]) => [k, [s.role, s.factory, s.factory_version, s.evidence.map((e) => [e.t, e.sha, e.kind])]]));
  const diagnostics = () => readdirSync(deliveryDir(repo)).filter((f) => f.startsWith('diagnostics-')).flatMap((f) => readFileSync(join(deliveryDir(repo), f), 'utf8').trim().split('\n').map((l) => JSON.parse(l).kind));
  return { repo, git, rows, agent, main, steps, diagnostics };
}

test('an agent stops, no plan: its commit is linked with role, factory and version; an agent without a commit is recorded too', (t) => {
  const p = project(t); p.agent('a1', 'js-dev', p.rows('git switch -q -c feat/a', 'git commit -q --allow-empty -m "add a"')); p.agent('a2', 'Explore', p.rows('ls'));
  assert.deepEqual(p.steps(), { 'claude:s1:a1': ['js-dev', 'some-team', '3.1', [['commit', p.git('rev-parse', 'HEAD'), 'wrote']]], 'claude:s1:a2': ['Explore', null, null, []] });
});
test('the main session\'s own commit is linked to the session, without a role; a turn without one adds nothing', (t) => {
  const p = project(t), one = p.rows('git commit -q --allow-empty -m "by the session"'), sha = p.git('rev-parse', 'HEAD');
  p.main(one); p.main([...one, ...p.rows('ls')]);
  assert.deepEqual(p.steps(), { 'claude:s1:main.unbound': [null, null, null, [['commit', sha, 'wrote']]] });
});
test('captureBranch false switches links off; the step itself is still recorded', (t) => {
  const p = project(t); mkdirSync(deliveryDir(p.repo), { recursive: true }); writeFileSync(join(deliveryDir(p.repo), 'profile.json'), '{"captureBranch": false}');
  p.agent('a1', 'js-dev', p.rows('git commit -q --allow-empty -m "add a"'));
  assert.deepEqual(p.steps(), {}); assert.ok(readdirSync(deliveryDir(p.repo)).some((f) => f.startsWith('dispatches-')));
});
test('links that cannot be written leave one diagnostic, and the step is still recorded', (t) => {
  const p = project(t); mkdirSync(join(deliveryDir(p.repo), 'links-a.jsonl'), { recursive: true });
  p.agent('a1', 'js-dev', p.rows('ls')); assert.ok(readdirSync(deliveryDir(p.repo)).some((f) => f.startsWith('dispatches-'))); assert.deepEqual(p.diagnostics(), ['links-failed']);
});

test('two factories claim a role: the link says so, and no factory is chosen', (t) => {
  const p = project(t); mkdirSync(deliveryDir(p.repo), { recursive: true }); writeFileSync(join(deliveryDir(p.repo), 'profile.json'), JSON.stringify({ factories: [{ name: 'own-team', owner: 'us', roles: ['js-dev'] }] }));
  p.agent('a1', 'js-dev', p.rows('ls')); const s = readLinks(p.repo).steps.get('claude:s1:a1'); assert.deepEqual([s.factory, s.disputed], [null, true]);
});
