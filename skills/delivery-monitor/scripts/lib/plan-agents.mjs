// STDLIB ONLY. Which factories take part in a plan, and which agents that admits.
//
// A plan record holds this in two fields. `roster` is what version 0.3.11 writes and is judged by its rule (roster.mjs), so an
// older monitor that shares the plan keeps what it has. `added` holds what 0.3.11 does not know and ignores:
//   { factories: [name], roles: { role: factory } }
// Both are fixed when the plan is registered or refreshed. The hooks read only these, never the installation.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { claimsOf } from './links.mjs';
import { cliError, profilePath, resolveOwnerRepo } from './paths.mjs';
import { emptyRoster, FACTORIES, installedAgents, makeRoster, rolesOf, UNMAPPED_ROLES, validRoster } from './roster.mjs';

const isObject = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const isName = (x) => typeof x === 'string' && x.trim() !== '';
const sorted = (xs) => [...new Set(xs)].sort();
const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')) ?? {}; } catch { return {}; } };
const ownNames = (names) => sorted(names).filter((f) => !FACTORIES.includes(f));

/** The factories a plan may name: the shipped ones, and those the install record or the project's profile names. */
export function knownFactories(repo, { checkout = repo } = {}) {
  const names = [];
  for (const root of new Set([checkout, resolveOwnerRepo(repo)])) {
    const lock = readJson(join(root, '.agents', 'sdlc-skills.lock.json'));
    if (lock.v !== 1) continue;
    if (Array.isArray(lock.factories)) names.push(...lock.factories);
    for (const roles of Object.values(isObject(lock.roles) ? lock.roles : {})) names.push(...Object.values(roles ?? {}).map((r) => r?.factory));
  }
  const own = readJson(profilePath(repo)).factories;
  if (Array.isArray(own)) names.push(...own.map((f) => f?.name));
  return [...FACTORIES, ...ownNames(names.filter(isName))];
}

/** `Map(role → {factories, disputed, claims, unread})` of the project's Claude agents: only Claude has the hooks that use a roster.
 * `factories`: whose agent it is. The shipped list answers only for a role with no record. */
function claudeAgents(repo, checkout) {
  const found = new Map();
  for (const role of sorted([...installedAgents(repo, ['.claude']), ...installedAgents(checkout, ['.claude'])])) {
    const { claims, unread } = claimsOf(repo, 'claude', role, checkout), names = claims.map((c) => c.factory).sort();
    const disputed = unread || names.length > 1, shipped = Object.keys(UNMAPPED_ROLES).filter((f) => UNMAPPED_ROLES[f].includes(role));
    found.set(role, { factories: disputed ? [] : names.length ? names : shipped, disputed, claims: names, unread, shipped });
  }
  return found;
}

/** `checkout` finds the agents of that worktree and of the checkout that owns it. */
function participants(checkout, factories, { agents, known }) {
  const names = sorted(factories);
  if (!names.length || names.some((f) => !known.includes(f))) throw cliError('USAGE', 'unknown participating factory');
  const shipped = names.filter((f) => FACTORIES.includes(f)), roster = shipped.length ? makeRoster(checkout, shipped) : emptyRoster();
  const roles = {};
  for (const [role, from] of agents) {
    if (roster.agents.includes(role)) continue;
    const factory = from.factories.find((f) => names.includes(f));
    if (factory) roles[role] = factory;
  }
  const added = { factories: ownNames(names), roles };
  return { roster, ...(added.factories.length || Object.keys(roles).length ? { added } : {}) };
}
/** `{roster, added?}` of a plan of these factories, as the project is installed now. `checkout`: the worktree it is registered
 * from. `keep`: names accepted although nothing installed names them now, because the plan already has them. */
export function planParticipants(repo, factories, { checkout = repo, keep = [] } = {}) {
  return participants(checkout, factories, { agents: claudeAgents(repo, checkout), known: [...knownFactories(repo, { checkout }), ...keep] });
}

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
  const added = addedOf(run) ?? NONE, { roster } = run;
  const onlyOwn = added.factories.length > 0 && Object.entries(emptyRoster()).every(([k, v]) => JSON.stringify(roster?.[k]) === JSON.stringify(v));
  return onlyOwn || validRoster(roster) ? new Set([...roster.agents, ...Object.keys(added.roles)]) : null;
}

/** Factories of the project that the plan had and `added` no longer names. An older monitor drops them: it rebuilds a plan at the
 * next version without `added`, and its entry in `versions` has no `added_factories`, so the last entry that has them counts.
 * Shipped factories are not looked for, because it can change those itself. */
function droppedFactories(run) {
  const versions = Array.isArray(run.versions) ? run.versions : [];
  const last = versions.findLast((v) => Array.isArray(v?.added_factories))?.added_factories ?? [];
  return last.filter((f) => isName(f) && !(addedOf(run) ?? NONE).factories.includes(f));
}
/** The factories that take part in a plan; `recover`: with those an older monitor dropped. */
export function planFactories(run, { recover = false } = {}) {
  const saved = Array.isArray(run.roster?.factories) ? run.roster.factories : [run.factory];
  return sorted([...saved, ...(addedOf(run) ?? NONE).factories, ...(recover ? droppedFactories(run) : [])]);
}
/** The factories of a plan that have no agent in it. */
function factoriesWithoutAgents(run) {
  const admitted = planAgents(run) ?? new Set(), added = Object.values((addedOf(run) ?? NONE).roles);
  return planFactories(run).filter((f) => !added.includes(f) && !rolesOf(f).some((role) => admitted.has(role)));
}
/** What the entry of a new version records for `droppedFactories`. A plan that never had a factory of its own records nothing. */
export function versionFactories(plan, earlier) {
  const names = plan.added?.factories ?? [];
  return names.length || earlier.some((v) => v?.added_factories?.length) ? { added_factories: names } : {};
}

/** `(run) → {agents, factories, disputed, without, damaged}`: what a refresh of the plan would add, and what needs a person.
 * `disputed`: agents that a factory of the plan claims, or may claim, and that a refresh leaves out. `without`: factories of the
 * plan with no admitted agent of theirs, and no disputed one that could explain it. */
export function rosterNews(repo, { checkout = repo } = {}) {
  const agents = claudeAgents(repo, checkout), known = knownFactories(repo, { checkout });
  return (run) => {
    const admitted = planAgents(run) ?? new Set(), factories = planFactories(run, { recover: true });
    const now = planAgents(participants(checkout, factories, { agents, known: [...known, ...factories] })) ?? new Set();
    const mayBe = (a) => [...a.claims, ...(a.unread ? [...a.shipped, ...ownNames(factories)] : [])].filter((f) => factories.includes(f));
    const disputed = [...agents].filter(([role, a]) => a.disputed && !now.has(role) && (mayBe(a).length || admitted.has(role)));
    // A roster admits a role for whichever factory lists it, so an admitted agent also counts for the factory that claims it.
    const explained = [...disputed.flatMap(([, a]) => mayBe(a)), ...[...agents].filter(([role]) => admitted.has(role)).flatMap(([, a]) => a.factories)];
    return {
      agents: [...now].filter((a) => !admitted.has(a)).sort(), factories: droppedFactories(run),
      disputed: disputed.map(([role, { claims }]) => ({ role, claims })),
      without: factoriesWithoutAgents(run).filter((f) => !explained.includes(f)), damaged: addedOf(run) === null,
    };
  };
}
/** `builder (claimed by a, b)`; with no claim that can be read, the install record is the trouble. */
export const disputedText = (disputed) => disputed.map(({ role, claims }) => `${role} (${claims.length > 1 ? `claimed by ${claims.join(', ')}` : 'an install record cannot be read'})`).join(', ');
/** One line about a plan for `status` and `doctor`, or null when a refresh would change nothing. */
export function rosterNewsText(run, news) {
  const said = [];
  if (news.damaged) said.push('has a damaged `added` field, so only its roster counts');
  if (news.factories.length) said.push(`lost the factory ${news.factories.join(', ')} (saved by an older version, or edited)`);
  if (news.agents.length) said.push(`does not admit ${news.agents.join(', ')}: no work of these agents is recorded on it`);
  const act = said.length ? ` Run \`plan roster --plan ${run.run}\`` : '';
  if (news.disputed.length) said.push(`has disputed agents: ${disputedText(news.disputed)}. A refresh leaves them out`);
  return said.length ? `${run.run} ${said.join(', and ')}.${act}` : null;
}
