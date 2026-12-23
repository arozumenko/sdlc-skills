// STDLIB ONLY. `links --list`: every change with the steps that worked on it and what proves each link.
import { RANK, branchRef, directCommits, historyGap, linkSteps, localDefaultBranch, readPullRequests } from './changes.mjs';
import { readLinks } from './links.mjs';
import { shippedFactory } from './roster.mjs';

const isMain = (s) => s.role == null && /:main\.[^:]*$/.test(s.step);
/** The role and factory of a step; `inferred` when only the shipped role list says which factory. */
export function whoDid(s) {
  const known = s.factory != null, factory = known ? s.factory : s.disputed || s.capture === 'declared' ? null : shippedFactory(s.role);
  return { role: s.role, main_session: isMain(s), factory, factory_version: s.factory_version ?? null, inferred: !known && factory != null, ...(s.disputed && !known ? { disputed: true } : {}) };
}
/** One id may name the same change twice, as a branch and later as its pull request: one link, of the stronger kind. Another role or factory stays a link of its own. */
function joinDeclared(links) {
  const seen = new Map();
  return links.filter((l) => {
    if (!l.step.startsWith('declared:')) return true;
    const key = JSON.stringify([l.step.slice(0, l.step.lastIndexOf('#')), l.role, l.factory]), same = seen.get(l.change) ?? new Map(), had = same.get(key); seen.set(l.change, same);
    if (!had) { same.set(key, l); return true; }
    had.evidence = [...had.evidence, ...l.evidence]; had.shared ||= l.shared; if (RANK[l.kind] > RANK[had.kind]) had.kind = l.kind; return false;
  });
}
/** Every change since the first recorded work (or `since`, when earlier) and every link. `source`: `pull requests`, or, when `partly` allows it
 * and they cannot be read, `commits`, or `no data` (with `reason`) when a list may be cut short or the default branch is not known. Its
 * `direct_reason` says why the direct commits up to `until` are not all known.
 * `first`: when the first recorded work was. */
export function linkedWork(repo, { since = null, until = null, exec, partly = false } = {}) {
  const { steps, malformed } = readLinks(repo), ev = [...steps.values()].flatMap((s) => s.evidence), first = Math.min(...[...[...steps.values()].map((s) => Date.parse(s.at)), ...ev.map((e) => e.at)].filter(Number.isFinite));
  // Work may be declared long after its change was merged: then the commit's own time or the pull request's number leads to it.
  const told = ev.filter((e) => e.t === 'declared'), also = told.map((e) => e.pr).filter(Number.isInteger), oldest = Math.min(first, ...told.map((e) => e.made).filter(Number.isFinite)), from = Number.isFinite(first) ? new Date(Math.min(oldest, Date.parse(since ?? '') || oldest)).toISOString() : since;
  const out = { source: { kind: 'pull requests' }, steps, malformed, first: Number.isFinite(first) ? first : null, from, prs: [], direct: [], links: [], repository: null, defaultBranch: null, tip: null };
  const read = (start) => Object.assign(out, readPullRequests(repo, { ...(exec ? { exec } : {}), since: start, also }));
  try {
    read(from); const oldest = Math.min(...out.prs.filter((p) => also.includes(p.number)).map((p) => Date.parse(p.ended)).filter(Number.isFinite));
    if (oldest < Date.parse(from)) read(out.from = new Date(oldest).toISOString());
  } catch (e) {
    if (!partly || !e.exit) throw e;
    Object.assign(out, e.known, { prs: [] });
    const branch = out.defaultBranch ?? localDefaultBranch(repo); if (e.incomplete || !branch) return { ...out, source: { kind: 'no data', reason: `${e.message}${branch ? '' : '; and git does not say which branch is the default one'}` } };
    out.source = { kind: 'commits', reason: e.message }; out.defaultBranch = branch;
  }
  const gap = historyGap(repo, out.defaultBranch, { since: out.from, tip: out.tip });
  const lacks = gap.reason ?? (gap.until && !(until && Date.parse(until) <= Date.parse(gap.until)) ? `this checkout is behind GitHub, known only up to ${gap.until}; git fetch reads the rest` : null);
  if (lacks && out.source.kind === 'commits') return { ...out, source: { kind: 'no data', reason: `${out.source.reason}; and ${lacks}` } };
  if (lacks) out.source.direct_reason = lacks;
  out.direct = directCommits(repo, out.defaultBranch, out.prs, { since: out.from });
  out.links = joinDeclared(linkSteps(steps, out).map((l) => ({ ...l, ...whoDid(steps.get(l.step)) })));
  return out;
}
export const whenOf = (c) => Date.parse(c.ended ?? c.created) || c.at || 0;
/** What `links --list` shows: `{changes, links, unlinked, no_evidence, steps, malformed}`, changes newest first, from `since` on. `unlinked`: the evidence that belongs to none
 * of these changes, by step; `no_evidence`: the steps that have none. `branch_ref`: where direct commits are read, so one that is not pushed yet may be missing. */
export function linksList(repo, { since = null, exec } = {}) {
  // Who a commit belongs to depends on every change since the first recorded work; `since` only limits what is shown.
  const w = linkedWork(repo, { since, exec }), used = new Set(w.links.flatMap((l) => l.evidence)), shown = (c) => c.state === 'OPEN' || since == null || whenOf(c) >= Date.parse(since);
  const own = [...w.steps.values()].filter((s) => !s.copy_of), proofs = (s) => s.evidence.filter((e) => e.t !== 'replaced');
  const unlinked = own.map((s) => ({ step: s.step, ...whoDid(s), evidence: proofs(s).filter((e) => !used.has(e)) })).filter((u) => u.evidence.length);
  return { repository: w.repository, since: since ?? w.from, changes: [...w.prs, ...w.direct].filter(shown).sort((a, b) => whenOf(b) - whenOf(a)), links: w.links.filter((l) => shown(l.change)), unlinked, steps: own.length, no_evidence: own.filter((s) => !proofs(s).length).map((s) => ({ step: s.step, ...whoDid(s) })), branch_ref: branchRef(repo, w.defaultBranch), ...(w.source.direct_reason ? { direct_reason: w.source.direct_reason } : {}), malformed: w.malformed };
}

const short = (sha) => (sha ?? '').slice(0, 7);
const proof = (e) => `${e.t === 'declared' ? `declared ${e.pr != null ? `#${e.pr}` : short(e.sha)}` : e.t === 'commit' ? (e.sha ? `commit ${short(e.sha)} by ${e.how}` : `commit${e.branch ? ` on ${e.branch}` : ''} at ${new Date(e.at).toISOString()}, ${e.how}`) : `${e.verb} ${e.pr != null ? `#${e.pr}` : short(e.sha)}`}${e.recovered ? ', recovered' : ''}`;
export const nameOf = (l) => (l.main_session ? 'main session' : `${l.role ?? 'unknown role'} (${l.factory == null ? (l.disputed ? 'factory disputed' : 'factory unknown') : `${l.factory}${l.inferred ? ', inferred' : l.factory_version ? ` ${l.factory_version}` : ''}`})`);
export function renderLinksList(d) {
  const by = new Map(); for (const l of d.links) by.set(l.change, [...(by.get(l.change) ?? []), l]);
  const out = [`LINKS changes=${d.changes.length} linked=${by.size} steps=${d.steps} with-links=${new Set(d.links.map((l) => l.step)).size} unlinked=${d.unlinked.length} without-evidence=${d.no_evidence.length} malformed=${d.malformed}${d.since ? ` since=${d.since}` : ''}`];
  if (d.direct_reason) out.push(`Commits made straight to the default branch may be missing: ${d.direct_reason}`);
  for (const c of d.changes) {
    out.push('', c.number != null ? `#${c.number} ${c.state.toLowerCase()}  ${c.title}` : `${short(c.sha)} direct  ${c.subject}`);
    for (const l of by.get(c) ?? []) out.push(`  ${l.kind.padEnd(9)}  ${nameOf(l)}  ${l.step}  ${l.evidence.map(proof).join('; ')}${l.shared ? '  (step shared with other changes)' : ''}`);
    if (!by.has(c)) out.push('  no recorded step');
  }
  if (d.unlinked.length) out.push('', 'Evidence without a change:', ...d.unlinked.map((u) => `  ${nameOf(u)}  ${u.step}  ${u.evidence.map(proof).join('; ')}`));
  const none = new Map(); for (const s of d.no_evidence) none.set(nameOf(s), (none.get(nameOf(s)) ?? 0) + 1);
  if (none.size) out.push('', 'Steps without evidence:', ...[...none].sort((a, b) => b[1] - a[1]).map(([who, n]) => `  ${String(n).padStart(4)}  ${who}`));
  return out.join('\n');
}
