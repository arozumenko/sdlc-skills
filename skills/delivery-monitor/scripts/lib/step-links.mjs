// STDLIB ONLY. What an agent's own shell commands prove about commits and pull requests (one step, one call). Evidence is a fact of
// git's local log, matched to the command that made it, or a successful command that acts on a named change. A branch name, a
// commit id in some output or a folder the agent sat in proves nothing. Which change a commit belongs to is decided later
// (changes.mjs), when pull requests are known.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { git, isAncestor } from './git.mjs';
import { folderLog, replacedCommits } from './git-log.mjs';
import { resolveOwnerRepo, sha256 } from './paths.mjs';
import { simpleCommands } from './shell.mjs';

const MAX_ACTS = 200;
/** `git [options] <verb> args` → `{verb, args, known, dir}` with `-C` applied; null for any other command. */
function gitCall(c) {
  if (c.argv[0] !== 'git') return null;
  let i = 1, dir = c.dir;
  for (; i < c.argv.length && c.argv[i].startsWith('-'); i++) {
    if (c.argv[i] === '-C') { i++; dir = c.known[i] && (dir != null || c.argv[i]?.startsWith('/')) ? resolve(dir ?? '/', c.argv[i]) : null; }
    else if (['-c', '--git-dir', '--work-tree', '--namespace'].includes(c.argv[i])) { if (c.argv[i] !== '-c') dir = null; i++; }
  }
  return { verb: c.argv[i], args: c.argv.slice(i + 1), known: c.known.slice(i + 1), dir, loop: c.loop, input: c.input };
}
const has = (args, ...flags) => args.some((a) => flags.includes(a));
/** True when the command text gives the commit's message, so a commit with another one is not this command's. */
const showsMessage = (g) => g.args.some((a, i) => (/^-\w*m$/.test(a) || a === '--message') && g.known[i + 1]) || g.args.some((a, i) => (a.startsWith('--message=') || /^-m./.test(a)) && g.known[i]) || g.args.some((a, i) => (/^-\w*F$/.test(a) || a === '--file') && g.args[i + 1] === '-');

/** The first line of each message the command gives, hashed: enough to find the commit later, and no text is kept. */
const messageOf = (g) => { const i = g.args.findIndex((a, k) => (/^-\w*m$/.test(a) || a === '--message') && g.known[k + 1]), text = i >= 0 ? g.args[i + 1] : showsMessage(g) ? g.input() : null; return text ? [sha256(text.trimStart().split('\n')[0]).slice(0, 16)] : []; };

/** `[{path, branch, at}]`: the worktrees these shell calls made. */
export function worktreesOf(runs) {
  return runs.flatMap((run) => simpleCommands(run.command, run.cwd).map(gitCall).filter((g) => g?.verb === 'worktree' && g.args[0] === 'add' && g.dir).flatMap((g) => {
    const b = g.args.findIndex((a) => a === '-b' || a === '-B'), rest = g.args.slice(1).filter((a, i, all) => !a.startsWith('-') && !/^-[bB]$/.test(all[i - 1] ?? ''));
    const branch = b > 0 ? g.args[b + 1] : rest[1]; return rest[0] && branch ? [{ path: resolve(g.dir, rest[0]), branch, at: run.start }] : [];
  }));
}

/** The project's default branch as this checkout knows it. */
export function defaultBranch(repo) {
  const head = git(repo, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']); if (head) return head.replace(/^origin\//, '');
  return ['main', 'master', 'trunk'].find((b) => git(repo, ['rev-parse', '-q', '--verify', `refs/heads/${b}`]) != null) ?? null;
}

const TEST = [/^(?:npm|pnpm|yarn|bun) (?:run )?(?:test|build|check|lint|typecheck|e2e|ci)\b/, /^(?:npx|pnpm exec|bunx) (?:jest|vitest|playwright|tsc|eslint)\b/, /^(?:jest|vitest|pytest|tox|ruff|mypy|phpunit|rspec|ctest|tsc|swiftlint)\b/, /^node (?:\S+ )*--test\b/, /^python3? -m (?:pytest|unittest)\b/, /^(?:uv|poetry|pipenv) run (?:\S+ )*?(?:pytest|ruff|mypy|python3? -m pytest)\b/,
  /^(?:\S*\/)?(?:gradlew?|mvnw?)\b/, /^(?:cargo|go|swift|dotnet|bazel) (?:test|build|check|vet)\b/, /^make (?:\S+ )*(?:test|check|build|lint|all)\S*/, /^xcodebuild\b/, /^bundle exec (?:rspec|rake)\b/];

/** `gh pr <verb> …` or a writing `gh api` call on one pull request → `{verb, pr, repo, branch}`; null for anything else. */
function ghAct(c) {
  if (c.argv[0] !== 'gh') return null;
  const args = c.argv.slice(1), flag = (...names) => { const i = args.findIndex((a) => names.includes(a)); return i < 0 ? null : args[i + 1] ?? null; };
  if (args[0] === 'pr' && ['diff', 'checkout', 'comment', 'review', 'merge'].includes(args[1])) {
    const target = args[2] && !args[2].startsWith('-') ? args[2] : null, url = /github[^/]*\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(target ?? '');
    if (target && !c.known[3]) return null;
    const repo = url?.[1] ?? flag('-R', '--repo');
    if (url || /^#?\d+$/.test(target ?? '')) return { verb: args[1], pr: Number(url?.[2] ?? target.replace('#', '')), repo };
    return repo ? null : { verb: args[1], branch: target };
  }
  if (args[0] === 'api') {
    const path = args.find((a) => /(?:pulls|issues)\/\d+\//.test(a)), m = /^\/?repos\/([^/]+\/[^/]+)\/(pulls|issues)\/(\d+)\/(reviews|comments|merge|files)\b/.exec(path ?? ''); if (!m) return null;
    const writes = (flag('-X', '--method') ?? (args.some((a) => /^(?:-f|-F|--field|--raw-field|--input)$/.test(a)) ? 'POST' : 'GET')).toUpperCase() !== 'GET';
    if (m[4] === 'files' ? writes || m[2] !== 'pulls' : !writes) return null;
    return { verb: { reviews: 'review', comments: 'comment', merge: 'merge', files: 'diff' }[m[4]], pr: Number(m[3]), repo: /[{}]/.test(m[1]) ? null : m[1] };
  }
  return null;
}

/** `runs`: the step's shell calls in order, `{command, cwd, branch, start, end, text, ok, background}` with times in ms; `branch` is
 * the one its record names. Returns evidence in the order found:
 * - `{t: 'commit', sha, kind, how, at, branch}`, kind "wrote", "took part" or "unclear";
 * - `{t: 'replaced', from, to}`: a rebase, amend or cherry-pick made `to` out of `from`;
 * - `{t: 'act', verb, pr, repo}` or `{t: 'act', verb, sha}`: the step acted on that pull request, or on the branch that had this tip. */
export function stepEvidence({ repo, runs, worktrees = [] }) {
  const owner = resolveOwnerRepo(repo), out = [], logs = new Map(), mine = new Map(), named = [...worktrees, ...worktreesOf(runs)];
  const stepEnd = Math.max(0, ...runs.map((r) => r.end ?? r.start));
  const ours = new Map(), own = (dir) => { if (!ours.has(dir)) { let o = null; try { o = existsSync(dir) && git(dir, ['rev-parse', '--git-dir']) != null && resolveOwnerRepo(dir) === owner; } catch { o = false; } ours.set(dir, o); } return ours.get(dir); };
  const logOf = (dir) => { if (!logs.has(dir)) logs.set(dir, folderLog(dir) ?? []); return logs.get(dir); };
  const branchLogs = new Map(), logOfBranch = (b) => { if (!branchLogs.has(b)) branchLogs.set(b, folderLog(owner, b)); return branchLogs.get(b); };
  let all; /** Every commit git still has, on a branch or only in a log. */ const everyCommit = () => (all ??= (git(owner, ['log', '--all', '--reflog', '--no-merges', '--format=%H%x1f%ct%x1f%s']) ?? '').split('\n').filter(Boolean).map((l) => { const [sha, ct, subject] = l.split('\x1f'); return { sha, at: Number(ct) * 1000, subject }; }));
  let main; const mainBranch = () => (main === undefined ? (main = defaultBranch(owner)) : main);
  const add = (e) => { const key = JSON.stringify([e.t, e.verb, e.pr, e.repo, e.sha, e.from, e.to, e.sha == null ? e.branch : null]); const at = out.findIndex((x) => x.key === key); if (at < 0) out.push({ key, e }); };
  /** The tip a branch name stands for now, when the branch holds work of its own. */
  const tip = (dir, name) => {
    if (!name || name.startsWith('-') || name.replace(/^origin\//, '') === mainBranch()) return null;
    const sha = git(dir, ['rev-parse', '-q', '--verify', `refs/heads/${name}`]) ?? git(dir, ['rev-parse', '-q', '--verify', `refs/remotes/${name}`]) ?? git(dir, ['rev-parse', '-q', '--verify', `refs/remotes/origin/${name}`]);
    return ownWork(sha);
  };
  const ownWork = (sha) => { const base = sha && mainBranch() && ['refs/remotes/origin/', 'refs/heads/'].map((p) => p + mainBranch()).filter((r) => git(owner, ['rev-parse', '-q', '--verify', r]) != null); return sha && base.length && base.every((b) => isAncestor(owner, sha, b) === false) ? sha : null; };
  /** The commit and branch a folder had checked out at a time, from its log. */
  const headAt = (dir, at) => { const log = logOf(dir), i = log.findLastIndex((e) => e.at <= at); return i < 0 ? null : log[i]; };

  for (const run of runs) {
    const from = Math.floor(run.start / 1000) * 1000, to = run.background || run.end == null ? stepEnd : run.end;
    const calls = simpleCommands(run.command, run.cwd), makers = new Map();
    for (const c of calls) {
      const g = gitCall(c);
      if (g && ['rebase', 'cherry-pick'].includes(g.verb) && g.dir && own(g.dir)) logOf(g.dir);
      if (g && ['commit', 'merge', 'pull', 'revert'].includes(g.verb) && g.dir && !has(g.args, '--dry-run', '--abort', '--no-commit')) makers.set(g.dir, [...(makers.get(g.dir) ?? []), g]);
    }
    for (const [dir, made] of makers) commitsOf(run, dir, made, from, to);
    if (run.ok) for (const c of calls) actOf(run, c, to);
  }

  function commitsOf(run, dir, made, from, to) {
    const gone = !existsSync(dir); if (!gone && !own(dir)) return;
    let log = null;
    if (!gone) log = logOf(dir);
    else {
      const inside = named.filter((w) => w.at <= run.start && (dir === w.path || dir.startsWith(`${w.path}/`))).at(-1), names = [...new Set([inside?.branch, run.branch].filter(Boolean))];
      // A folder nobody can look at is this project's only when its branch is.
      // The branch in the record may be the one of another folder: there the command has to show the commit's message.
      for (const [i, b] of names.entries()) { const l = logOfBranch(b); if (l?.some((e) => e.made && e.at >= from && e.at <= to && (i === 0 || (e.subject.length > 2 && run.command.includes(e.subject))))) { log = l; break; } }
      if (!log && (inside || dir.startsWith(`${owner}/`))) { const l = everyCommit().filter((e) => e.at >= from && e.at <= to && e.subject.length > 2 && run.command.includes(e.subject)); if (l.length && l.length <= made.length) log = l.map((e) => ({ ...e, made: 'commit', branch: names[0] ?? null })); }
      if (!log) { if (run.ok && names.length && made.some((g) => g.verb === 'commit') && (inside || dir.startsWith(`${owner}/`))) add({ t: 'commit', sha: null, kind: 'unclear', how: 'log gone', at: run.start, from, to, said: made.flatMap(messageOf), branch: names[0] }); return; }
    }
    const entries = log.map((e, i) => ({ ...e, before: log[i - 1]?.sha ?? null })).filter((e) => e.made && e.at >= from && e.at <= to);
    for (const [kind, fits] of [['commit', (g) => (g.verb === 'commit' && !has(g.args, '--amend')) || g.verb === 'revert'], ['amend', (g) => g.verb === 'commit' && has(g.args, '--amend')], ['merge', (g) => g.verb !== 'revert']]) {
      const cmds = made.filter(fits), found = entries.filter((e) => e.made === kind); if (!cmds.length || !found.length) continue;
      const shown = (e) => (new RegExp(`\\[[^\\]\\n]*\\b${e.sha.slice(0, 7)}[0-9a-f]*\\]`).test(run.text ?? '') ? 'id' : e.subject.length > 2 && run.command.includes(e.subject) ? 'message' : null);
      const sure = found.filter(shown), rest = found.filter((e) => !shown(e));
      // Commands whose message the text does not give; a commit with some other message can only be theirs.
      const silent = cmds.filter((g) => g.verb !== 'commit' || !showsMessage(g));
      const unique = silent.length > 0 && !silent.some((g) => g.loop) && rest.length <= silent.length && run.ok && !run.background;
      for (const e of sure) credit(e, shown(e));
      for (const e of rest) if (unique) credit(e, 'time'); else if (silent.length || (run.ok && !sure.length && rest.length <= cmds.length)) credit(e, 'time', 'unclear');
    }
  }
  function credit(e, how, kind = null) {
    kind ??= e.made === 'merge' || (e.made === 'amend' && mine.get(e.before) !== 'wrote') ? 'took part' : 'wrote';
    mine.set(e.sha, kind); add({ t: 'commit', sha: e.sha, kind, how, at: e.at, branch: e.branch });
  }
  function actOf(run, c, to) {
    if (out.length > MAX_ACTS + mine.size) return;
    const act = (verb, sha) => { if (sha) add({ t: 'act', verb, sha }); };
    const gh = ghAct(c);
    const g = gitCall(c), dir = g ? g.dir : c.dir;
    // Without a repository in the command, the number is one of the folder's repository.
    if (gh?.pr) { if (gh.repo || (dir && (own(dir) || (!existsSync(dir) && (dir.startsWith(`${owner}/`) || named.some((w) => dir === w.path)))))) add({ t: 'act', verb: gh.verb, pr: gh.pr, repo: gh.repo }); return; }
    if (!dir || !own(dir)) return;
    const here = () => { const h = headAt(dir, to); return h?.branch && h.branch !== mainBranch() ? ownWork(h.sha) : null; };
    if (gh) { act(gh.verb, gh.branch ? tip(dir, gh.branch) : here()); return; }
    if (g) {
      const plain = g.args.filter((a, i) => !a.startsWith('-') && g.known[i]);
      if (g.verb === 'switch' || g.verb === 'checkout') { if (plain.length === 1 && !has(g.args, '-b', '-B', '-c', '-C', '--', '--orphan', '--detach')) act('checkout', tip(dir, plain[0])); }
      else if (g.verb === 'merge') { for (const b of plain) act('merge', tip(dir, b)); }
      else if (g.verb === 'diff' && !has(g.args, '--cached', '--staged')) {
        const end = g.args.indexOf('--'), range = (end < 0 ? plain : plain.filter((a) => g.args.indexOf(a) < end)).find((a) => /\.\./.test(a)) ?? null;
        if (range) for (const side of range.split(/\.{2,3}/)) act('diff', side === '' || side === 'HEAD' ? here() : tip(dir, side));
      }
      return;
    }
    const text = c.argv.join(' '); if (TEST.some((re) => re.test(text)) && !/^\S*(?:gradlew?|mvnw?) (?:--stop|--version|-v|tasks|clean)$/.test(text)) act('test', here());
  }

  const started = Math.min(...runs.map((r) => r.start));
  for (const [dir, log] of logs) {
    const i = log.findIndex((e) => e.at >= started - 1000); if (i < 0) continue;
    for (const [a, b] of replacedCommits(dir, log.slice(Math.max(0, i - 1)), [...mine.keys()])) add({ t: 'replaced', from: a, to: b });
  }
  return out.map((x) => x.e);
}
