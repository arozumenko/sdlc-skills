// STDLIB ONLY. What an agent's own shell commands prove about commits and pull requests (one step, one call). Evidence is a fact of
// git's local log, matched to the command that made it, or a successful command that acts on a named change. A branch name, a
// commit id in some output or a folder the agent sat in proves nothing. Which change a commit belongs to is decided later
// (changes.mjs), when pull requests are known.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { git, gitOrThrow, isAncestor, OutOfTime, timeLeft } from './git.mjs';
import { folderLog, replacedCommits } from './git-log.mjs';
import { resolveOwnerRepo, sha256 } from './paths.mjs';
import { simpleCommands } from './shell.mjs';

const MAX_ACTS = 1000;
/** Git drops the entries of a log that no branch holds after 30 days. */
const LOG_KEPT_MS = 29 * 86_400_000;
/** `git [options] <verb> args` → `{verb, args, known, dir}` with `-C` applied; null for any other command. */
function gitCall(c) {
  if (c.argv[0] !== 'git') return null;
  let i = 1, dir = c.dir;
  for (; i < c.argv.length && c.argv[i].startsWith('-'); i++) {
    if (c.argv[i] === '-C') { i++; dir = c.known[i] && (dir != null || c.argv[i]?.startsWith('/')) ? resolve(dir ?? '/', c.argv[i]) : null; }
    else if (['-c', '--git-dir', '--work-tree', '--namespace'].includes(c.argv[i])) { if (c.argv[i] !== '-c') dir = null; i++; }
    else if (/^--(?:git-dir|work-tree|namespace)=/.test(c.argv[i])) dir = null;
  }
  return { verb: c.argv[i], args: c.argv.slice(i + 1), known: c.known.slice(i + 1), dir, loop: c.loop, ran: c.ran, input: c.input };
}
const has = (args, ...flags) => args.some((a) => flags.includes(a));
/** The message a command gives in its text, null when it does not. A commit with another one is not this command's. */
function messageOf(g) {
  for (const [i, a] of g.args.entries()) {
    if ((/^-\w*m$/.test(a) || a === '--message') && g.known[i + 1]) return g.args[i + 1];
    if ((a.startsWith('--message=') || /^-m./.test(a)) && g.known[i]) return a.replace(/^(?:--message=|-m)/, '');
    if ((/^-\w*F$/.test(a) || a === '--file') && g.args[i + 1] === '-') return g.input() ?? '';
  }
  return null;
}
const showsMessage = (g) => messageOf(g) != null;
const escaped = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Whether one of the commands gives exactly this subject: as its message, or as a whole line of text it cannot be read from. */
const typed = (made, command, subject) => subject.length > 2 && made.some((g) => { const m = messageOf(g); return m == null ? new RegExp(`(?:^|["'\\n])[ \\t]*${escaped(subject)}[ \\t]*(?:$|["'\\n])`).test(command) : m.trim().split(/\n\s*\n/)[0].split('\n').map((l) => l.trim()).join(' ') === subject || m.trimStart().split('\n')[0].trim() === subject; });

/** The first line of the command's message, hashed: enough to find the commit later, and no text is kept. */
const hashOf = (g) => { const m = messageOf(g)?.trim(); return m ? [sha256(m.split('\n')[0]).slice(0, 16)] : []; };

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

const SCRIPT = /^(?:test|build|check|lint|typecheck|e2e)\b(?!.*(?:install|setup|clean|update))/, PHASE = /^(?:(?:test-)?compile|test|integration-test|package|verify|install)$|:(?:test|verify|check|integration-test)$/;
const TASK = /test|check|lint|detekt|verify|assemble|compile|^(?:build|jar|bundle\w*)$/i;
const TAKES_VALUE = new Set(['-p', '-x', '-I', '-b', '-c', '-g', '-f', '-pl', '-P', '-s', '-C', '--project-dir', '--exclude-task', '--tests', '--projects', '--file', '-scheme', '-project', '-workspace', '-destination', '-configuration']);
const plainArgs = (args) => args.filter((a, i) => !a.startsWith('-') && !TAKES_VALUE.has(args[i - 1]));
const ALWAYS = new Set(['jest', 'vitest', 'pytest', 'tox', 'mypy', 'phpunit', 'rspec', 'ctest', 'tsc', 'eslint']);
/** Here `-v` asks for the version; elsewhere it means verbose. */ const VERSION_V = new Set(['tsc', 'jest', 'vitest', 'eslint']);
/** Options that make a tool list, show or explain something instead of doing its work. */
const LOOKS = /^(?:-V|--co|--?(?:help|version|init|list(?!Files$)\w*|show[A-Z-]\S*|print-?\S*|collect-only|fixtures|markers|clear-?[cC]ache|dry-?run))$/;
/** Does the command build, check or test the code it runs on? A tool that also does other things counts only when asked for that. */
function verifies(argv) {
  if (argv.slice(1).some((a) => LOOKS.test(a))) return false;
  const [, tool] = /([^/]+)$/.exec(argv[0]) ?? [], args = argv.slice(1), plain = plainArgs(args), asks = (re) => plain.some((a) => re.test(a));
  if (VERSION_V.has(tool) && has(args, '-v') || tool === 'vitest' && args[0] === 'list') return false;
  if (tool === 'ruff' || tool === 'swiftlint') return (tool === 'swiftlint' && !plain.length) || ['check', 'format', 'lint', 'analyze'].includes(args[0]);
  if (ALWAYS.has(tool)) return true;
  switch (tool) {
    case 'npm': case 'pnpm': case 'yarn': case 'bun':
      if (args[0] === 'exec' && args.length > 1) return verifies(args.slice(1));
      return args[0] === 'run' ? args[1] === 'ci' || SCRIPT.test(args[1] ?? '') : SCRIPT.test(args[0] ?? '');
    case 'npx': case 'bunx': return args.length > 0 && verifies(args);
    case 'playwright': return args[0] === 'test';
    case 'node': return has(args, '--test');
    case 'python': case 'python3': return args[0] === '-m' && ['pytest', 'unittest'].includes(args[1]);
    case 'uv': case 'poetry': case 'pipenv': { const k = args.findIndex((a) => ['pytest', 'ruff', 'mypy', 'python', 'python3'].includes(a)); return args[0] === 'run' && k > 0 && verifies(args.slice(k)); }
    case 'gradle': case 'gradlew': return asks({ test: (a) => TASK.test(a.split(':').at(-1)) });
    case 'mvn': case 'mvnw': return asks(PHASE);
    case 'cargo': case 'go': case 'swift': case 'dotnet': case 'bazel': return ['test', 'build', 'check', 'vet'].includes(args[0]);
    case 'make': return !has(args, '-n') && asks(/^(?:test|check|build|lint|all)/);
    case 'xcodebuild': return asks(/^(?:test|build|analyze|archive|build-for-testing|test-without-building)$/);
    case 'bundle': return args[0] === 'exec' && (args[1] === 'rspec' || (args[1] === 'rake' && (args.length === 2 || asks(/^(?:\S*:)?(?:test|spec|check|build|lint)/))));
    default: return false;
  }
}

/** The options of `gh pr` that take a value. */
const VALUED = new Set(['-b', '--body', '-F', '--body-file', '-t', '--subject', '--color', '-e', '--exclude', '--match-head-commit', '-A', '--author-email', '--branch']);
/** `o/r`, with the host in front when the command names one. */
const repoName = (host, name) => (host ? `${host}/${name}` : name);
/** `gh pr <verb> …` or a writing `gh api` call on one pull request → `{verb, pr, repo}`; null for anything else, also without a number. */
function ghAct(c) {
  if (c.argv[0] !== 'gh' || has(c.argv, '--help', '-h')) return null;
  const args = [], known = []; let named = null;
  for (let i = 1; i < c.argv.length; i++) {
    const a = c.argv[i], m = /^(?:--repo=|-R)(.+)$/.exec(a);
    if (a === '-R' || a === '--repo') { i++; if (!c.known[i]) return null; named = c.argv[i]; } else if (m) { if (!c.known[i]) return null; named = m[1]; } else { args.push(a); known.push(c.known[i]); }
  }
  const flag = (...names) => { const i = args.findIndex((a) => names.includes(a)); return i < 0 ? null : args[i + 1] ?? null; };
  if (args[0] === 'pr' && ['diff', 'checkout', 'comment', 'review', 'merge'].includes(args[1])) {
    const i = args.findIndex((a, k) => k > 1 && !a.startsWith('-') && !(VALUED.has(args[k - 1]) || (args[1] === 'checkout' && args[k - 1] === '-b'))), target = i < 0 ? null : args[i], url = /^https?:\/\/([^/]+)\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(target ?? '');
    if (target && !known[i]) return null;
    const parts = named?.replace(/^https?:\/\//, '').split('/') ?? [], repo = url ? repoName(url[1], url[2]) : named && repoName(parts.at(-3), parts.slice(-2).join('/'));
    if (url || /^#?\d+$/.test(target ?? '')) return { verb: args[1], pr: Number(url?.[3] ?? target.replace('#', '')), repo };
    return null; // gh looks it up by the branch on GitHub, which the local one may not be
  }
  if (args[0] === 'api') {
    const path = args.find((a) => /(?:pulls|issues)\/\d+\//.test(a)), m = /^\/?repos\/([^/]+\/[^/]+)\/(pulls|issues)\/(\d+)\/(reviews|comments|merge|files)\b/.exec(path ?? ''); if (!m) return null;
    const writes = (flag('-X', '--method') ?? (args.some((a) => /^(?:-f|-F|--field|--raw-field|--input)$/.test(a)) ? 'POST' : 'GET')).toUpperCase() !== 'GET';
    const host = flag('--hostname') ?? args.find((a) => a.startsWith('--hostname='))?.slice(11), local = m[1] === '{owner}/{repo}'; if (/[{}]/.test(m[1]) && (!local || host)) return null;
    if (m[4] === 'files' ? writes || m[2] !== 'pulls' : !writes) return null;
    return { verb: { reviews: 'review', comments: 'comment', merge: 'merge', files: 'diff' }[m[4]], pr: Number(m[3]), repo: local ? null : repoName(host, m[1]) };
  }
  return null;
}

/** `runs`: the step's shell calls in order, `{command, cwd, branch, start, end, text, ok, background}` with times in ms; `branch` is
 * the one its record names. Returns evidence in the order found:
 * - `{t: 'commit', sha, kind, how, at, run, branch}`: `at` is the commit's time, `run` its command's; kind "wrote", "took part" or "unclear";
 * - `{t: 'replaced', from, to}`: a rebase, amend or cherry-pick made `to` out of `from`;
 * - `{t: 'act', verb, pr, repo, at}` or `{t: 'act', verb, sha, at}`: the step acted on that pull request, or on the branch that had this
 *   tip at that time.
 * `cache`: an object to pass again for other steps of the same project, while nothing changes there; it keeps what git said.
 * When git fails, or the time `within` gives runs out, `onPartial(read, all, why)` is told and what the other calls proved is returned. */
export function stepEvidence({ repo, runs, worktrees = [], cache = {}, now = Date.now(), onPartial = (n, all, why) => { throw new Error(why); } }) {
  const owner = (cache.owner ??= resolveOwnerRepo(repo)), kept = (name) => (cache[name] ??= new Map()), out = [], logs = kept('logs'), read = new Set(), mine = new Map(), named = [...worktrees, ...worktreesOf(runs)];
  const stepEnd = Math.max(0, ...runs.map((r) => r.end ?? r.start));
  const ours = kept('ours'), own = (dir) => { if (!ours.has(dir)) { let o = null; try { o = existsSync(dir) && git(dir, ['rev-parse', '--show-superproject-working-tree']) === '' && resolveOwnerRepo(dir, git) === owner; } catch (e) { if (e instanceof OutOfTime) throw e; o = false; } ours.set(dir, o); } return ours.get(dir); };
  const logOf = (dir) => { read.add(dir); if (!logs.has(dir)) logs.set(dir, folderLog(dir) ?? []); return logs.get(dir); };
  const branchLogs = kept('branchLogs'), logOfBranch = (b) => { if (!branchLogs.has(b)) branchLogs.set(b, folderLog(owner, b)); return branchLogs.get(b); };
  /** Every commit git still has, on a branch or only in a log. */ const everyCommit = () => (cache.all ??= (gitOrThrow(owner, ['log', '--all', '--reflog', '--no-merges', '--format=%H%x1f%ct%x1f%s']) ?? '').split('\n').filter(Boolean).map((l) => { const [sha, ct, subject] = l.split('\x1f'); return { sha, at: Number(ct) * 1000, subject }; }));
  const mainBranch = () => { if (!('main' in cache)) cache.main = defaultBranch(owner); return cache.main; };
  const add = (e) => { const key = JSON.stringify([e.t, e.verb, e.pr, e.repo, e.sha, e.from, e.to, e.sha == null ? e.branch : null]); const at = out.findIndex((x) => x.key === key); if (at < 0) out.push({ key, e }); };
  const refLogs = kept('refLogs'), refLog = (ref) => { if (!refLogs.has(ref)) refLogs.set(ref, (gitOrThrow(owner, ['reflog', 'show', '--date=unix', '--format=%H%x1f%gd', ref, '--']) ?? '').split('\n').filter(Boolean).map((l) => { const [sha, when] = l.split('\x1f'); return { sha, at: Number(/@\{(\d+)\}$/.exec(when)?.[1]) * 1000 }; })); return refLogs.get(ref); };
  /** The commit a branch pointed to at a time, by its own log, when the branch held work of its own. */
  const tip = (name, at) => {
    if (!name || name.startsWith('-') || name.replace(/^origin\//, '') === mainBranch()) return null;
    for (const ref of [`refs/heads/${name}`, `refs/remotes/${name}`, `refs/remotes/origin/${name}`]) { const e = refLog(ref).find((x) => x.at <= at); if (e) return ownWork(e.sha, at); }
    return null;
  };
  const works = kept('works');
  /** `sha` when it was not on the default branch at that time: then it is somebody's work, and not just where a branch started. */
  const ownWork = (sha, at) => {
    if (!sha || !mainBranch()) return null;
    const bases = (cache.bases ??= ['refs/remotes/origin/', 'refs/heads/'].map((p) => p + mainBranch()).filter((r) => git(owner, ['rev-parse', '-q', '--verify', r]) != null));
    const apart = (b) => { const log = refLog(b), then = (log.find((x) => x.at <= at) ?? log.at(-1))?.sha ?? b, key = `${sha} ${then}`; if (!works.has(key)) works.set(key, isAncestor(owner, sha, then) === false); return works.get(key); };
    return bases.length > 0 && bases.every(apart) ? sha : null;
  };
  /** The commit and branch a folder had checked out at a time, from its log. */
  const headAt = (dir, at) => { const log = logOf(dir), i = log.findLastIndex((e) => e.at <= at); return i < 0 ? null : log[i]; };

  let done = 0, why = null;
  for (const part of [...runs.map((run) => () => { evidenceOf(run); done++; }), replacements]) {
    try { timeLeft(); part(); } catch (e) { why ??= String(e?.message ?? e); if (e instanceof OutOfTime) break; }
  }
  if (why) onPartial(done, runs.length, why);
  return out.map((x) => x.e);

  function evidenceOf(run) {
    const from = Math.floor(run.start / 1000) * 1000, to = run.background || run.end == null ? stepEnd : run.end;
    const calls = simpleCommands(run.command, run.cwd), makers = new Map();
    for (const c of calls) {
      const g = gitCall(c);
      if (g && ['rebase', 'cherry-pick'].includes(g.verb) && g.dir && own(g.dir)) logOf(g.dir);
      if (g && ['commit', 'merge', 'pull', 'revert'].includes(g.verb) && g.dir && !has(g.args, '--dry-run', '--abort', '--no-commit')) makers.set(g.dir, [...(makers.get(g.dir) ?? []), g]);
    }
    for (const [dir, made] of makers) commitsOf(run, dir, made, from, to);
    // The commands after a folder that could not be entered did not run in it, if they ran at all.
    if (run.ok && !/\bcd: .*(?:no such|not a dir|denied)/i.test(run.text ?? '')) for (const c of calls) if (c.ran) actOf(run, c, calls, from, to);
  }

  function commitsOf(run, dir, made, from, to) {
    const gone = !existsSync(dir); if (!gone && !own(dir)) return;
    let log = null;
    if (!gone) log = logOf(dir);
    else {
      const inside = named.filter((w) => w.at <= run.start && (dir === w.path || dir.startsWith(`${w.path}/`))).at(-1), names = [...new Set([inside?.branch, run.branch].filter(Boolean))];
      // A folder nobody can look at is this project's only when its branch is.
      // The branch in the record may be the one of another folder: there the command has to show the commit's message.
      for (const [i, b] of names.entries()) { const l = logOfBranch(b); if (l?.some((e) => e.made && e.at >= from && e.at <= to && (i === 0 || typed(made, run.command, e.subject)))) { log = l; break; } }
      if (!log && (inside || dir.startsWith(`${owner}/`))) { const l = everyCommit().filter((e) => e.at >= from && e.at <= to && typed(made, run.command, e.subject)); if (l.length && l.length <= made.length) log = l.map((e) => ({ ...e, made: 'commit', branch: names[0] ?? null })); }
      if (!log) { if (run.ok && names.length && made.some((g) => g.verb === 'commit') && (inside || dir.startsWith(`${owner}/`))) add({ t: 'commit', sha: null, kind: 'unclear', how: 'log gone', at: run.start, from, to, said: made.flatMap(hashOf), branch: names[0] }); return; }
    }
    const entries = log.map((e, i) => ({ ...e, before: log[i - 1]?.sha ?? null })).filter((e) => e.made && e.at >= from && e.at <= to);
    if (!gone && !entries.length && run.ok && now - run.start > LOG_KEPT_MS) { const said = made.filter((g) => g.verb === 'commit').flatMap(hashOf); if (said.length) add({ t: 'commit', sha: null, kind: 'unclear', how: 'not in log', at: run.start, from, to, said, branch: null }); return; }
    for (const [kind, fits] of [['commit', (g) => (g.verb === 'commit' && !has(g.args, '--amend')) || g.verb === 'revert'], ['amend', (g) => g.verb === 'commit' && has(g.args, '--amend')], ['merge', (g) => g.verb !== 'revert']]) {
      const cmds = made.filter(fits), found = entries.filter((e) => e.made === kind); if (!cmds.length || !found.length) continue;
      const shown = (e) => (new RegExp(`\\[[^\\]\\n]*\\b${e.sha.slice(0, 7)}[0-9a-f]*\\]`).test(run.text ?? '') ? 'id' : typed(cmds, run.command, e.subject) ? 'message' : null);
      // One command makes one commit: of several with its message, only the one whose id it printed is certain.
      const twin = (e) => shown(e) === 'message' && !cmds.some((g) => g.loop) && found.filter((x) => x.subject === e.subject).length > cmds.filter((g) => typed([g], run.command, e.subject)).length;
      const sure = found.filter(shown), rest = found.filter((e) => !shown(e));
      // Commands whose message the text does not give; a commit with some other message can only be theirs.
      const silent = cmds.filter((g) => g.verb !== 'commit' || !showsMessage(g));
      // A commit with an id but none of the messages given was made by one of them.
      const left = silent.some((g) => g.loop) ? silent.length : silent.length - sure.filter((e) => shown(e) === 'id' && !typed(cmds.filter((g) => !silent.includes(g)), run.command, e.subject)).length;
      const unique = left > 0 && !silent.some((g) => g.loop || !g.ran) && rest.length <= left && run.ok && !run.background;
      for (const e of sure) credit(run.start, e, shown(e), twin(e) ? 'unclear' : null);
      for (const e of rest) if (unique) credit(run.start, e, 'time'); else if (left > 0 || (run.ok && !sure.length && rest.length <= cmds.length)) credit(run.start, e, 'time', 'unclear');
    }
  }
  function credit(run, e, how, kind = null) {
    kind ??= e.made === 'merge' || (e.made === 'amend' && mine.get(e.before) !== 'wrote') ? 'took part' : 'wrote';
    mine.set(e.sha, kind); add({ t: 'commit', sha: e.sha, kind, how, at: e.at, run, branch: e.branch });
  }
  function actOf(run, c, calls, from, to) {
    if (has(c.argv, '--help', '-h')) return;
    if (out.length > MAX_ACTS + mine.size) { why ??= `more than ${MAX_ACTS} acts`; return; }
    const act = (verb, sha) => { if (sha) add({ t: 'act', verb, sha, at: run.start }); };
    const gh = ghAct(c); if (gh && ((!gh.repo && /\bGH_REPO\b/.test(run.command)) || (gh.repo?.split('/').length !== 3 && /\bGH_HOST\b/.test(run.command)))) return;
    const g = gitCall(c), dir = g ? g.dir : c.dir;
    // Without a repository in the command, the number is one of the folder's repository.
    if (gh?.pr) { if (gh.repo || (dir && (own(dir) || (!existsSync(dir) && (dir.startsWith(`${owner}/`) || named.some((w) => dir === w.path)))))) add({ t: 'act', verb: gh.verb, pr: gh.pr, repo: gh.repo, at: run.start }); return; }
    if (!dir || !own(dir)) return;
    /** The branch the folder had when this command ran, not known when the text switches before and after it. */
    const checkedOut = () => {
      const before = headAt(dir, from - 1), after = headAt(dir, to); if (!before) return after;
      const at = calls.indexOf(c), moves = calls.flatMap((x, i) => { const m = gitCall(x); return (m && m.dir === dir && ['switch', 'checkout', 'reset', 'rebase'].includes(m.verb) && !has(m.args, '--')) || (x.argv[0] === 'gh' && x.argv[2] === 'checkout' && x.dir === dir) ? [i] : []; });
      return !moves.length ? (before.branch === after?.branch ? after : null) : moves.every((i) => i < at) ? after : moves.every((i) => i > at) ? before : null;
    };
    const here = () => { const h = checkedOut(); return h?.branch && h.branch !== mainBranch() ? ownWork(h.sha, to) : null; };
    if (g) {
      const plain = g.args.filter((a, i) => !a.startsWith('-') && g.known[i]);
      if (g.verb === 'switch' || g.verb === 'checkout') { if (plain.length === 1 && !has(g.args, '-b', '-B', '-c', '-C', '--', '--orphan', '--detach')) act('checkout', tip(plain[0], to)); }
      else if (g.verb === 'merge') { for (const b of plain) act('merge', tip(b, to)); }
      else if (g.verb === 'diff' && !has(g.args, '--cached', '--staged')) {
        const end = g.args.indexOf('--'), range = (end < 0 ? plain : plain.filter((a) => g.args.indexOf(a) < end)).find((a) => /\.\./.test(a)) ?? null;
        if (range) for (const side of range.split(/\.{2,3}/)) act('diff', side === '' || side === 'HEAD' ? here() : tip(side, to));
      }
      return;
    }
    if (verifies(c.argv)) act('test', here());
  }

  function replacements() {
    const started = Math.min(...runs.map((r) => r.start));
    for (const dir of read) {
      const log = logs.get(dir);
      const i = log.findIndex((e) => e.at >= started - 1000); if (i < 0) continue;
      for (const [a, b] of replacedCommits(dir, log.slice(Math.max(0, i - 1)), [...mine.keys()])) add({ t: 'replaced', from: a, to: b });
    }
  }
}
