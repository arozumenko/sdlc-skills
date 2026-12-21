import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, realpathSync, rmSync, utimesSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyStage, crossedTasks, resolveRefs, handleStop, ownerRepo, parseTranscript, findChildTranscript } from './dispatch-hook.mjs';
import { handleBudget } from './budget-hook.mjs';
import { readDispatches, reduce } from '../scripts/lib/dispatches.mjs';
import { loadRun, saveRun } from '../scripts/lib/plan.mjs';
import { makeRoster } from '../scripts/lib/roster.mjs';
import { resolveObservations } from '../scripts/lib/events.mjs';
import { readDiagnostics } from '../scripts/lib/report.mjs';
import { deliveryDir, plansDir, sessionsDir, sessionPath, sha256 } from '../scripts/lib/paths.mjs';

const SCRIPT = fileURLToPath(new URL('./dispatch-hook.mjs', import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), 'dm-hook-'));
const R = 'sec/run-1';
const run = { run: R, campaign_id: 'sec', run_id: 'run-1', version: 1, status: 'open', observation_start: '2026-09-01T00:00:00Z', roster_agents: ['js-dev', 'tech-lead'], items: [
  { item_id: `${R}/campaign`, ref: 'sec', level: 'campaign', parent_item_id: null }, { item_id: `${R}/mission-g1`, ref: 'G1', level: 'mission', parent_item_id: `${R}/campaign`, sequence: 1 },
  { item_id: `${R}/task-task-023`, ref: 'TASK-023', level: 'task', parent_item_id: `${R}/mission-g1`, branch: 'task/task-023' }, { item_id: `${R}/task-task-034`, ref: 'TASK-034', level: 'task', parent_item_id: `${R}/mission-g1`, branch: 'task/task-034' }] };
const setup = ({ bind = true } = {}) => { const repo = tmp(); mkdirSync(deliveryDir(repo), { recursive: true }); for (const role of ['js-dev', 'tech-lead', 'test-automation-lead', 'qa-auditor']) { const d = join(repo, '.claude', 'agents', role); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'AGENT.md'), 'role'); } const roster = makeRoster(repo, ['feature-development', 'test-automation']); saveRun(repo, { ...run, roster, roster_agents: roster.agents }); if (bind) { mkdirSync(sessionsDir(repo), { recursive: true }); writeFileSync(sessionPath(repo, 'claude', 'sess-1'), JSON.stringify({ host: 'claude', session: 'sess-1', plan: R })); } return repo; };
const transcripts = ({ agentType = 'js-dev', description = 'Implement TASK-023 build-report core', first = 'You are js-dev. Implement TASK-023.', t0 = '2026-09-16T09:00:00.000Z', t1 = '2026-09-16T10:00:00.000Z', agentId = 'agent-1', complete = true, session = 'sess-1' } = {}) => {
  const proj = tmp(); const parent = join(proj, `${session}.jsonl`); writeFileSync(parent, `${JSON.stringify({ type: 'user', timestamp: t0, message: { role: 'user', content: 'hi' } })}\n`);
  const dir = join(proj, session, 'subagents'); mkdirSync(dir, { recursive: true });
  const lines = [JSON.stringify({ type: 'user', timestamp: t0, message: { role: 'user', content: [{ type: 'text', text: first }] } })]; if (complete) lines.push(JSON.stringify({ type: 'assistant', timestamp: t1, message: { role: 'assistant', content: 'done' } }));
  writeFileSync(join(dir, `${agentId}.jsonl`), `${lines.join('\n')}\n`); writeFileSync(join(dir, `${agentId}.meta.json`), JSON.stringify({ agentType, description }));
  return { parent, child: join(dir, `${agentId}.jsonl`) };
};
const payload = (t, over = {}) => ({ session_id: 'sess-1', agent_id: 'agent-1', transcript_path: t.parent, hook_event_name: 'SubagentStop', ...over });
const NOW = Date.parse('2026-09-16T10:00:05Z');

test('classifyStage', () => {
  assert.equal(classifyStage('Implement TASK-1'), 'build'); assert.equal(classifyStage('Build the thing'), 'build'); assert.equal(classifyStage('Review PR for TASK-1'), 'review');
  assert.equal(classifyStage('fix round 2 for TASK-1'), 'fix'); assert.equal(classifyStage('TASK-1: address review 1'), 'fix'); assert.equal(classifyStage('mini-gate'), 'gate'); assert.equal(classifyStage('merge task'), 'merge'); assert.equal(classifyStage('write docs'), 'other');
  // S2: earliest match wins over list order — an implementation prompt that also says "do not merge"
  // / "request review" is still a build dispatch; a review prompt that mentions the implementation is not.
  assert.equal(classifyStage('You are implementing TASK-1. Commit on the branch. Do not merge into main; request review when done.'), 'build');
  assert.equal(classifyStage('Review the implementation of TASK-1 and merge if green'), 'review');
  assert.equal(classifyStage('TASK-1: address review 1 — implement the requested changes'), 'fix');
});

test('resolveRefs: description, unique message match, branch alias, ambiguity, whole word', () => {
  assert.deepEqual(resolveRefs(run, { description: 'Implement TASK-023', firstUserText: 'TASK-034 also mentioned' }).items.map((i) => i.ref), ['TASK-023']);
  assert.deepEqual(resolveRefs(run, { description: 'boilerplate', firstUserText: 'You are js-dev … now implement TASK-034 …' }).items.map((i) => i.ref), ['TASK-034']);
  assert.equal(resolveRefs(run, { description: '', firstUserText: 'TASK-023 and TASK-034' }).how, 'ambiguous');
  assert.deepEqual(resolveRefs(run, { description: '', firstUserText: 'nothing', branch: 'task/task-034' }).items.map((i) => i.ref), ['TASK-034']);
  assert.equal(resolveRefs(run, { description: 'TASK-0230', firstUserText: '' }).items.length, 0);
});

test('resolveRefs: task-level items take precedence over mission-level (controller ruling); case-insensitive whole word', () => {
  // "G1 TASK-023 build" mentions both a mission ref (G1) and a task ref (TASK-023) — the task-level
  // match wins outright, the mission-level candidate is never even considered.
  assert.deepEqual(resolveRefs(run, { description: 'G1 TASK-023 build', firstUserText: '' }).items.map((i) => i.ref), ['TASK-023']);
  // Two distinct tasks mentioned together stay ambiguous — never falls through to a mission-level guess.
  assert.equal(resolveRefs(run, { description: 'G1 TASK-023 TASK-034 build', firstUserText: '' }).how, 'ambiguous');
  // Case-insensitive (review minor b), matching the branch-alias comparison's existing lowercasing.
  assert.deepEqual(resolveRefs(run, { description: 'fixing task-023 build issue', firstUserText: '' }).items.map((i) => i.ref), ['TASK-023']);
});

test('findChildTranscript: documented shape; agent_transcript_path accepted only when correlated to session and agent', () => {
  const t = transcripts();
  assert.equal(findChildTranscript(payload(t)).path, t.child);
  const foreign = transcripts({ session: 'sess-9' });
  assert.equal(findChildTranscript({ session_id: 'sess-1', agent_id: 'agent-1', transcript_path: t.parent, agent_transcript_path: foreign.child }).path, t.child, 'uncorrelated explicit path ignored, documented shape used');
  assert.equal(findChildTranscript({ session_id: 'sess-1', agent_id: 'agent-2', transcript_path: t.parent, agent_transcript_path: t.child }), null, 'basename must match the agent id');
});

test('handleStop: emits dispatched/dispatch_ended; retry SKIPs; grown transcript revises; user-only transcript emits nothing (F13)', () => {
  const repo = setup(); const t = transcripts();
  const r = handleStop(payload(t), { repo, now: NOW }); assert.equal(r.diagnostic, null); assert.deepEqual(r.wrote.map((w) => w.result), ['EVENT', 'EVENT']);
  let { active } = resolveObservations(repo); const d = active.find((o) => o.event === 'dispatched');
  assert.equal(d.item_id, `${R}/task-task-023`); assert.equal(d.at, '2026-09-16T09:00:00.000Z'); assert.equal(d.source, 'hook'); assert.equal(d.host, 'claude'); assert.equal(d.transition_id, `${R}/task-task-023/dispatched/agent-1`);
  assert.equal(d.meta.stage, 'build'); assert.equal(d.meta.version, 1); assert.equal(d.role, 'js-dev'); assert.equal(d.session, 'sess-1'); assert.equal(d.agentId, 'agent-1'); assert.equal(d.label, 'TASK-023 build'); assert.equal(d.source_record_id, 'claude:sess-1:agent-1');
  assert.equal(active.find((o) => o.event === 'dispatch_ended').at, '2026-09-16T10:00:00.000Z');
  assert.deepEqual(handleStop(payload(t), { repo, now: NOW }).wrote.map((w) => w.result), ['SKIP', 'SKIP']);
  writeFileSync(t.child, `${readFileSync(t.child, 'utf8')}${JSON.stringify({ type: 'assistant', timestamp: '2026-09-16T11:00:00.000Z', message: { content: 'more' } })}\n`);
  assert.deepEqual(handleStop(payload(t), { repo, now: NOW }).wrote.map((w) => [w.result, w.revision]), [['SKIP', 0], ['EVENT', 1]]);
  assert.equal(resolveObservations(repo).active.find((o) => o.event === 'dispatch_ended').at, '2026-09-16T11:00:00.000Z');
  // F13 (revised from the brief): a user-only transcript is not evidence that the subagent ever
  // started real work — the documented shape's child transcript begins with the host's own dispatch
  // payload (the user/prompt record), so a file containing *only* that record proves nothing beyond
  // "the host wrote a prompt". Emit nothing at all (no `dispatched` either), just the diagnostic.
  const inc = transcripts({ agentId: 'agent-5', complete: false }); const ri = handleStop(payload(inc, { agent_id: 'agent-5' }), { repo, now: NOW });
  assert.equal(ri.diagnostic, 'incomplete-transcript'); assert.deepEqual(ri.wrote, []); assert.equal(resolveObservations(repo).active.filter((o) => o.agentId === 'agent-5').length, 0);
});

test('F13: progress row + torn trailing JSON is not completion evidence — dispatched observed, dispatch_ended withheld', () => {
  const repo = setup();
  const t = transcripts({ agentId: 'agent-20' }); // establishes the sess-1/subagents dir
  const dir = dirname(t.child);
  const child = join(dir, 'agent-21.jsonl');
  writeFileSync(child, [
    JSON.stringify({ type: 'user', timestamp: '2026-09-16T09:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: 'Implement TASK-023.' }] } }),
    // A progress/tool-use row: non-user, timestamped, but no text block or stop_reason — must NOT
    // be accepted as completion evidence merely for being "some non-user record after a user record".
    JSON.stringify({ type: 'assistant', timestamp: '2026-09-16T09:30:00.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: {} }] } }),
    // Torn/truncated trailing line — must be skipped, not treated as (or as concealing) completion.
    '{"type":"assistant","timestamp":"2026-09-16T09:4',
  ].join('\n') + '\n');
  writeFileSync(join(dir, 'agent-21.meta.json'), JSON.stringify({ agentType: 'js-dev', description: 'Implement TASK-023' }));
  const r = handleStop(payload(t, { agent_id: 'agent-21' }), { repo, now: NOW });
  assert.equal(r.diagnostic, 'incomplete-transcript');
  assert.deepEqual(r.wrote.map((w) => w.result), ['EVENT']);
  const { active } = resolveObservations(repo);
  const mine = active.filter((o) => o.agentId === 'agent-21');
  assert.equal(mine.length, 1); assert.equal(mine[0].event, 'dispatched'); assert.equal(mine[0].item_id, `${R}/task-task-023`);
});

test('F13: a torn trailing line after a parseable completion record still means not complete', () => {
  const repo = setup();
  const t = transcripts({ agentId: 'agent-22' }); // establishes the sess-1/subagents dir
  const dir = dirname(t.child);
  const child = join(dir, 'agent-23.jsonl');
  writeFileSync(child, [
    JSON.stringify({ type: 'user', timestamp: '2026-09-16T09:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: 'Implement TASK-023.' }] } }),
    // Real completion evidence — but it is NOT the last non-blank line, so it must not be trusted.
    JSON.stringify({ type: 'assistant', timestamp: '2026-09-16T09:15:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }),
    // Torn/truncated trailing line.
    '{"type":"assistant","timestamp":"2026-09-16T09:2',
  ].join('\n') + '\n');
  writeFileSync(join(dir, 'agent-23.meta.json'), JSON.stringify({ agentType: 'js-dev', description: 'Implement TASK-023' }));
  const r = handleStop(payload(t, { agent_id: 'agent-23' }), { repo, now: NOW });
  assert.equal(r.diagnostic, 'incomplete-transcript');
  assert.deepEqual(r.wrote.map((w) => w.result), ['EVENT']);
  const mine = resolveObservations(repo).active.filter((o) => o.agentId === 'agent-23');
  assert.equal(mine.length, 1); assert.equal(mine[0].event, 'dispatched');
});

test('F9: hook re-fire after a plan re-cut (run.version bump) SKIPs — semantic identity excludes meta.version', () => {
  const repo = setup();
  const t = transcripts({ agentId: 'agent-30' });
  const first = handleStop(payload(t, { agent_id: 'agent-30' }), { repo, now: NOW });
  assert.deepEqual(first.wrote.map((w) => w.result), ['EVENT', 'EVENT']);
  const saved = loadRun(repo, R);
  saveRun(repo, { ...saved, version: saved.version + 1 });
  const retry = handleStop(payload(t, { agent_id: 'agent-30' }), { repo, now: NOW });
  assert.deepEqual(retry.wrote.map((w) => w.result), ['SKIP', 'SKIP']);
});

test('handleStop: fix stage adds rework_observed; unresolved/ambiguous → unattributed pair', () => {
  const repo = setup();
  handleStop(payload(transcripts({ description: 'fix round 1 for TASK-034', agentId: 'agent-2' }), { agent_id: 'agent-2' }), { repo, now: NOW });
  assert.ok(resolveObservations(repo).active.some((o) => o.event === 'rework_observed' && o.item_id === `${R}/task-task-034`));
  handleStop(payload(transcripts({ description: 'tidy docs', first: 'no ids here', agentId: 'agent-3' }), { agent_id: 'agent-3' }), { repo, now: NOW });
  const un = resolveObservations(repo).active.filter((o) => o.meta.unattributed); assert.equal(un.length, 2); assert.equal(un[0].item_id, null); assert.equal(un[0].plan, R);
});

test('guards: no open plan has no observations; unbound session → diagnostic; foreign role → no observations; unknown role → admitted; no transcript → diagnostic', () => {
  const t = transcripts();
  const none = tmp(); assert.deepEqual(handleStop(payload(t), { repo: none, now: NOW }), { wrote: [], diagnostic: null }); assert.ok(readdirSync(deliveryDir(none)).some((f) => f.startsWith('dispatches-')));
  const unbound = setup({ bind: false }); assert.equal(handleStop(payload(t), { repo: unbound, now: NOW }).diagnostic, 'unbound-session'); assert.equal(resolveObservations(unbound).active.length, 0); assert.ok(readdirSync(deliveryDir(unbound)).some((f) => f.startsWith('diagnostics-')));
  const positive = setup(); assert.equal(handleStop(payload(transcripts({ agentType: 'test-automation-lead' })), { repo: positive, now: NOW }).wrote.length, 2);
  const foreign = setup(); assert.deepEqual(handleStop(payload(transcripts({ agentType: 'qa-auditor' })), { repo: foreign, now: NOW }), { wrote: [], diagnostic: null }, 'qa-auditor is not in the plan roster even if installed');
  const unknown = setup(); const ru = handleStop(payload(transcripts({ agentType: '' })), { repo: unknown, now: NOW }); assert.equal(ru.diagnostic, 'unknown-role'); assert.equal(ru.wrote.length, 2);
  const missing = setup(); const rm = handleStop(payload(t, { agent_id: 'agent-9' }), { repo: missing, now: NOW }); assert.equal(rm.diagnostic, null); assert.equal(rm.wrote.length, 0); assert.ok(readdirSync(deliveryDir(missing)).some((f) => f.startsWith('diagnostics-')));
});

test('SubagentStop with no child transcript writes a stop-without-transcript diagnostic and no gap record', () => {
  const repo = setup(); const t = transcripts();
  const r = handleStop(payload(t, { agent_id: 'agent-9' }), { repo, now: NOW });
  assert.deepEqual(r, { wrote: [], diagnostic: null });
  const lines = (pre) => readdirSync(deliveryDir(repo)).filter((f) => f.startsWith(pre)).flatMap((f) => readFileSync(join(deliveryDir(repo), f), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse));
  assert.equal(lines('dispatches-').filter((x) => x.gap === true).length, 0);
  const d = lines('diagnostics-'); assert.equal(d.length, 1); assert.equal(d[0].kind, 'stop-without-transcript'); assert.equal(d[0].agent_id, 'agent-9');
  const c = readDiagnostics(repo); assert.equal(c['stop-without-transcript'], 1); assert.equal(c.malformed, 0);
});

test('invalid-roster: a tampered roster snapshot short-circuits before the transcript guard', () => {
  const repo = setup();
  const saved = loadRun(repo, R);
  saveRun(repo, { ...saved, roster: { ...saved.roster, map_sha256: 'deadbeef'.repeat(8) } });
  const t = transcripts(); // transcript is present and would otherwise resolve fine
  const r = handleStop(payload(t), { repo, now: NOW });
  assert.equal(r.diagnostic, 'invalid-roster');
  assert.deepEqual(r.wrote, []);
  assert.equal(resolveObservations(repo).active.length, 0);
});

test('diagnostics file lines: exactly {at, kind, session, agent_id, detail} (F19)', () => {
  const unbound = setup({ bind: false });
  handleStop(payload(transcripts()), { repo: unbound, now: NOW });
  const file = readdirSync(deliveryDir(unbound)).find((f) => f.startsWith('diagnostics-'));
  const line = readFileSync(join(deliveryDir(unbound), file), 'utf8').trim().split('\n')[0];
  const rec = JSON.parse(line);
  assert.deepEqual(Object.keys(rec).sort(), ['agent_id', 'at', 'detail', 'kind', 'session']);
  assert.equal(rec.kind, 'unbound-session'); assert.equal(rec.session, 'sess-1'); assert.equal(rec.agent_id, 'agent-1');
});

test('ownerRepo: linked worktree (any path) resolves to the main checkout via worktree list; plain dirs pass through', () => {
  const main = tmp(); execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: main }); execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'x'], { cwd: main, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } });
  mkdirSync(join(main, '.agents', 'telemetry', 'delivery'), { recursive: true });
  const wt = join(tmp(), 'elsewhere'); execFileSync('git', ['worktree', 'add', '-q', wt], { cwd: main });
  assert.equal(ownerRepo({ cwd: wt }, {}), realpathSync(main)); assert.equal(ownerRepo({ cwd: main }, {}), realpathSync(main)); assert.equal(ownerRepo({}, { CLAUDE_PROJECT_DIR: main }), realpathSync(main));
  assert.ok(parseTranscript('/nonexistent').firstTs === null);
});

test('register and bind in an arbitrary linked worktree, capture there, report one owner ledger', async () => {
  const { main } = await import('../scripts/delivery.mjs');
  const { assemble } = await import('../scripts/lib/report.mjs');
  const mainRepo = tmp();
  const g = (...args) => execFileSync('git', ['-C', mainRepo, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } });
  g('init', '-q', '-b', 'main'); g('commit', '-q', '--allow-empty', '-m', 'init');
  const wt = join(tmp(), 'arbitrary-linked-checkout'); g('worktree', 'add', '-q', '-b', 'feature', wt);
  const agents = join(mainRepo, '.claude', 'agents', 'js-dev'); mkdirSync(agents, { recursive: true }); writeFileSync(join(agents, 'AGENT.md'), 'role');
  const block = { campaign_id: 'sec', run_id: 'run-1', version: 1, factory: 'feature-development', observation_start: '2026-09-14T00:00:00Z', source_epoch: { from: '2026-09-14T00:00:00Z', until: null, integration_ref: 'main' }, campaign: { ref: 'sec' }, mission_kind: 'group', missions: [{ ref: 'G1', sequence: 1, tasks: [{ ref: 'TASK-023', role: 'js-dev' }] }] };
  writeFileSync(join(wt, 'plan.json'), JSON.stringify(block));
  const io = { write() {} };
  const call = (args) => main(args, { repo: wt, now: NOW, stdout: io, stderr: io, env: { DELIVERY_NO_SYNC: '1' } });
  assert.equal(await call(['plan', 'register', '--from', 'plan.json', '--id', 'reg', '--created-at', '2026-09-14T00:00:00Z']), 0);
  assert.equal(await call(['session', 'set', '--host', 'claude', '--session', 'sess-1', '--plan', R]), 0);
  assert.equal(handleStop(payload(transcripts(), { cwd: wt }), { repo: wt, now: NOW }).wrote.length, 2);
  const options = { since: '2026-09-14T00:00:00Z', cutoff: '2026-09-17T00:00:00Z', now: NOW };
  assert.deepEqual(assemble(mainRepo, options), assemble(wt, options));
  assert.equal(resolveObservations(mainRepo).active.filter((o) => o.source === 'hook').length, 2);
  assert.equal(existsSync(join(wt, '.agents', 'telemetry', 'delivery')), false);
  assert.equal(existsSync(sessionPath(mainRepo, 'claude', 'sess-1')), true);
});

test('script: malformed stdin / missing fields → exit 0, no stdout, no files', () => {
  const repo = setup();
  const before = readdirSync(deliveryDir(repo)).sort();
  for (const input of ['not json', '{}', JSON.stringify({ session_id: 'sess-1' })]) assert.equal(execFileSync('node', [SCRIPT, '--stop'], { input, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: repo, DELIVERY_NO_SYNC: '1' } }), '');
  assert.equal(resolveObservations(repo).active.length, 0);
  const after = readdirSync(deliveryDir(repo)).sort();
  // Minor (a) (review round): prove no events-*/diagnostics-* files were created, not just that
  // resolveObservations sees none (which could pass even if a diagnostics-*.jsonl file appeared).
  assert.deepEqual(after, before);
  assert.deepEqual(after.filter((f) => f.startsWith('events-') || f.startsWith('diagnostics-')), []);
});

const diagLines = (repo) => readdirSync(deliveryDir(repo)).filter((f) => f.startsWith('diagnostics-')).flatMap((f) => readFileSync(join(deliveryDir(repo), f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
const gitRepoOnBranch = (branch) => { const d = tmp(); const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' }; execFileSync('git', ['init', '-q', '-b', branch], { cwd: d }); execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'x'], { cwd: d, env }); return d; };

test('F2: unbound-session / invalid-roster diagnostics are written once per (session, kind), not once per subagent', () => {
  const repo = setup({ bind: false });
  for (const n of [1, 2, 3]) handleStop(payload(transcripts({ agentId: `agent-${n}` }), { agent_id: `agent-${n}` }), { repo, now: NOW });
  assert.deepEqual(diagLines(repo).map((d) => [d.kind, d.session]), [['unbound-session', 'sess-1']]);
  handleStop(payload(transcripts({ session: 'sess-2' }), { session_id: 'sess-2' }), { repo, now: NOW });
  assert.equal(diagLines(repo).length, 2, 'a different session is a new (session, kind)');
  const bad = setup(); const r = loadRun(bad, R); saveRun(bad, { ...r, roster: { agents: 'broken' } });
  for (const n of [1, 2]) handleStop(payload(transcripts({ agentId: `agent-${n}` }), { agent_id: `agent-${n}` }), { repo: bad, now: NOW });
  assert.deepEqual(diagLines(bad).map((d) => d.kind), ['invalid-roster']);
});
test('F2: other diagnostic kinds keep per-agent behaviour', () => {
  const repo = setup();
  for (const n of [1, 2]) handleStop(payload(transcripts({ agentId: `agent-${n}`, agentType: null }), { agent_id: `agent-${n}` }), { repo, now: NOW });
  assert.equal(diagLines(repo).filter((d) => d.kind === 'unknown-role').length, 2);
});
test('F2: dedupe scans only a bounded tail of a huge diagnostics file and still finds a recent entry', () => {
  const repo = setup({ bind: false }); mkdirSync(deliveryDir(repo), { recursive: true });
  const filler = `${JSON.stringify({ at: 'x', kind: 'no-transcript', session: 'other', agent_id: 'a', detail: 'd' })}\n`.repeat(40000);
  const slug = readdirSync(deliveryDir(repo)).length; void slug;
  handleStop(payload(transcripts()), { repo, now: NOW });
  const file = join(deliveryDir(repo), readdirSync(deliveryDir(repo)).find((f) => f.startsWith('diagnostics-')));
  writeFileSync(file, `${readFileSync(file, 'utf8')}${filler}`);
  handleStop(payload(transcripts({ agentId: 'agent-9' }), { agent_id: 'agent-9' }), { repo, now: NOW });
  assert.equal(diagLines(repo).filter((d) => d.kind === 'unbound-session').length, 2, 'the first entry rolled out of the bounded tail, so a fresh one is written once — bounded, never unbounded');
  handleStop(payload(transcripts({ agentId: 'agent-10' }), { agent_id: 'agent-10' }), { repo, now: NOW });
  assert.equal(diagLines(repo).filter((d) => d.kind === 'unbound-session').length, 2, 'and then deduped again');
});

test('F3: an unbound session auto-binds when the working branch maps to exactly one item of exactly one open run', () => {
  const repo = setup({ bind: false }); const cwd = gitRepoOnBranch('task/task-023');
  const res = handleStop(payload(transcripts(), { cwd }), { repo, now: NOW });
  assert.equal(res.diagnostic, null); assert.equal(res.wrote.length, 2);
  const bound = JSON.parse(readFileSync(sessionPath(repo, 'claude', 'sess-1'), 'utf8'));
  assert.deepEqual({ host: bound.host, session: bound.session, plan: bound.plan, bound_by: bound.bound_by }, { host: 'claude', session: 'sess-1', plan: R, bound_by: 'branch' }); assert.ok(bound.at);
  assert.equal(diagLines(repo).length, 0);
  // the binding persists: a later stop with a cwd that maps to nothing still uses it
  assert.equal(handleStop(payload(transcripts({ agentId: 'agent-2' }), { agent_id: 'agent-2', cwd: tmp() }), { repo, now: NOW }).wrote.length, 2);
});
test('F3: no branch match, an ambiguous match across runs, or no cwd → no binding, deduped unbound diagnostic', () => {
  const none = setup({ bind: false }); handleStop(payload(transcripts(), { cwd: gitRepoOnBranch('feat/unrelated') }), { repo: none, now: NOW });
  assert.equal(existsSync(sessionPath(none, 'claude', 'sess-1')), false); assert.deepEqual(diagLines(none).map((d) => d.kind), ['unbound-session']);
  const two = setup({ bind: false }); const r1 = loadRun(two, R); saveRun(two, { ...r1, run: 'sec/run-2', run_id: 'run-2', items: r1.items.map((i) => ({ ...i, item_id: i.item_id.replace(R, 'sec/run-2') })) });
  handleStop(payload(transcripts(), { cwd: gitRepoOnBranch('task/task-023') }), { repo: two, now: NOW });
  assert.equal(existsSync(sessionPath(two, 'claude', 'sess-1')), false, 'two open runs claim the branch — never guess'); assert.equal(diagLines(two).length, 1);
  const nocwd = setup({ bind: false }); handleStop(payload(transcripts()), { repo: nocwd, now: NOW }); assert.equal(existsSync(sessionPath(nocwd, 'claude', 'sess-1')), false);
});
test('F3: branch_map binding works for a run with a prefix; a closed run is never a binding candidate', () => {
  const repo = setup({ bind: false }); const r = loadRun(repo, R);
  saveRun(repo, { ...r, branch_prefix: 'bp', branch_map: [{ pattern: '-m(?<m>\\d+)-t(?<t>\\d+)$', ref: 'TASK-0{m}{t}' }] });
  handleStop(payload(transcripts(), { cwd: gitRepoOnBranch('feat/bp-m2-t3') }), { repo, now: NOW });
  assert.equal(JSON.parse(readFileSync(sessionPath(repo, 'claude', 'sess-1'), 'utf8')).plan, R);
  const closed = setup({ bind: false }); saveRun(closed, { ...loadRun(closed, R), status: 'closed' });
  assert.equal(handleStop(payload(transcripts(), { cwd: gitRepoOnBranch('task/task-023') }), { repo: closed, now: NOW }).diagnostic, null, 'no open run → nothing at all');
});

// A consumer project, 2026-10-08 (replay-identity-1008): tasks impl/review/qa owned by android-dev/tech-lead/qa-engineer. The android-dev
// prompt said "closes it after QA" and named branch `…-impl` (no word hit) → credited to qa. The role's own task must win.
test('resolveRefs: a task owned by the dispatched role wins over a word hit on another role\'s task', () => {
  const t = (ref, role) => ({ item_id: `p/task-${ref}`, ref, level: 'task', role });
  const roleRun = { items: [{ item_id: 'p/m', ref: 'FIX', level: 'mission' }, t('impl', 'android-dev'), t('review', 'tech-lead'), t('qa', 'qa-engineer')] };
  const msg = 'Implement one bug fix on branch `fix/replay-identity-1008-impl`; the orchestrator closes it after QA on device.';
  assert.deepEqual(resolveRefs(roleRun, { description: 'Fix closed Replay track identity', firstUserText: msg, role: 'android-dev' }).items.map((i) => i.ref), ['impl']);
  assert.equal(resolveRefs(roleRun, { description: '', firstUserText: msg, role: 'android-dev' }).how, 'role');
  assert.deepEqual(resolveRefs(roleRun, { description: 'QA on device', firstUserText: '', role: 'qa-engineer' }).items.map((i) => i.ref), ['qa']);
  // Without a role, the old text matching still applies.
  assert.deepEqual(resolveRefs(roleRun, { description: '', firstUserText: msg }).items.map((i) => i.ref), ['qa']);
  // Several tasks of the role: text picks among them; no hit → unattributed, never another role's task.
  const two = { items: [...roleRun.items, t('impl2', 'android-dev')] };
  assert.deepEqual(resolveRefs(two, { description: 'impl2 build', firstUserText: msg, role: 'android-dev' }).items.map((i) => i.ref), ['impl2']);
  assert.equal(resolveRefs(two, { description: 'build', firstUserText: msg, role: 'android-dev' }).items.length, 0);
  // A role owning no task (tech-lead reviewing a js-dev task in the PM flow) keeps plain text matching.
  const pm = { items: [t('TASK-023', 'js-dev')] };
  assert.deepEqual(resolveRefs(pm, { description: 'Review TASK-023', firstUserText: '', role: 'tech-lead' }).items.map((i) => i.ref), ['TASK-023']);
});

// Production case 2026-11-13: a qa-engineer dispatch "QA and land M21 T1.11" (android-dev's task) whose brief also named
// QA's own T1.16 as a later gap. The role ruling looked only at QA's own tasks and credited T1.16. A task named by an id-like ref in
// the description is the task the dispatch is for; the role ruling still guards plain-word refs ("qa", "impl").
test('resolveRefs: a task id named in the description wins over the role\'s own task named only in the brief', () => {
  const t = (ref, role) => ({ item_id: `p/${ref}`, ref, level: 'task', role });
  // The mission ref holds a digit and is named in the description, as in production: only tasks may take the dispatch this way.
  const run = { items: [{ item_id: 'p/M21', ref: 'M21', level: 'mission' }, t('T1.11', 'android-dev'), t('T1.16', 'qa-engineer')] };
  const brief = 'QA the T1.11 task. The live-edge figures pass stays a device gap held for the operator (T1.16 covers it).';
  const refs = (o) => resolveRefs(run, { firstUserText: brief, role: 'qa-engineer', ...o }).items.map((i) => i.ref);
  assert.deepEqual(refs({ description: 'QA and land M21 T1.11' }), ['T1.11']);
  assert.equal(resolveRefs(run, { description: 'QA and land M21 T1.11', firstUserText: brief, role: 'qa-engineer' }).how, 'description');
  // The role's own task named in the description still wins, even next to another task's id.
  assert.deepEqual(refs({ description: 'QA T1.16 after T1.11' }), ['T1.16']);
  // No task id in the description: the role ruling is unchanged (own task, found in the brief).
  assert.deepEqual(refs({ description: 'QA pass' }), ['T1.16']);
  // Two other tasks' ids in the description: no single answer there, so the role ruling decides.
  const three = { items: [...run.items, t('T1.12', 'android-dev')] };
  assert.deepEqual(resolveRefs(three, { description: 'QA T1.11 and T1.12', firstUserText: brief, role: 'qa-engineer' }).items.map((i) => i.ref), ['T1.16']);
  // Plain-word refs (no digit) never take a dispatch from the role's own task, in the description either (the 10-08 case).
  const words = { items: [t('impl', 'android-dev'), t('qa', 'qa-engineer')] };
  assert.deepEqual(resolveRefs(words, { description: 'Implement the fix, then QA', firstUserText: '', role: 'android-dev' }).items.map((i) => i.ref), ['impl']);
  // A cancelled task named in the description does not take it: the role ruling decides.
  const cancelled = { items: run.items.map((i) => (i.ref === 'T1.11' ? { ...i, cancelled: true } : i)) };
  assert.deepEqual(resolveRefs(cancelled, { description: 'QA and land T1.11', firstUserText: brief, role: 'qa-engineer' }).items.map((i) => i.ref), ['T1.16']);
  // A role owning several tasks, none named: the named task of another role still takes it (before, it stayed unattributed).
  const several = { items: [...run.items, t('T1.17', 'qa-engineer')] };
  assert.deepEqual(resolveRefs(several, { description: 'QA and land T1.11', firstUserText: '', role: 'qa-engineer' }).items.map((i) => i.ref), ['T1.11']);
  // Known trade-off, chosen from the replay of 2026-11-14 (16 of 17 moved dispatches in two projects were QA of a build task): a
  // role's own task that is itself about the named task ("TASK-024: review TASK-023") loses the dispatch to the named task.
  const reviewPlan = { items: [t('TASK-023', 'js-dev'), t('TASK-024', 'tech-lead')] };
  assert.deepEqual(resolveRefs(reviewPlan, { description: 'Review TASK-023', firstUserText: 'Your task TASK-024: review the PR for TASK-023', role: 'tech-lead' }).items.map((i) => i.ref), ['TASK-023']);
});

test('crossedTasks: an agent credited with another role\'s task is flagged when later sent a further task of that role', () => {
  const t = (ref, role) => ({ item_id: `p/${ref}`, ref, level: 'task', role });
  const run = { items: [t('T1.11', 'android-dev'), t('T1.12', 'android-dev'), t('T1.16', 'qa-engineer'), t('impl', 'android-dev')] };
  const crossed = (attributedRef, text) => crossedTasks(run, { followUps: [{ text }], role: 'qa-engineer', attributed: new Set([`p/${attributedRef}`]) }).map((i) => i.ref);
  assert.deepEqual(crossed('T1.11', 'Next: QA T1.12.'), ['T1.12']);
  // Plain-word refs of other roles still never count.
  assert.deepEqual(crossed('T1.11', 'then impl the fix'), []);
  // Credited to its own task, a role owning another task is checked against its own only (unchanged).
  const own = { items: [...run.items, t('T1.17', 'qa-engineer')] };
  assert.deepEqual(crossedTasks(own, { followUps: [{ text: 'Next: QA T1.12, then T1.17.' }], role: 'qa-engineer', attributed: new Set(['p/T1.16']) }).map((i) => i.ref), ['T1.17']);
});

// Production case: a dev dispatched for its first task was messaged five more in the same transcript. Its first brief names only
// that task, so every later task stayed on it; the follow-ups show the crossing, and the usage rows show the context it ran at.
const resumedTranscript = ({ agentId = 'agent-40', followUps = ['The coordinator sent a message while you were working: #533 (TASK-023) merged. Next: **TASK-034**, the save path.'] } = {}) => {
  const t = transcripts({ agentId, complete: false }); const at = (m) => `2026-09-16T09:${String(m).padStart(2, '0')}:00.000Z`;
  const usage = (ctx) => ({ input_tokens: 10, cache_read_input_tokens: ctx - 10, cache_creation_input_tokens: 0 });
  const rows = [
    { type: 'user', timestamp: at(0), message: { role: 'user', content: [{ type: 'text', text: 'You are js-dev. Implement TASK-023.' }] } },
    { type: 'user', timestamp: at(0), message: { role: 'user', content: [{ type: 'text', text: '<command-message>tdd</command-message> TASK-034 is mentioned in a skill body' }] } },
    // one API turn streamed as two records with the same message id → counted once
    { type: 'assistant', timestamp: at(1), message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'x' }], usage: usage(120_000) } },
    { type: 'assistant', timestamp: at(1), message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'working' }], usage: usage(120_000) } },
    { type: 'user', timestamp: at(2), message: { role: 'user', content: [{ type: 'text', text: '[SYSTEM NOTIFICATION - NOT USER INPUT] background task done; TASK-034 unrelated' }] } },
    // the host's shape for a message sent to a running subagent: isMeta with origin.kind 'coordinator'
    ...followUps.map((text, k) => ({ type: 'user', timestamp: at(3 + k), isMeta: true, origin: { kind: 'coordinator' }, message: { role: 'user', content: text } })),
    { type: 'user', timestamp: at(9), isMeta: true, origin: { kind: 'task-notification' }, message: { role: 'user', content: 'TASK-034 background build finished' } },
    { type: 'user', timestamp: at(9), isMeta: true, origin: { kind: 'peer' }, message: { role: 'user', content: 'Another Claude session mentions TASK-034' } },
    { type: 'user', timestamp: at(20), isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation. TASK-034 …' } },
    { type: 'assistant', timestamp: at(30), message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'done' }], usage: usage(640_000) } },
  ];
  writeFileSync(t.child, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return t;
};
test('parseTranscript: follow-ups exclude host notifications, skill preloads and compaction summaries; turns dedupe by message id', () => {
  const tr = parseTranscript(resumedTranscript().child);
  assert.equal(tr.firstUserText, 'You are js-dev. Implement TASK-023.');
  assert.equal(tr.followUps.length, 1); assert.match(tr.followUps[0].text, /Next: \*\*TASK-034\*\*/);
  assert.deepEqual(tr.stats, { turns: 2, turns_over_500k: 1, max_context: 640_000, compactions: 1 });
});
test('handleStop: a resumed agent sent another task → task-crossing diagnostic once per agent; attribution unchanged; stats on dispatch_ended', () => {
  const repo = setup(); const t = resumedTranscript(); const p = payload(t, { agent_id: 'agent-40' });
  const r = handleStop(p, { repo, now: NOW });
  assert.equal(r.diagnostic, 'task-crossing');
  const obs = resolveObservations(repo).active.filter((o) => o.agentId === 'agent-40');
  assert.deepEqual([...new Set(obs.map((o) => o.ref))], ['TASK-023'], 'the hook flags, it does not split one transcript across tasks');
  const agent = obs.find((o) => o.event === 'dispatch_ended').meta.agent;
  const { usage: u, cost_usd, unpriced_models, split, crossed, ...profile } = agent;
  assert.deepEqual(profile, { turns: 2, turns_over_500k: 1, max_context: 640_000, compactions: 1, follow_ups: 1 });
  assert.deepEqual(crossed, [`${R}/task-task-034`], 'the cost record names the task it also worked on by item id, so neither is trained on');
  // Fixture rows carry no model id: usage is still counted (deduplicated by message id), but nothing is priced and that is said.
  assert.deepEqual(u, { unknown: { input: 20, output: 0, cache_write: 0, cache_write_1h: 0, cache_read: 759_980 } });
  assert.equal(cost_usd, 0); assert.deepEqual(unpriced_models, ['unknown']); assert.equal(split, 1);
  const lines = () => diagLines(repo).filter((d) => d.kind === 'task-crossing');
  assert.equal(lines().length, 1); assert.match(lines()[0].detail, /TASK-034 after its first task \(TASK-023\)/);
  handleStop(p, { repo, now: NOW + 1000 }); assert.equal(lines().length, 1, 'a later stop of the same agent adds no second line');
});
test('handleStop: follow-ups on the same task (review comments, CI) are not a crossing', () => {
  const repo = setup(); const t = resumedTranscript({ agentId: 'agent-41', followUps: ['Rio left two comments on TASK-023; fix them on the same PR.', 'CI is red on the lint step.'] });
  assert.equal(handleStop(payload(t, { agent_id: 'agent-41' }), { repo, now: NOW }).diagnostic, null);
  assert.equal(diagLines(repo).filter((d) => d.kind === 'task-crossing').length, 0);
  assert.ok(!('crossed' in resolveObservations(repo).active.find((o) => o.agentId === 'agent-41' && o.event === 'dispatch_ended').meta.agent), 'no crossing, no marker');
});

// PR #105 review: the writer side of effort — what the hook records for a priced transcript.
test('handleStop prices the final usage: 1h cache writes apart, fast mode keyed and doubled; a broken price override marks it unpriced', () => {
  const priced = (repo) => {
    const t = transcripts();
    const u = (o) => ({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...o });
    const lines = [
      { type: 'user', timestamp: '2026-09-16T09:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: 'You are js-dev. Implement TASK-023.' }] } },
      // m1 streams twice; its final record carries 1,000 cache-write tokens of which 400 are 1-hour writes.
      { type: 'assistant', timestamp: '2026-09-16T09:10:00.000Z', message: { id: 'm1', model: 'claude-sonnet-5-5', role: 'assistant', content: [{ type: 'tool_use', id: 'x' }], usage: u({ output_tokens: 1 }) } },
      { type: 'assistant', timestamp: '2026-09-16T09:10:01.000Z', message: { id: 'm1', model: 'claude-sonnet-5-5', role: 'assistant', content: [{ type: 'tool_use', id: 'x' }], usage: u({ output_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000, cache_creation: { ephemeral_5m_input_tokens: 600_000, ephemeral_1h_input_tokens: 400_000 } }) } },
      { type: 'assistant', timestamp: '2026-09-16T10:00:00.000Z', message: { id: 'm2', model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'done' }], usage: u({ output_tokens: 1_000_000, speed: 'fast' }) } },
    ];
    writeFileSync(t.child, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
    handleStop(payload(t), { repo, now: NOW });
    return resolveObservations(repo).active.find((o) => o.event === 'dispatch_ended').meta.agent;
  };
  const a = priced(setup());
  assert.deepEqual(a.usage['claude-sonnet-5-5'], { input: 0, output: 1_000_000, cache_write: 600_000, cache_write_1h: 400_000, cache_read: 0 });
  assert.deepEqual(a.usage['claude-opus-5-5#fast'], { input: 0, output: 1_000_000, cache_write: 0, cache_write_1h: 0, cache_read: 0 });
  // Sonnet 5.5: $10 output + 0.6 × $2.50 (5m) + 0.4 × $4 (1h = 2 × input) = $13.10; Opus 5.5 fast output: 2 × $20 = $40.
  assert.equal(a.cost_usd, 53.1); assert.equal(a.split, 1); assert.equal(a.unpriced_models, undefined);

  const broken = setup(); writeFileSync(join(deliveryDir(broken), 'prices.json'), '{ "models": ');
  const b = priced(broken);
  assert.deepEqual(b.unpriced_models, ['<prices-unreadable>'], 'a broken override never prices silently at list');
});

test('handleStop: deletes that agent\'s .pending-budget file and leaves other agents\' files', () => {
  const repo = setup(); const t = transcripts(); const d = deliveryDir(repo);
  const mine = join(d, `.pending-budget-${sha256('claude:sess-1:agent-1')}.json`), other = join(d, `.pending-budget-${sha256('claude:sess-1:agent-2')}.json`);
  writeFileSync(mine, '{}'); writeFileSync(other, '{}');
  handleStop(payload(t), { repo, now: NOW });
  assert.equal(existsSync(mine), false, 'own cursor removed'); assert.equal(existsSync(other), true, 'other agent cursor kept');
});

/** An Agent call with `effort` (or none) allowed by PreToolUse; its transcript and metadata are written, the stop is left to the test. */
const started = (repo, agentId, toolUseId, effort) => {
  const t = transcripts({ agentId });
  writeFileSync(t.child.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType: 'js-dev', description: 'Implement TASK-023 build-report core', toolUseId }));
  handleBudget({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: toolUseId, session_id: 'sess-1', cwd: repo,
    tool_input: { description: 'Implement TASK-023', prompt: 'Implement TASK-023.', subagent_type: 'js-dev', ...(effort ? { effort } : {}) } }, { repo, now: NOW });
  return t;
};
const effortNotes = (repo) => readdirSync(deliveryDir(repo)).filter((f) => f.startsWith('.pending-effort-'));

test('effort: an Agent call\'s stated effort reaches the dispatched observation and the stored run; unstated stays null', () => {
  const repo = setup();
  handleStop(payload(started(repo, 'agent-1', 'toolu_1', 'high'), { agent_id: 'agent-1' }), { repo, now: NOW });
  handleStop(payload(started(repo, 'agent-2', 'toolu_2', null), { agent_id: 'agent-2' }), { repo, now: NOW });
  const dispatched = (agentId) => resolveObservations(repo).active.find((o) => o.event === 'dispatched' && o.agentId === agentId);
  assert.equal(dispatched('agent-1').meta.effort, 'high'); assert.equal('effort' in dispatched('agent-2').meta, false);
  const stored = reduce(readDispatches(repo));
  assert.equal(stored.get('claude:sess-1:agent-1').effort, 'high'); assert.equal(stored.get('claude:sess-1:agent-2').effort, null);
  assert.deepEqual(effortNotes(repo), [], 'the note is removed once the run is recorded');
});

test('effort: two outstanding dispatches stopped in reverse order under a busy lock each keep their own; a failed capture keeps its note', () => {
  const repo = setup(), lock = join(deliveryDir(repo), '.lock');
  const t1 = started(repo, 'agent-1', 'toolu_1', 'high'), t2 = started(repo, 'agent-2', 'toolu_2', 'low');
  assert.equal(effortNotes(repo).length, 2);
  mkdirSync(lock); let waits = 0;
  handleStop(payload(t2, { agent_id: 'agent-2' }), { repo, now: NOW, lockRetry: { sleep: () => { if (++waits === 2) rmSync(lock, { recursive: true }); } } });
  assert.equal(reduce(readDispatches(repo)).get('claude:sess-1:agent-2').effort, 'low', 'captured on a retry');
  mkdirSync(lock);
  handleStop(payload(t1, { agent_id: 'agent-1' }), { repo, now: NOW, lockRetry: { sleep: () => {} } });
  assert.equal(reduce(readDispatches(repo)).has('claude:sess-1:agent-1'), false);
  assert.equal(effortNotes(repo).length, 1, 'the lock never freed: the note is kept for the next stop');
  rmSync(lock, { recursive: true });
  handleStop(payload(t1, { agent_id: 'agent-1' }), { repo, now: NOW });
  assert.equal(reduce(readDispatches(repo)).get('claude:sess-1:agent-1').effort, 'high');
  assert.deepEqual(effortNotes(repo), []);
});

test('effort: a stop sweeps notes older than a week, at most 50 per stop, and keeps newer ones', () => {
  const repo = setup(), d = deliveryDir(repo), age = (path, days) => utimesSync(path, new Date(NOW - days * 86400_000), new Date(NOW - days * 86400_000));
  const write = (name, days) => { const p = join(d, `.pending-effort-${name}`); writeFileSync(p, 'high'); age(p, days); };
  write('running', 6); write('stale', 8);
  handleStop(payload(transcripts()), { repo, now: NOW });
  assert.deepEqual(effortNotes(repo), ['.pending-effort-running'], 'an agent may still run after a day');
  rmSync(join(d, '.pending-effort-running'));
  for (let i = 0; i < 60; i++) write(`old-${String(i).padStart(2, '0')}`, 8);
  handleStop(payload(transcripts({ agentId: 'agent-2' }), { agent_id: 'agent-2' }), { repo, now: NOW });
  assert.equal(effortNotes(repo).length, 10, 'one stop checks 50 notes');
  handleStop(payload(transcripts({ agentId: 'agent-3' }), { agent_id: 'agent-3' }), { repo, now: NOW });
  assert.deepEqual(effortNotes(repo), [], 'the next stop reaches the rest');
});

// A capture that fails must leave a trace: with none, a lost dispatch reads as no spend.
/** Injected failure: the plans folder is replaced by a file, so reading the runs throws inside the stop handler. */
const breakPlans = (repo) => { rmSync(plansDir(repo), { recursive: true }); writeFileSync(plansDir(repo), 'not a folder'); };

test('handleStop: a failure inside the stop handler writes one stop-hook-failed diagnostic per agent and returns normally', () => {
  const repo = setup(); const t = transcripts(); breakPlans(repo);
  const first = handleStop(payload(t), { repo, now: NOW });
  assert.deepEqual(first, { wrote: [], diagnostic: null }, 'same result as before the diagnostic existed');
  let failed = diagLines(repo).filter((d) => d.kind === 'stop-hook-failed');
  assert.equal(failed.length, 1);
  assert.deepEqual(Object.keys(failed[0]).sort(), ['agent_id', 'at', 'detail', 'kind', 'session']);
  assert.equal(failed[0].session, 'sess-1'); assert.equal(failed[0].agent_id, 'agent-1'); assert.match(failed[0].detail, /ENOTDIR/);
  assert.ok(!failed[0].detail.includes('\n') && failed[0].detail.length <= 300);
  assert.deepEqual(handleStop(payload(t), { repo, now: NOW }), { wrote: [], diagnostic: null });
  assert.equal(diagLines(repo).filter((d) => d.kind === 'stop-hook-failed').length, 1, 'a second stop of the same agent adds no line');
  handleStop(payload(transcripts({ agentId: 'agent-2' }), { agent_id: 'agent-2' }), { repo, now: NOW });
  failed = diagLines(repo).filter((d) => d.kind === 'stop-hook-failed');
  assert.deepEqual(failed.map((d) => d.agent_id), ['agent-1', 'agent-2']);
});

test('handleStop: when the failure diagnostic cannot be written either, the hook still returns normally', () => {
  const repo = setup(); const t = transcripts(); breakPlans(repo);
  // The diagnostics file path is taken by a folder, so the append fails too.
  handleStop(payload(t), { repo, now: NOW });
  const file = readdirSync(deliveryDir(repo)).find((f) => f.startsWith('diagnostics-'));
  rmSync(join(deliveryDir(repo), file)); mkdirSync(join(deliveryDir(repo), file));
  assert.deepEqual(handleStop(payload(transcripts({ agentId: 'agent-3' }), { agent_id: 'agent-3' }), { repo, now: NOW }), { wrote: [], diagnostic: null });
});

test('script: a failing stop handler exits 0 with no output and leaves the diagnostic', () => {
  const repo = setup(); const t = transcripts(); breakPlans(repo);
  const out = execFileSync('node', [SCRIPT, '--stop'], { input: JSON.stringify(payload(t, { cwd: repo })), encoding: 'utf8', env: { ...process.env, DELIVERY_NO_SYNC: '1', CLAUDE_PROJECT_DIR: repo }, stdio: ['pipe', 'pipe', 'pipe'] });
  assert.equal(out, '');
  assert.equal(diagLines(repo).filter((d) => d.kind === 'stop-hook-failed').length, 1);
});

test('a run of a factory with no role map: a named role is not recorded and no invalid-roster diagnostic is written; the dispatch is still captured', () => {
  const repo = tmp(); mkdirSync(deliveryDir(repo), { recursive: true });
  const d = join(repo, '.claude', 'agents', 'security-lead'); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'AGENT.md'), 'role');
  saveRun(repo, { ...run, roster: makeRoster(repo, ['security-testing']) });
  mkdirSync(sessionsDir(repo), { recursive: true }); writeFileSync(sessionPath(repo, 'claude', 'sess-1'), JSON.stringify({ host: 'claude', session: 'sess-1', plan: R }));
  assert.deepEqual(handleStop(payload(transcripts({ agentType: 'security-lead' })), { repo, now: NOW }), { wrote: [], diagnostic: null });
  assert.equal(resolveObservations(repo).active.length, 0);
  assert.deepEqual(readdirSync(deliveryDir(repo)).filter((f) => f.startsWith('diagnostics-')), []);
  assert.ok(readdirSync(deliveryDir(repo)).some((f) => f.startsWith('dispatches-')));
});
