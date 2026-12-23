// STDLIB ONLY. Which factories take part in a plan, and which agents that admits.
//
// A plan record holds this in two fields. `roster` is what version 0.3.11 writes and is judged by its rule (roster.mjs), so an
// older monitor that shares the plan keeps what it has. `added` holds what 0.3.11 does not know and ignores:
//   { factories: [name], roles: { role: factory } }
// Both are fixed when the plan is registered or refreshed. The hooks read only these, never the installation.
import { claimsOf, factoryRecords } from './links.mjs';
import { emptyRoster, FACTORIES, installedAgents, isEmptyRoster, makeRoster, rolesOf, UNMAPPED_ROLES, validRoster } from './roster.mjs';

const isObject = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const isName = (x) => typeof x === 'string' && x.trim() !== '';
const sorted = (xs) => [...new Set(xs)].sort();

/** The factories a plan may name: the shipped ones, and those the install record or the project's profile names. */
export const knownFactories = (repo, { checkout = repo } = {}) => sorted([...FACTORIES, ...factoryRecords(repo, checkout).names]);

/** A line when an install record cannot be read, else null: factories and agents that only a record or the profile names then count as unknown. */
export const installRecordProblem = (repo, { checkout = repo } = {}) => (factoryRecords(repo, checkout).unread
  ? 'an install record (.agents/sdlc-skills.lock.json) cannot be read, so its factories and agents are not known. Repair it before you change a plan' : null);

/** The project's Claude agents (only Claude has the hooks that use a roster): `Map(role → {claims, factories})`. `claims`: the
 * factories that the install record or the profile names for it. `factories`: whose agent it is, that one claim, or by the shipped
 * list when there is none. Empty when more than one factory claims it, or when an install record cannot be read. */
function claudeAgents(records, checkout) {
  const found = new Map();
  for (const role of installedAgents(checkout, ['.claude'])) {
    const claims = claimsOf(records, 'claude', role).map((c) => c.factory).sort();
    const shipped = Object.keys(UNMAPPED_ROLES).filter((f) => UNMAPPED_ROLES[f].includes(role));
    const clear = !records.unread && claims.length < 2;
    found.set(role, { claims, factories: !clear ? [] : claims.length ? claims : shipped });
  }
  return found;
}

function participants(checkout, factories, agents) {
  const names = sorted(factories), shipped = names.filter((f) => FACTORIES.includes(f)), own = names.filter((f) => !FACTORIES.includes(f));
  const roster = shipped.length ? makeRoster(checkout, shipped) : emptyRoster(), roles = {};
  for (const [role, agent] of agents) {
    const factory = agent.factories.find((f) => names.includes(f));
    if (factory && !roster.agents.includes(role)) roles[role] = factory;
  }
  return own.length || Object.keys(roles).length ? { roster, added: { factories: own, roles } } : { roster };
}
/** `{roster, added?}` of a plan of these factories, as the project is installed now. `checkout`: the worktree the command runs in. */
export const planParticipants = (repo, factories, { checkout = repo } = {}) => participants(checkout, factories, claudeAgents(factoryRecords(repo, checkout), checkout));

const NONE = { factories: [], roles: {} };
/** `added` of a plan, or null when it is damaged. */
function addedOf({ added, roster }) {
  if (added === undefined || added === null) return NONE;
  if (!isObject(added) || !Array.isArray(added.factories) || !added.factories.every(isName) || !isObject(added.roles)) return null;
  const names = [...added.factories, ...(Array.isArray(roster?.factories) ? roster.factories : [])];
  return Object.entries(added.roles).every(([role, factory]) => isName(role) && names.includes(factory)) ? added : null;
}

/** The agents a plan admits, or null when its roster is not valid. */
export function planAgents(run) {
  const added = addedOf(run) ?? NONE, onlyOwn = added.factories.length > 0 && isEmptyRoster(run.roster);
  return onlyOwn || validRoster(run.roster) ? new Set([...run.roster.agents, ...Object.keys(added.roles)]) : null;
}
/** The factories that take part in a plan. */
export function planFactories(run) {
  const saved = [...(Array.isArray(run.roster?.factories) ? run.roster.factories : []), ...(addedOf(run) ?? NONE).factories];
  return sorted(saved.length ? saved : [run.factory]);
}

/** `(run) → {missing, disputed, empty, damaged}`: how the plan differs from the project as it is installed now.
 * `missing`: agents a refresh would admit. `disputed`: [role, claims] of agents it would leave out because several factories claim them.
 * `empty`: factories with no admitted agent. */
export function rosterNews(repo, { checkout = repo } = {}) {
  const records = factoryRecords(repo, checkout), agents = claudeAgents(records, checkout);
  return (run) => {
    const admitted = planAgents(run) ?? new Set(), factories = planFactories(run), now = planAgents(participants(checkout, factories, agents));
    const isOf = (role, factory) => rolesOf(factory).includes(role) || agents.get(role)?.factories.includes(factory);
    return {
      missing: [...now].filter((role) => !admitted.has(role)).sort(),
      disputed: [...agents].filter(([role, { claims }]) => claims.length > 1 && !now.has(role) && claims.some((f) => factories.includes(f))).map(([role, { claims }]) => [role, claims]),
      empty: factories.filter((f) => ![...admitted].some((role) => isOf(role, f))),
      damaged: addedOf(run) === null,
    };
  };
}
/** What `status`, `doctor` and `plan register` say about a plan, or null when there is nothing to do. */
export function rosterNewsText(run, { missing, disputed, damaged }) {
  const said = [];
  if (damaged) said.push('has a damaged `added` field, so only its roster counts');
  if (missing.length) said.push(`does not admit ${missing.join(', ')}: no work of these agents is recorded on it`);
  if (disputed.length) said.push(`cannot admit ${disputed.map(([role, claims]) => `${role} (claimed by ${claims.join(', ')})`).join(', ')} at a refresh: name one factory for it in the profile or the install record first`);
  return said.length ? `${run.run} ${said.join('; ')}. Run \`plan roster --plan ${run.run}\`` : null;
}
