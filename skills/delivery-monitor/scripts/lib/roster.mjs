// scripts/lib/roster.mjs — STDLIB ONLY; all factory data travels with this skill.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { cliError, resolveOwnerRepo, sha256 } from './paths.mjs';
const bytes = readFileSync(new URL('../../references/factory-roles.json', import.meta.url));
const map = JSON.parse(bytes.toString('utf8'));
const digest = sha256(bytes);
const sorted = (xs) => [...new Set(xs)].sort();
/** The roles of the shipped factories that are not in references/factory-roles.json. They stay out of it: any change to that file
 * changes `map_sha256` and makes every saved roster invalid. A plan admits these agents through `added` (plan-agents.mjs). */
export const UNMAPPED_ROLES = { 'product-management': ['designer', 'discovery-researcher', 'product-owner'], 'security-testing': ['security-lead', 'security-reviewer', 'threat-modeler'] };
export const FACTORIES = [...Object.keys(map.factories), ...Object.keys(UNMAPPED_ROLES)];
/** The roles of a factory that a roster can hold; none for the factories of UNMAPPED_ROLES. */
export const rolesOf = (f) => (Object.hasOwn(map.factories, f) ? map.factories[f] : []);
/** The one shipped factory with this role; null for none or several. */
export function shippedFactory(role) { const f = FACTORIES.filter((x) => rolesOf(x).includes(role) || UNMAPPED_ROLES[x]?.includes(role)); return f.length === 1 ? f[0] : null; }
const HOSTS = ['.claude', '.cursor', '.windsurf', '.github', '.codex'];
export function installedAgents(repo, hosts = HOSTS) {
  const roles = [];
  for (const root of new Set([repo, resolveOwnerRepo(repo)])) for (const host of hosts) {
    const dir = join(root, host, 'agents');
    if (!existsSync(dir)) continue;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && existsSync(join(dir, e.name, 'AGENT.md'))) roles.push(e.name);
      else if (e.isFile() && /(?:(?:\.agent)?\.md|\.toml)$/.test(e.name)) roles.push(e.name.replace(/(?:(?:\.agent)?\.md|\.toml)$/, ''));
    }
  }
  return sorted(roles);
}
/** The roster of a plan in which no shipped factory takes part. Not valid by itself. */
export const emptyRoster = () => ({ v: 1, factories: [], agents: [], map_sha256: digest });
export const isEmptyRoster = (r) => r?.v === 1 && r.map_sha256 === digest && Array.isArray(r.factories) && !r.factories.length && Array.isArray(r.agents) && !r.agents.length;
export function makeRoster(repo, factories, requested = null) {
  if (!Array.isArray(factories) || !factories.length || factories.some((f) => !FACTORIES.includes(f))) throw cliError('USAGE', 'unknown participating factory');
  const fs = sorted(factories), allowed = new Set(fs.flatMap(rolesOf));
  const agents = installedAgents(repo).filter((a) => allowed.has(a));
  if (requested && JSON.stringify(sorted(requested)) !== JSON.stringify(agents)) throw cliError('USAGE', 'roster must equal installed participating-factory union');
  return { v: 1, factories: fs, agents, map_sha256: digest };
}
export function validRoster(s) {
  if (!s || s.v !== 1 || s.map_sha256 !== digest || !Array.isArray(s.factories) || !s.factories.length || !Array.isArray(s.agents)) return false;
  if (s.factories.some((f) => typeof f !== 'string' || !FACTORIES.includes(f)) || s.agents.some((a) => typeof a !== 'string')) return false;
  const allowed = new Set(s.factories.flatMap(rolesOf));
  return JSON.stringify(s.factories) === JSON.stringify(sorted(s.factories)) && JSON.stringify(s.agents) === JSON.stringify(sorted(s.agents)) && s.agents.every((a) => allowed.has(a));
}
