// STDLIB ONLY. `links --list`: every change with the steps that worked on it and what proves each link.
import { branchRef, directCommits, linkSteps, readPullRequests } from './changes.mjs';
import { readLinks } from './links.mjs';
import { shippedFactory } from './roster.mjs';

const isMain = (s) => s.role == null && /:main\.[^:]*$/.test(s.step);
/** `{changes, links, steps, malformed}`: `changes` from the first recorded work on (or `since`), newest first; each link has its
 * step's role and factory, `inferred` when only the shipped role list says which. `unlinked`: the evidence that belongs to none
 * of these changes, by step; `no_evidence`: the steps that have none. `branch_ref`: where direct commits are read, so one that is not pushed yet may be missing. */
export function linksList(repo, { since = null, exec } = {}) {
  const { steps, malformed } = readLinks(repo), first = Math.min(...[...steps.values()].flatMap((s) => [Date.parse(s.at), ...s.evidence.map((e) => e.at)]).filter(Number.isFinite));
  // Who a commit belongs to depends on every change since the first recorded work; `since` only limits what is shown.
  const from = Number.isFinite(first) ? new Date(Math.min(first, Date.parse(since ?? '') || first)).toISOString() : since, gh = readPullRequests(repo, { ...(exec ? { exec } : {}), since: from });
  const direct = directCommits(repo, gh.defaultBranch, gh.prs, { since: from });
  const who = (s) => { const known = s.factory != null, factory = known ? s.factory : s.disputed ? null : shippedFactory(s.role); return { role: s.role, main_session: isMain(s), factory, factory_version: s.factory_version, inferred: !known && factory != null, ...(s.disputed && !known ? { disputed: true } : {}) }; };
  const all = linkSteps(steps, { ...gh, direct }), used = new Set(all.flatMap((l) => l.evidence)), when = (c) => Date.parse(c.ended ?? c.created) || c.at || 0, shown = (c) => c.state === 'OPEN' || since == null || when(c) >= Date.parse(since);
  const links = all.filter((l) => shown(l.change)).map((l) => ({ ...l, ...who(steps.get(l.step)) }));
  const own = [...steps.values()].filter((s) => !s.copy_of), proofs = (s) => s.evidence.filter((e) => e.t !== 'replaced');
  const unlinked = own.map((s) => ({ step: s.step, ...who(s), evidence: proofs(s).filter((e) => !used.has(e)) })).filter((u) => u.evidence.length);
  return { repository: gh.repository, since: since ?? from, changes: [...gh.prs, ...direct].filter(shown).sort((a, b) => when(b) - when(a)), links, unlinked, steps: own.length, no_evidence: own.filter((s) => !proofs(s).length).map((s) => ({ step: s.step, ...who(s) })), branch_ref: branchRef(repo, gh.defaultBranch), malformed };
}

const short = (sha) => (sha ?? '').slice(0, 7);
const proof = (e) => `${e.t === 'commit' ? (e.sha ? `commit ${short(e.sha)} by ${e.how}` : `commit${e.branch ? ` on ${e.branch}` : ''} at ${new Date(e.at).toISOString()}, ${e.how}`) : `${e.verb} ${e.pr != null ? `#${e.pr}` : short(e.sha)}`}${e.recovered ? ', recovered' : ''}`;
const name = (l) => (l.main_session ? 'main session' : `${l.role ?? 'unknown role'} (${l.factory == null ? (l.disputed ? 'factory disputed' : 'factory unknown') : `${l.factory}${l.inferred ? ', inferred' : l.factory_version ? ` ${l.factory_version}` : ''}`})`);
export function renderLinksList(d) {
  const by = new Map(); for (const l of d.links) by.set(l.change, [...(by.get(l.change) ?? []), l]);
  const out = [`LINKS changes=${d.changes.length} linked=${by.size} steps=${d.steps} with-links=${new Set(d.links.map((l) => l.step)).size} unlinked=${d.unlinked.length} without-evidence=${d.no_evidence.length} malformed=${d.malformed}${d.since ? ` since=${d.since}` : ''}`];
  for (const c of d.changes) {
    out.push('', c.number != null ? `#${c.number} ${c.state.toLowerCase()}  ${c.title}` : `${short(c.sha)} direct  ${c.subject}`);
    for (const l of by.get(c) ?? []) out.push(`  ${l.kind.padEnd(9)}  ${name(l)}  ${l.step}  ${l.evidence.map(proof).join('; ')}${l.shared ? '  (step shared with other changes)' : ''}`);
    if (!by.has(c)) out.push('  no recorded step');
  }
  if (d.unlinked.length) out.push('', 'Evidence without a change:', ...d.unlinked.map((u) => `  ${name(u)}  ${u.step}  ${u.evidence.map(proof).join('; ')}`));
  const none = new Map(); for (const s of d.no_evidence) none.set(name(s), (none.get(name(s)) ?? 0) + 1);
  if (none.size) out.push('', 'Steps without evidence:', ...[...none].sort((a, b) => b[1] - a[1]).map(([who, n]) => `  ${String(n).padStart(4)}  ${who}`));
  return out.join('\n');
}
