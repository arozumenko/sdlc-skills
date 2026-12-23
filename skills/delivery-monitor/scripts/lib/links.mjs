// STDLIB ONLY. The links file, `links-<user>.jsonl`: what each step proved about commits and pull requests, and which factory its
// role belonged to when it ran. Append-only and apart from the step file, whose older readers drop records with fields they do not know.
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { appendLine, cliError, deliveryDir, nowIso, profilePath, resolveOwnerRepo, retryBusy, whoAmI, withLock } from './paths.mjs';

const VERSION = 'link.v1';
const isName = (x) => typeof x === 'string' && x.trim() !== '';
const isObject = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const readJson = (file) => { try { const j = JSON.parse(readFileSync(file, 'utf8')); return isObject(j) ? j : {}; } catch { return {}; } };

/** Links are part of what `captureBranch` allows. A profile that cannot be read may say no, so it is an error. */
export function linksOn(repo) {
  const file = profilePath(repo); if (!existsSync(file)) return true;
  try { return JSON.parse(readFileSync(file, 'utf8'))?.captureBranch !== false; } catch (e) { throw cliError('USAGE', `cannot read profile.json (${e.message})`); }
}

/** What the project says about its factories: the install records of the checkout the agent ran in (`ranIn`, which may have an install of
 * its own) and of the owner, then the profile. `names`: every factory named. `roles`: {host (null: any), role, factory, factory_version}.
 * `unread`: an install record cannot be read. */
export function factoryRecords(repo, ranIn = null) {
  const owner = resolveOwnerRepo(repo), names = new Set(), roles = []; let unread = false;
  for (const root of new Set([ranIn, owner].filter(Boolean))) {
    const file = join(root, '.agents', 'sdlc-skills.lock.json'), lock = readJson(file);
    if (existsSync(file) && !Object.keys(lock).length) unread = true;
    if (lock.v !== 1) continue;
    for (const f of Array.isArray(lock.factories) ? lock.factories : []) if (isName(f)) names.add(f);
    for (const [host, installed] of Object.entries(isObject(lock.roles) ? lock.roles : {})) {
      for (const [role, r] of Object.entries(isObject(installed) ? installed : {})) {
        if (isName(r?.factory)) roles.push({ host, role, factory: r.factory, factory_version: r.version ?? null });
      }
    }
  }
  const own = readJson(profilePath(owner)).factories;
  for (const f of Array.isArray(own) ? own : []) {
    if (!isName(f?.name)) continue;
    names.add(f.name);
    for (const role of Array.isArray(f.roles) ? f.roles : []) roles.push({ host: null, role, factory: f.name, factory_version: f.version ?? null });
  }
  for (const r of roles) names.add(r.factory);
  return { names: [...names], roles, unread };
}
/** The factories that claim `role` on `host` (null: on any host), each once. */
export function claimsOf(records, host, role) {
  const claims = new Map();
  for (const r of records.roles) {
    if (r.role !== role || (host != null && r.host != null && r.host !== host) || claims.has(r.factory)) continue;
    claims.set(r.factory, { factory: r.factory, factory_version: r.factory_version });
  }
  return [...claims.values()];
}
/** The one factory that claims `role`. Null when none does, and also `disputed` when more than one does or an install record cannot be read. */
export function factoryOf(repo, host, role, ranIn = null) {
  if (!role) return { factory: null, factory_version: null };
  const records = factoryRecords(repo, ranIn), claims = claimsOf(records, host, role), { unread } = records;
  return claims.length === 1 && !unread ? claims[0] : { factory: null, factory_version: null, ...(claims.length || unread ? { disputed: true } : {}) };
}

const keyOf = (e) => JSON.stringify([e.t, e.sha ?? null, e.sha == null ? e.branch ?? null : null, e.from ?? null, e.to ?? null, e.verb ?? null, e.pr ?? null, e.repo ?? null]);
export const sameEvidence = (a, b) => keyOf(a) === keyOf(b);
const RANK = { wrote: 3, 'took part': 2, unclear: 1 };
const problem = (r) => !isObject(r) || r.v !== VERSION || typeof r.step !== 'string' || !Array.isArray(r.evidence) || !r.evidence.every((e) => isObject(e) && typeof e.t === 'string');

function readLines(repo) {
  const dir = deliveryDir(repo), lines = []; let malformed = 0;
  for (const name of existsSync(dir) ? readdirSync(dir).filter((f) => /^links-.*\.jsonl$/.test(f)).sort() : []) {
    for (const line of readFileSync(join(dir, name), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let r = null; try { r = JSON.parse(line); } catch { /* counted below */ }
      if (problem(r)) malformed++; else lines.push(r);
    }
  }
  return { lines, malformed };
}
/** A step's lines as one: all evidence, the strongest kind of each commit, and the role and factory of the first capture that knew them. */
function together(lines) {
  const steps = new Map();
  for (const r of [...lines].sort((a, b) => String(a.at).localeCompare(String(b.at)))) {
    const s = steps.get(r.step) ?? { step: r.step, role: null, factory: null, factory_version: null, capture: r.capture, at: r.at, found: new Map() };
    if (r.disputed) s.disputed = true; else if (r.capture === 'declared' && r.factory != null) s.disputed = false; // whoever declares it names the owner
    s.role ??= r.role ?? null; if (s.factory == null && !s.disputed && r.factory != null) { s.factory = r.factory; s.factory_version = r.factory_version ?? null; }
    for (const x of r.evidence) { const e = r.capture === 'recovered' ? { ...x, recovered: true } : x, k = keyOf(e), had = s.found.get(k); if (!had || (RANK[e.kind] ?? 0) > (RANK[had.kind] ?? 0)) s.found.set(k, e); }
    steps.set(r.step, s);
  }
  return steps;
}
const recordOf = ({ step, role = null, factory = null, factory_version = null, disputed = false, capture = 'hook', evidence }, now) => ({ v: VERSION, step, role, factory, factory_version, ...(disputed ? { disputed } : {}), capture, at: nowIso(now), evidence });

/** What the file says about each step now, for a caller that appends many. */
export const storedLinks = (repo) => together(readLines(repo).lines);

/** Appends what a stop of `rec.step` proved. Returns false, and writes nothing, when the file already says all of it. */
export function appendLinks(repo, rec, { now = Date.now(), dryRun = false, stored = null } = {}) {
  const says = (had) => had && !(had.factory == null && (!had.disputed || rec.capture === 'declared') && rec.factory != null) && rec.evidence.every((e) => { const h = had.found.get(keyOf(e)); return h && (RANK[h.kind] ?? 0) >= (RANK[e.kind] ?? 0); });
  if (dryRun || stored) { if (says((stored ?? storedLinks(repo)).get(rec.step))) return false; if (dryRun) return true; }
  const file = join(deliveryDir(repo), `links-${whoAmI(repo).slug}.jsonl`), line = JSON.stringify(recordOf(rec, now));
  // A lock of its own: reading the links must not keep a parallel agent from recording its step.
  return retryBusy(() => withLock(repo, () => { if (!stored && says(storedLinks(repo).get(rec.step))) return false; mkdirSync(deliveryDir(repo), { recursive: true }); appendLine(file, line); return true; }, { name: '.links.lock' }));
}

/** A session resumed as a new one takes its agents along: the same agent id and the same evidence under a second step. The first
 * step keeps everything, and the copy says whose it is (`copy_of`). */
function withoutCopies(steps) {
  const byAgent = new Map(), hook = (s) => (s.capture === 'recovered' ? 1 : 0);
  for (const s of steps.values()) { const agent = s.step.split(':').pop(); if (!agent.startsWith('main.')) byAgent.set(agent, [...(byAgent.get(agent) ?? []), s]); }
  for (const same of byAgent.values()) if (same.length > 1) {
    same.sort((a, b) => hook(a) - hook(b) || String(a.at).localeCompare(String(b.at)) || a.step.localeCompare(b.step));
    for (const [i, s] of same.entries()) {
      const first = same.slice(0, i).find((x) => !x.copy_of && [...s.found.keys()].some((k) => x.found.has(k))); if (!first) continue;
      for (const [k, e] of s.found) if (!first.found.has(k)) first.found.set(k, e);
      s.found = new Map(); s.copy_of = first.step;
    }
  }
  // The main session has no such id: there evidence of a command given at the same millisecond is the copy.
  const acts = new Map(), session = (s) => s.step.split(':').slice(0, 2).join(':');
  for (const s of [...steps.values()].filter((x) => x.step.split(':').pop().startsWith('main.')).sort((a, b) => hook(a) - hook(b) || String(a.at).localeCompare(String(b.at)))) {
    for (const [k, e] of s.found) if (e.at != null) { const id = `${k} ${e.run ?? e.at}`, first = acts.get(id); if (!first) acts.set(id, s); else if (session(first) !== session(s)) s.found.delete(k); }
  }
}

/** `{steps: Map(step key → {step, role, factory, factory_version, capture, at, evidence}), malformed}`. A commit that several steps
 * claim belongs to the one whose command shows its message or id; when that is not exactly one, it is unclear for those who
 * claim it equally well, and nobody else's. */
export function readLinks(repo) {
  const { lines, malformed } = readLines(repo), steps = together(lines), claims = new Map(); withoutCopies(steps);
  const shows = (e) => e.how === 'id' || e.how === 'message';
  for (const s of steps.values()) for (const e of s.found.values()) if (e.t === 'commit' && e.sha && e.kind !== 'unclear') claims.set(e.sha, [...(claims.get(e.sha) ?? []), { s, e }]);
  const settled = new Map();
  for (const [sha, all] of claims) if (all.length > 1) { const best = all.filter((x) => shows(x.e)), pool = best.length ? best : all; settled.set(sha, { holders: new Set(pool.map((x) => x.s)), alone: pool.length === 1 }); }
  for (const s of steps.values()) {
    let ev = [...s.found.values()]; delete s.found;
    ev = ev.flatMap((e) => { const c = e.t === 'commit' && e.sha && e.kind !== 'unclear' ? settled.get(e.sha) : null; return !c ? [e] : !c.holders.has(s) ? [] : c.alone ? [e] : [{ ...e, kind: 'unclear' }]; });
    // A later stop may find the log gone of a command whose commit an earlier one proved.
    const proven = ev.filter((e) => e.t === 'commit' && e.sha);
    s.evidence = ev.filter((e) => e.t !== 'commit' || e.sha || !proven.some((p) => p.at >= e.from && p.at <= e.to));
  }
  return { steps, malformed };
}
