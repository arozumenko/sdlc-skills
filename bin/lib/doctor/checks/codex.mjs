import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { finding } from '../finding.mjs';

// Codex reads at most this many bytes of AGENTS.md unless config sets project_doc_max_bytes.
export const CODEX_DOC_MAX_BYTES = 32768;

// The user's Codex config is outside the project, so it is read directly, not through ctx.fs.
function readCodexConfig(ctx) {
  const home = ctx.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex');
  try { return { status: 'ok', text: readFileSync(join(home, 'config.toml'), 'utf8') }; }
  catch (e) { return { status: e.code === 'ENOENT' ? 'absent' : 'unreadable' }; }
}

const tomlKey = (p) => JSON.stringify(p);

// Codex trusts only the exact project path: an entry for a parent directory does not count.
export function isTrusted(text, projectDir) {
  const paths = new Set([projectDir]);
  try { paths.add(realpathSync(projectDir)); } catch { /* keep the given path */ }
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].trim();
    if (![...paths].some((p) => h === `[projects.${tomlKey(p)}]`)) continue;
    for (let j = i + 1; j < lines.length && !lines[j].trim().startsWith('['); j++) {
      if (/^\s*trust_level\s*=\s*"trusted"\s*(#.*)?$/.test(lines[j])) return true;
    }
  }
  return false;
}

export function docMaxBytes(text) {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().startsWith('[')) break;
    const m = /^\s*project_doc_max_bytes\s*=\s*(\d+)\s*(#.*)?$/.exec(line);
    if (m) return Number(m[1]);
  }
  return CODEX_DOC_MAX_BYTES;
}

export const codexCheck = {
  name: 'codex',
  run(ctx) {
    if (!(ctx.detected || []).some((t) => t.target === 'codex' && t.evidence)) return [];
    const out = [];
    const cfg = readCodexConfig(ctx);
    if (cfg.status === 'unreadable') {
      out.push(finding({ check: 'codex', target: 'codex', severity: 'unknown', message: 'could not read the Codex config to see whether this project is trusted' }));
    } else if (cfg.status === 'absent' || !isTrusted(cfg.text, ctx.projectDir)) {
      out.push(finding({
        check: 'codex', target: 'codex', severity: 'warning',
        message: 'Codex does not trust this project, so it ignores .codex/ (agents, hooks, config)',
        fix: 'trust the project when Codex asks, or run `codex exec --trust` once here; then approve each hook when Codex asks',
      }));
    }
    const max = cfg.status === 'ok' ? docMaxBytes(cfg.text) : CODEX_DOC_MAX_BYTES;
    const doc = ctx.fs.read('AGENTS.md');
    if (doc.status === 'ok' && doc.content.length > max) {
      out.push(finding({
        check: 'codex', target: 'codex', severity: 'warning',
        message: `AGENTS.md is ${doc.content.length} bytes; Codex reads only the first ${max} and drops the rest without a warning`,
        fix: 'move long sections out of AGENTS.md into files agents read on demand, or raise project_doc_max_bytes in the Codex config',
        data: { bytes: doc.content.length, max },
      }));
    }
    return out;
  },
};
