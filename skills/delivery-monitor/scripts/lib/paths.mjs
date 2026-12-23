// STDLIB ONLY. Paths, identity, errors and the advisory lock for the delivery ledger (spec §6.1, D3, D21).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, rmSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve, isAbsolute } from 'node:path';

// Memoized per process (keyed by the resolved candidate path and the runner kind) so repeated
// calls in the same run don't each spawn `git`. Non-git temp dirs pass through unchanged, and that
// result is memoized too — it's still just `resolve(repo)`, so it stays correct even if
// the directory later becomes a git repo within the same process.
// `run(cwd, args) → string|null` (same contract as lib/git.mjs `git`) replaces the direct spawn —
// doctor injects its hardened runner here.
const ownerCache = new Map();
export function resolveOwnerRepo(repo, run = null) {
  const candidate = resolve(repo);
  const key = `${candidate}|${run ? 'h' : 'd'}`;
  if (ownerCache.has(key)) return ownerCache.get(key);
  const g = (dir, ...args) => run ? run(dir, args) : (() => { try { return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } })();
  // A folder inside a submodule (`.agents/telemetry` is one) belongs to the project that contains it: worktree list from there
  // names the submodule's own git dir. Climb out first; the bound stops a cycle a broken repo could make.
  let at = candidate;
  for (let i = 0; i < 16; i++) {
    const up = g(at, 'rev-parse', '--show-superproject-working-tree')?.trim();
    if (!up || !isAbsolute(up)) break;
    at = resolve(up);
  }
  const top = g(at, 'rev-parse', '--show-toplevel')?.trim();
  let owner = at;
  if (top) {
    // Git lists the main checkout first; never guess from path spelling. (With --separate-git-dir it lists the git dir instead.)
    const listing = g(at, 'worktree', 'list', '--porcelain', '-z');
    const first = listing?.split('\0').find((v) => v.startsWith('worktree '))?.slice(9);
    if (!first || !isAbsolute(first)) throw cliError('USAGE', 'cannot resolve telemetry owner from git worktree list');
    owner = resolve(first);
  }
  ownerCache.set(key, owner);
  // The owner is a fixed point (it resolves to itself), so an injected runner's answer also covers
  // the path helpers below, which re-resolve the owner without a runner — otherwise they would
  // spawn git directly and bypass the injected one.
  if (run && !ownerCache.has(`${owner}|d`)) ownerCache.set(`${owner}|d`, owner);
  return owner;
}
export const ownerRepo = (payload = {}, env = {}) => resolveOwnerRepo(payload.cwd ?? env.CLAUDE_PROJECT_DIR ?? process.cwd());

export const deliveryDir = (repo) => join(resolveOwnerRepo(repo), '.agents', 'telemetry', 'delivery');
export const plansDir = (repo) => join(deliveryDir(repo), 'plans');
export const sessionsDir = (repo) => join(deliveryDir(repo), 'sessions');
export const profilePath = (repo) => join(deliveryDir(repo), 'profile.json');

/** Reversible; only `%`, `/` and `:` are encoded so ids stay readable in `ls`. */
export const encodeSegment = (s) => String(s).replace(/%/g, '%25').replace(/\//g, '%2F').replace(/:/g, '%3A');
export const decodeSegment = (s) => String(s).replace(/%3A/g, ':').replace(/%2F/g, '/').replace(/%25/g, '%');
export const runPath = (repo, runId) => join(plansDir(repo), `${encodeSegment(runId)}.json`);
export const eventsPath = (repo, slug) => join(deliveryDir(repo), `events-${slug}.jsonl`);
export const sessionPath = (repo, host, session) => join(sessionsDir(repo), `${encodeSegment(`${host}:${session}`)}.json`);
/** The Claude Code session this process runs in (Claude Code exports CLAUDE_CODE_SESSION_ID to Bash, subagents included — it is
 * the parent session, the same id the SubagentStop hook receives). null outside Claude Code or when blank. */
export const currentSession = (env = process.env) => (env.CLAUDE_CODE_SESSION_ID?.trim() ? { host: 'claude', session: env.CLAUDE_CODE_SESSION_ID.trim() } : null);

export const nowIso = (now = Date.now()) => new Date(now).toISOString();
export const sha256 = (data) => createHash('sha256').update(data).digest('hex');

const EXIT = { USAGE: 2, 'SCHEMA-INVALID': 2, 'ID-CONFLICT': 2, 'INVALID-TRANSITION': 2, 'AMBIGUOUS-PLAN': 2, 'MIGRATION-REQUIRED': 2, 'LOCK-BUSY': 2, CONFLICT: 2, 'CALIBRATION-INVALID': 2, 'PRICES-INVALID': 2, 'ATTRIBUTION-UNAVAILABLE': 2, 'RUN-UNREADABLE': 2, 'NO-PLAN': 3, 'NO-EVENTS': 3 };
export function cliError(code, detail) {
  const e = new Error(`${code}(${String(detail).replace(/\s*\n\s*/g, ' ')})`);
  e.code = code; e.exit = EXIT[code] ?? 1; return e;
}

/** An error that says an input could not be read, not that the code is wrong: a cliError with a known code (a reader that finds
 * a file it cannot parse tags it at the origin, e.g. RUN-UNREADABLE), or a Node file-system error (a string `syscall` and
 * `code`: ENOENT, EACCES, EISDIR, ...). Attribution and task costs turn only these into "unavailable"; any other exception
 * (a TypeError, an untagged SyntaxError, ...) is a programming error and reaches main as INTERNAL. */
export const isInputError = (e) => typeof e?.code === 'string' && (Object.hasOwn(EXIT, e.code) || typeof e.syscall === 'string');

/** Same identity rule as tokenomics: git user.name, else OS user, else email local-part; slugged. */
export function whoAmI(repo) {
  const git = (key) => { try { return execFileSync('git', ['-C', repo, 'config', key], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { return null; } };
  const email = git('user.email');
  const name = git('user.name') || userInfo().username;
  const base = name || (email ? email.split('@')[0] : null);
  const slug = String(base ?? 'unknown').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown';
  return { name, email, slug };
}

/** Advisory mkdir lock, 60 s stale rule. Serialises only this skill's own writes; no cross-process promise (spec §6.1). */
export function withLock(repo, fn, { staleMs = 60000, now = Date.now(), name = '.lock' } = {}) {
  const dir = join(deliveryDir(repo), name);
  mkdirSync(deliveryDir(repo), { recursive: true });
  try { mkdirSync(dir); } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    let age = 0; try { age = now - statSync(dir).mtimeMs; } catch { age = staleMs + 1; }
    if (age <= staleMs) throw cliError('LOCK-BUSY', `another delivery-monitor write holds ${dir} (advisory; stale after ${staleMs / 1000}s)`);
    rmSync(dir, { recursive: true, force: true }); mkdirSync(dir);
  }
  try { return fn(); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const WAIT = new Int32Array(new SharedArrayBuffer(4));
/** A synchronous wait that does not spin: the thread sleeps on a value nobody changes. */
export const sleepMs = (ms) => { Atomics.wait(WAIT, 0, 0, ms); };
/** Runs `fn`, retrying it while the lock is busy: up to `tries` retries, `waitMs` apart. For hook paths that write once per event
 * (the main-session Stop, a Codex launch), where a write lost to a parallel hook is never written again. Any other error, and
 * LOCK-BUSY after the last retry, is thrown to the caller, which writes its diagnostic then. `fn` must write nothing before it
 * takes the lock, so a retry never writes twice. */
export function retryBusy(fn, { tries = 5, waitMs = 40, sleep = sleepMs } = {}) {
  for (let left = tries; ; left--) {
    try { return fn(); } catch (e) { if (e?.code !== 'LOCK-BUSY' || left <= 0) throw e; }
    sleep(waitMs);
  }
}

/** Appends one line. A line an earlier writer left unfinished stays a bad line of its own; the new one is not joined onto it. */
export function appendLine(path, line) {
  let separator = '';
  if (existsSync(path)) {
    const fd = openSync(path, 'r');
    try { const { size } = fstatSync(fd); if (size) { const byte = Buffer.alloc(1); readSync(fd, byte, 0, 1, size - 1); if (byte[0] !== 10) separator = '\n'; } } finally { closeSync(fd); }
  }
  appendFileSync(path, `${separator}${line}\n`);
}
