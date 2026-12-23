// STDLIB ONLY. `link`: a project's own script or tool says which change it worked on, for work the monitor cannot see.
import { branchRef, localDefaultBranch } from './changes.mjs';
import { commitTime, git, isAncestor } from './git.mjs';
import { appendLinks, factoryOf, linksOn, storedLinks } from './links.mjs';
import { cliError } from './paths.mjs';

const KINDS = ['wrote', 'took part'], usage = (text) => cliError('USAGE', text);
const HOW = 'link (--pr <number> | --commit <sha> | --branch <name>) --role <role> --kind <wrote|"took part"> --id <id> [--factory <name>]';

/** A branch is only a name and may be reused, so the commit it is at now is what counts: here, and only without a branch here the remote's. */
function tipOf(repo, branch) {
  const sha = [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`].map((r) => git(repo, ['rev-parse', '-q', '--verify', `${r}^{commit}`])).find(Boolean); if (!sha) throw usage(`--branch: no branch ${branch}`);
  const main = localDefaultBranch(repo), into = main && branchRef(repo, main); if (!into) throw usage('--branch: cannot tell which branch is the default one; name the pull request or the commit');
  if (isAncestor(repo, sha, into) !== false) throw usage(`--branch: ${branch} has no commit that ${main} lacks; name the pull request or the commit`);
  return sha;
}
/** Records the link; returns `{step, factory, added}`. The same id and change twice is one record. */
export function declareLink(repo, { pr = null, commit = null, branch = null, role, kind, id, factory = null }, { now = Date.now() } = {}) {
  if ([pr, commit, branch].filter((x) => x != null).length !== 1 || !role || !kind || !id) throw usage(HOW);
  if (!KINDS.includes(kind)) throw usage(`--kind takes ${KINDS.map((k) => `"${k}"`).join(' or ')}`);
  if (!/^[\w.@/#+-]{1,200}$/.test(id)) throw usage('--id takes letters, digits and . _ - / # @ +');
  if (pr != null && !/^[1-9]\d{0,8}$/.test(pr)) throw usage('--pr takes a pull request number');
  if (!linksOn(repo)) throw usage('links are switched off (captureBranch is false in profile.json)');
  const sha = branch != null ? tipOf(repo, branch) : commit != null ? git(repo, ['rev-parse', '-q', '--verify', '--end-of-options', `${commit}^{commit}`]) : null;
  if (commit != null && !(/^[0-9a-f]{7,64}$/i.test(commit) && sha)) throw usage(`--commit: no commit ${commit} in this repository`);
  const made = sha ? commitTime(repo, sha)?.at : null, owner = factory != null ? { factory, factory_version: null } : factoryOf(repo, null, role), step = `declared:${id}#${sha ?? Number(pr)}`;
  const had = storedLinks(repo).get(step); if (had && (had.role !== role || (had.factory != null && owner.factory != null && had.factory !== owner.factory))) throw usage(`--id ${id} is already declared by ${had.role} (${had.factory ?? 'factory unknown'}) for this change`);
  const added = appendLinks(repo, { step, role, ...owner, capture: 'declared', evidence: [{ t: 'declared', kind, ...(sha ? { sha, made: Date.parse(made) } : { pr: Number(pr) }), at: now }] }, { now });
  return { step, factory: owner.factory, added };
}
