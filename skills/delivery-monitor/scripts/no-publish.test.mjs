import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKILL = dirname(dirname(fileURLToPath(import.meta.url)));
const REL = '.claude/skills/delivery-monitor';
const IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
const git = (cwd, ...args) => execFileSync('git', [...IDENTITY, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function project() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dm-publish-')));
  const repo = join(root, 'repo'), remote = join(root, 'project.git');
  git(root, 'init', '-q', '--bare', remote);
  git(root, 'init', '-q', '-b', 'main', repo);
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'base'); git(repo, 'push', '-q', '-u', 'origin', 'main');
  for (const dir of ['hooks', 'scripts', 'references']) cpSync(join(SKILL, dir), join(repo, REL, dir), { recursive: true });
  return { root, repo, remote };
}

/** A telemetry folder that is its own repository, with one staged, one unstaged, one untracked file and one unpushed commit. */
function withTelemetryRepo({ root, repo }) {
  const tel = join(repo, '.agents', 'telemetry'), remote = join(root, 'telemetry.git');
  git(root, 'init', '-q', '--bare', remote);
  mkdirSync(join(tel, 'other'), { recursive: true }); git(tel, 'init', '-q', '-b', 'telemetry'); git(tel, 'remote', 'add', 'origin', remote);
  // An identity in the repository, so that a commit by the monitor would succeed and be seen.
  git(tel, 'config', 'user.name', 't'); git(tel, 'config', 'user.email', 't@example.com');
  writeFileSync(join(tel, 'other', 'kept.txt'), 'one\n'); git(tel, 'add', '-A'); git(tel, 'commit', '-q', '-m', 'first'); git(tel, 'push', '-q', '-u', 'origin', 'telemetry');
  git(tel, 'commit', '-q', '--allow-empty', '-m', 'not pushed');
  writeFileSync(join(tel, 'other', 'staged.txt'), 'staged\n'); git(tel, 'add', 'other/staged.txt');
  writeFileSync(join(tel, 'other', 'kept.txt'), 'edited\n'); writeFileSync(join(tel, 'other', 'draft.txt'), 'draft\n');
  return { tel, remote };
}
const stateOf = ({ tel, remote }) => ({
  head: git(tel, 'rev-parse', 'HEAD'), branch: git(tel, 'branch', '--show-current'), index: git(tel, 'ls-files', '-s'),
  other: git(tel, 'status', '--porcelain', '-uall', '--', 'other'), remote: git(remote, 'for-each-ref'),
});
const env = (repo) => { const e = { ...process.env, CLAUDE_PROJECT_DIR: repo, CLAUDE_CODE_SESSION_ID: 's1' }; delete e.DELIVERY_NO_SYNC; return e; };
const node = (repo, script, args, input) => spawnSync(process.execPath, [join(repo, REL, script), ...args], { cwd: repo, env: env(repo), input, encoding: 'utf8' });

const WRITERS = {
  'the subagent stop hook': (repo) => {
    const dir = join(dirname(repo), 'transcripts', 's1', 'subagents'), at = '2026-11-02T10:00:00.000Z'; mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a1.meta.json'), JSON.stringify({ agentType: 'js-dev', description: 'build it' }));
    writeFileSync(join(dir, 'a1.jsonl'), [{ type: 'user', timestamp: at, message: { role: 'user', content: 'go' } }, { type: 'assistant', timestamp: at, message: { id: 'm1', role: 'assistant', model: 'm', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: 'done' }] } }].map((r) => JSON.stringify(r)).join('\n'));
    const r = node(repo, 'hooks/dispatch-hook.mjs', ['--stop'], JSON.stringify({ session_id: 's1', agent_id: 'a1', cwd: repo, transcript_path: join(dirname(repo), 'transcripts', 's1.jsonl'), hook_event_name: 'SubagentStop' }));
    assert.ok(readdirSync(join(repo, '.agents', 'telemetry', 'delivery')).some((f) => /^dispatches-.*\.jsonl$/.test(f)), 'the hook recorded the step');
    return r;
  },
  'a command that writes': (repo) => node(repo, 'scripts/delivery.mjs', ['session', 'set', '--none', '--reason', 'test']),
  'the hook installer': (repo) => node(repo, 'scripts/install-hooks.mjs', []),
};
for (const [name, write] of Object.entries(WRITERS)) test(`${name} publishes nothing from a telemetry repository`, () => {
  const p = project(), t = withTelemetryRepo(p), before = stateOf(t);
  const r = write(p.repo);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(stateOf(t), before);
});

test('a plain install makes no commit, branch, submodule or push in the project', () => {
  const { repo, remote } = project(); const before = { refs: git(repo, 'for-each-ref'), remote: git(remote, 'for-each-ref'), index: git(repo, 'ls-files', '-s') };
  const r = node(repo, 'scripts/install-hooks.mjs', []);
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(join(repo, '.claude', 'settings.json'), 'utf8'), /dispatch-hook\.mjs/);
  assert.deepEqual({ refs: git(repo, 'for-each-ref'), remote: git(remote, 'for-each-ref'), index: git(repo, 'ls-files', '-s') }, before);
  assert.equal(existsSync(join(repo, '.gitmodules')), false);
});
