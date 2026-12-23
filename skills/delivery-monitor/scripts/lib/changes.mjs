// STDLIB ONLY. Changes (pull requests, and commits made straight to the default branch) and the steps that worked on them. A step and
// a change join on a pull request number or a commit id, followed through what replaced it. A branch name alone never joins them.
import { execFileSync } from 'node:child_process';
import { git, gitOrThrow, isAncestor } from './git.mjs';
import { cliError, sha256 } from './paths.mjs';

const LIMIT = 1000, BATCH = 25, FIELDS = 'number,title,headRefName,baseRefName,state,createdAt,closedAt,mergedAt,mergeCommit';
const ghExec = (cmd, args, repo) => execFileSync(cmd, args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, timeout: 60000 });
const ms = (x) => (x ? Date.parse(x) : NaN);

/** `{repository, host, defaultBranch, tip, prs}` from gh (`tip`: the commit the default branch is at there): pull requests merged or closed since `since`, and all open ones, each with every
 * commit. `also`: numbers to read whenever they were merged. A full list is read again in slices of days. Throws when gh cannot answer or a list may be cut short: a part of the changes is never shown as all of them. */
export function readPullRequests(repo, { exec = ghExec, since = null, now = Date.now(), also = [] } = {}) {
  let known = null; // what GitHub has already said, for the caller when a later call fails
  const gh = (...args) => { try { return JSON.parse(exec('gh', args, repo)); } catch (e) { throw Object.assign(cliError('USAGE', `gh ${args.slice(0, 2).join(' ')} failed (${String(e.stderr || e.message).trim().split('\n')[0]})`), { known }); } };
  const about = gh('repo', 'view', '--json', 'nameWithOwner,defaultBranchRef,url'), [owner, name] = about.nameWithOwner.split('/'), DAY = 86_400_000, day = (at) => new Date(at).toISOString().slice(0, 10);
  const ask = (body) => gh('api', 'graphql', '-f', `query=query{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){${body}}}`).data.repository;
  known = { repository: about.nameWithOwner, host: about.url ? new URL(about.url).host : null, defaultBranch: about.defaultBranchRef.name, tip: ask('defaultBranchRef{target{oid}}').defaultBranchRef?.target?.oid ?? null };
  const read = (state, from, to) => {
    const list = gh('pr', 'list', '--state', state, '--limit', String(LIMIT), '--json', FIELDS, ...(from == null ? [] : ['--search', `${state}:${day(from)}..${day(to)}`]));
    if (list.length < LIMIT) return list;
    // A list that is full may be cut short: read each half of its days.
    const half = from == null ? null : from + Math.floor((to - from) / DAY / 2) * DAY;
    if (half == null || day(from) === day(to)) throw Object.assign(cliError('USAGE', `the list of ${state} pull requests may be incomplete (${LIMIT}${from == null ? '' : ` on ${day(from)}`})`), { incomplete: true });
    return [...read(state, from, half), ...read(state, half + DAY, to)];
  };
  const from = Date.parse(day(since ? ms(since) : Date.UTC(2008, 0))), to = Date.parse(day(now)) + DAY;
  const found = [...read('merged', from, to), ...read('closed', from, to), ...read('open', null)];
  for (const n of new Set(also)) if (!found.some((p) => p.number === n)) { try { found.push(gh('pr', 'view', String(n), '--json', FIELDS)); } catch { /* no such pull request: the reader shows what names it */ } }
  const prs = [...new Map(found.map((p) => [p.number, { number: p.number, title: p.title, head: p.headRefName, base: p.baseRefName, state: p.state, created: p.createdAt, ended: p.mergedAt ?? p.closedAt ?? null, mergeSha: p.mergeCommit?.oid ?? null, commits: [] }])).values()];
  const fields = (after) => `commits(first:100${after ? `,after:"${after}"` : ''}){totalCount pageInfo{hasNextPage endCursor} nodes{commit{oid authoredDate message}}}`;
  for (let i = 0; i < prs.length; i += BATCH) {
    const part = prs.slice(i, i + BATCH), got = ask(part.map((p) => `p${p.number}:pullRequest(number:${p.number}){${fields()}}`).join(' '));
    for (const p of part) for (let page = got[`p${p.number}`].commits; page; page = page.pageInfo?.hasNextPage ? ask(`p:pullRequest(number:${p.number}){${fields(page.pageInfo.endCursor)}}`).p.commits : null) {
      p.commits.push(...page.nodes.map(({ commit: c }) => ({ sha: c.oid, at: ms(c.authoredDate), subject: c.message.split('\n')[0] })));
    }
  }
  return { ...known, prs };
}

/** Where the history of `branch` is read: the copy of the remote's when there is one. Null without the branch. */
export const branchRef = (repo, branch) => [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`].find((r) => git(repo, ['rev-parse', '-q', '--verify', r]) != null) ?? null;

/** The default branch as far as this checkout knows it: the remote's, else the one of `main` and `master` that exists. Null when neither says. */
export function localDefaultBranch(repo) {
  const head = git(repo, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']); if (head) return head.replace(/^[^/]+\//, '');
  const named = ['main', 'master'].filter((b) => branchRef(repo, b)); return named.length === 1 ? named[0] : null;
}

/** What this checkout cannot say about the direct commits of `branch` since `since`: `{reason}` when it cannot list them all, `{until}` when it
 * is behind `tip`, so later ones may be missing; `{}` when nothing speaks against the list. */
export function historyGap(repo, branch, { since = null, tip = null } = {}) {
  const ref = branchRef(repo, branch); if (!ref) return { reason: `${branch} is not in this checkout` };
  const times = (git(repo, ['log', '--first-parent', '--format=%ct', ref, '--']) ?? '').split('\n').filter(Boolean).map((t) => Number(t) * 1000); if (!times.length) return { reason: `the history of ${branch} cannot be read` };
  if (git(repo, ['rev-parse', '--is-shallow-repository']) === 'true' && !(since && times.at(-1) <= ms(since))) return { reason: 'the clone is shallow: its history is cut short' };
  return tip && isAncestor(repo, tip, ref) !== true ? { until: new Date(times[0]).toISOString() } : {};
}

/** `[{sha, at, authored, subject, shas}]`, oldest first: what reached `branch` without a pull request of `prs`. `shas`: the commit, and for a
 * merge those it brought in. A squash, a merge and every commit of a rebase merge belong to their pull request. */
export function directCommits(repo, branch, prs, { since = null, until = null } = {}) {
  const ref = branchRef(repo, branch); if (!ref) return [];
  const log = (gitOrThrow(repo, ['log', '--first-parent', '--format=%H%x1f%P%x1f%at%x1f%ct%x1f%s', ref, '--']) ?? '').split('\n').filter(Boolean).map((l) => { const [sha, parents, at, ct, subject] = l.split('\x1f'); return { sha, parents: parents.split(' ').filter(Boolean), authored: Number(at) * 1000, at: Number(ct) * 1000, subject }; });
  const place = new Map(log.map((c, i) => [c.sha, i])), taken = new Set();
  for (const p of prs) {
    if (p.state !== 'MERGED' || p.base !== branch) continue; // it brought nothing here
    const i = place.get(p.mergeSha); for (const c of p.commits) if (place.has(c.sha)) taken.add(c.sha); if (i == null) continue; taken.add(p.mergeSha);
    // A rebase merge puts new copies of the commits in a row, the last one being the merge commit.
    const keys = new Set(p.commits.map((c) => `${c.at} ${c.subject}`));
    if (log[i].parents.length === 1) for (let k = i; k < i + p.commits.length && log[k] && keys.has(`${log[k].authored} ${log[k].subject}`); k++) taken.add(log[k].sha);
  }
  return log.filter((c) => !taken.has(c.sha) && !(since && c.at < ms(since)) && !(until && c.at >= ms(until))).reverse().map(({ sha, parents, at, authored, subject }) => ({ sha, at, authored, subject, shas: parents.length > 1 ? (git(repo, ['rev-list', sha, `^${parents[0]}`]) ?? sha).split('\n') : [sha] }));
}

export const RANK = { wrote: 3, 'took part': 2, unclear: 1 };
/** `[{step, change, kind, shared, evidence}]`: the strongest kind for each step and change, with what proves it. `change` is a pull
 * request or a direct commit of `changes` (`{repository, defaultBranch, prs, direct}`). `shared`: the step wrote more than one
 * change that reached the default branch, so its cost is not one change's. */
export function linkSteps(steps, { repository, host = null, defaultBranch, prs, direct }) {
  const next = new Map(), push = (m, k, v) => { if (m.has(k)) m.get(k).add(v); else m.set(k, new Set([v])); };
  for (const s of steps.values()) for (const e of s.evidence) if (e.t === 'replaced') push(next, e.from, e.to);
  // What a pull request into another branch became there is how its commits go on.
  for (const p of prs) if (p.state === 'MERGED' && p.base !== defaultBranch && p.mergeSha) for (const c of p.commits) push(next, c.sha, p.mergeSha);
  const holds = new Map(); for (const p of prs) { for (const c of p.commits) push(holds, c.sha, p); if (p.state === 'MERGED' && p.mergeSha) push(holds, p.mergeSha, p); } for (const d of direct) for (const x of d.shas) push(holds, x, d);
  const landed = (c) => c.shas != null || (c.state === 'MERGED' && c.base === defaultBranch);
  const reached = (sha) => { const seen = new Set([sha]), out = new Set(); for (const x of seen) { for (const c of holds.get(x) ?? []) out.add(c); for (const y of next.get(x) ?? []) seen.add(y); } return [...out]; };
  const byNumber = new Map(prs.map((p) => [p.number, p])), here = (repo) => repo == null || [repository, `${host}/${repository}`].some((r) => String(r).toLowerCase() === repo.toLowerCase());
  const known = new Map(), changesOf = (sha) => { if (!known.has(sha)) known.set(sha, holdersOf(sha)); return known.get(sha); };
  /** `[{change, sure}]`: the changes a commit belongs to: the first that brought it to the default branch, and those on its way there.
   * A later one only carries it along (a branch brought up to date with the default one lists all its commits). Not sure: two did so at
   * the same time, or it has not landed and more than one branch took it. */
  function holdersOf(sha) {
    const all = reached(sha), done = (c) => c.shas != null || c.state === 'MERGED', base = (c) => (c.shas != null ? defaultBranch : c.base), at = (c) => Date.parse(c.ended) || c.at || 0, min = (list) => Math.min(...list.map(at));
    const merged = all.filter((c) => done(c) && !all.some((x) => done(x) && base(x) === base(c) && at(x) < at(c))), tied = (c) => merged.some((x) => x !== c && base(x) === base(c));
    const landing = merged.filter(landed), first = merged.filter((c) => at(c) === min(merged)), end = landing.length ? landing : all.filter((c) => c.state === 'OPEN');
    const leads = (c) => c.mergeSha != null && reached(c.mergeSha).some((x) => end.includes(x));
    return all.flatMap((c) => {
      if (merged.includes(c)) { const own = landing.includes(c) || leads(c) || (!landing.length && first.includes(c)); return own || first.includes(c) || !landing.length ? [{ change: c, sure: own && !tied(c) }] : []; }
      if (done(c)) return [];
      if (landing.length && !(c.state === 'CLOSED' && Date.parse(c.created) <= min(landing))) return [];
      return [{ change: c, sure: c.state === 'CLOSED' || !all.some((x) => x !== c && x.state === 'OPEN' && x.base === c.base) }];
    });
  }
  const lost = new Map(), claims = new Map(), claim = (sha, step, proven) => claims.set(sha, [...(claims.get(sha) ?? []), { step, proven }]);
  const every = [...prs.flatMap((p) => p.commits), ...direct.map((d) => ({ sha: d.sha, at: d.authored ?? d.at, subject: d.subject }))].map((c) => ({ ...c, hash: sha256(c.subject).slice(0, 16) }));
  for (const s of steps.values()) for (const e of s.evidence) if (e.t === 'commit') {
    if (e.sha) { claim(e.sha, s, true); continue; }
    const fits = e.from == null || !e.said?.length ? [] : [...new Set(every.filter((c) => c.at >= e.from && c.at <= e.to && e.said.includes(c.hash)).map((c) => c.sha))];
    lost.set(e, fits); for (const x of fits) claim(x, s, false);
  }
  const links = [];
  for (const s of steps.values()) {
    const found = new Map(), add = (change, kind, e) => { const l = found.get(change); if (!l) found.set(change, { step: s.step, change, kind, evidence: [e] }); else { l.evidence.push(e); if (RANK[kind] > RANK[l.kind]) l.kind = kind; } };
    const commit = (sha, kind, e) => { for (const { change, sure } of changesOf(sha)) add(change, sure ? kind : 'unclear', e); };
    for (const e of s.evidence) {
      if (e.t === 'commit' && e.sha) commit(e.sha, e.kind, e);
      else if (e.t === 'commit') {
        // Only its message and time are known. It has to fit one commit, and no other step may have as good a claim to that one.
        const fits = lost.get(e) ?? []; for (const x of fits) { const others = claims.get(x).filter((c) => c.step !== s); if (!others.some((c) => c.proven)) commit(x, fits.length === 1 && !others.length ? 'wrote' : 'unclear', e); }
      } else if (e.t !== 'act' && e.t !== 'declared') continue;
      else {
        const kind = e.t === 'declared' ? e.kind : 'took part'; if (e.sha) { commit(e.sha, kind, e); continue; }
        const p = here(e.repo) ? byNumber.get(e.pr) : null; if (!p) continue;
        add(p, kind, e); if (p.state === 'MERGED' && p.base !== defaultBranch && p.mergeSha) commit(p.mergeSha, kind, e);
      }
    }
    const shared = [...found.values()].filter((l) => l.kind === 'wrote' && landed(l.change)).length > 1;
    links.push(...[...found.values()].map((l) => ({ ...l, shared })));
  }
  return links;
}
