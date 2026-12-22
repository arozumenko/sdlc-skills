// STDLIB ONLY. `links --list`: every change with the steps that worked on it and what proves each link.
import { directCommits, linkSteps, readPullRequests } from './changes.mjs';
import { readLinks } from './links.mjs';
import { shippedFactory } from './roster.mjs';

const isMain = (s) => s.role == null && /:main\.[^:]*$/.test(s.step);
/** `{changes, links, steps, malformed}`: `changes` from the first recorded work on (or `since`), newest first; each link has its
 * step's role and factory, `inferred` when only the shipped role list says which. */
export function linksList(repo, { since = null, exec } = {}) {
  const { steps, malformed } = readLinks(repo), first = Math.min(...[...steps.values()].flatMap((s) => [Date.parse(s.at), ...s.evidence.map((e) => e.at)]).filter(Number.isFinite));
  const from = since ?? (Number.isFinite(first) ? new Date(first).toISOString() : null), gh = readPullRequests(repo, { ...(exec ? { exec } : {}), since: from });
  const direct = directCommits(repo, gh.defaultBranch, gh.prs, { since: from });
  const links = linkSteps(steps, { ...gh, direct }).map((l) => {
    const s = steps.get(l.step), known = s.factory != null, factory = known ? s.factory : shippedFactory(s.role);
    return { ...l, role: s.role, main_session: isMain(s), factory, factory_version: s.factory_version, inferred: !known && factory != null };
  });
  const when = (c) => Date.parse(c.ended ?? c.created) || c.at || 0;
  return { repository: gh.repository, since: from, changes: [...gh.prs, ...direct].sort((a, b) => when(b) - when(a)), links, steps: steps.size, malformed };
}

const short = (sha) => (sha ?? '').slice(0, 7);
const proof = (e) => `${e.t === 'commit' ? (e.sha ? `commit ${short(e.sha)} by ${e.how}` : `commit on ${e.branch}, ${e.how}`) : `${e.verb} ${e.pr != null ? `#${e.pr}` : short(e.sha)}`}${e.recovered ? ', recovered' : ''}`;
export function renderLinksList(d) {
  const by = new Map(); for (const l of d.links) by.set(l.change, [...(by.get(l.change) ?? []), l]);
  const out = [`LINKS changes=${d.changes.length} linked=${by.size} steps=${d.steps} with-links=${new Set(d.links.map((l) => l.step)).size} malformed=${d.malformed}${d.since ? ` since=${d.since}` : ''}`];
  for (const c of d.changes) {
    out.push('', c.number != null ? `#${c.number} ${c.state.toLowerCase()}  ${c.title}` : `${short(c.sha)} direct  ${c.subject}`);
    for (const l of by.get(c) ?? []) out.push(`  ${l.kind.padEnd(9)}  ${l.main_session ? 'main session' : `${l.role ?? 'unknown role'} (${l.factory == null ? 'factory unknown' : `${l.factory}${l.inferred ? ', inferred' : l.factory_version ? ` ${l.factory_version}` : ''}`})`}  ${l.step}  ${l.evidence.map(proof).join('; ')}${l.shared ? '  (step shared with other changes)' : ''}`);
    if (!by.has(c)) out.push('  no recorded step');
  }
  return out.join('\n');
}
