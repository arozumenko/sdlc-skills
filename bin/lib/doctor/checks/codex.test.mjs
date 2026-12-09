import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createSafeFs } from '../fsx.mjs';
import { codexCheck } from './codex.mjs';

function setup({ files = {}, config = null, codex = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dcx-')));
  const d = join(root, 'proj'), home = join(root, 'codex-home');
  mkdirSync(d); mkdirSync(home);
  for (const [rel, c] of Object.entries(files)) { mkdirSync(dirname(join(d, rel)), { recursive: true }); writeFileSync(join(d, rel), c); }
  if (config !== null) writeFileSync(join(home, 'config.toml'), config(d));
  const ctx = { projectDir: d, fs: createSafeFs(d), codexHome: home, facts: {}, detected: [{ target: 'codex', evidence: codex }] };
  return { ctx, done: () => rmSync(root, { recursive: true, force: true }) };
}
const trusted = (d) => `[projects.${JSON.stringify(d)}]\ntrust_level = "trusted"\n`;

test('no Codex install: no findings', () => {
  const s = setup({ codex: false, files: { 'AGENTS.md': 'x'.repeat(40000) } });
  try { assert.deepEqual(codexCheck.run(s.ctx), []); } finally { s.done(); }
});

test('trusted project with a small AGENTS.md is clean', () => {
  const s = setup({ config: trusted, files: { 'AGENTS.md': 'x'.repeat(32768) } });
  try { assert.deepEqual(codexCheck.run(s.ctx), []); } finally { s.done(); }
});

test('missing config, untrusted path, or a trusted parent all warn', () => {
  for (const config of [null, () => '[projects."/elsewhere"]\ntrust_level = "trusted"\n', (d) => trusted(dirname(d)), (d) => `[projects.${JSON.stringify(d)}]\ntrust_level = "untrusted"\n`]) {
    const s = setup({ config });
    try {
      const f = codexCheck.run(s.ctx);
      assert.equal(f.length, 1); assert.equal(f[0].severity, 'warning');
      assert.match(f[0].message, /does not trust this project/); assert.match(f[0].fix, /codex exec --trust/);
    } finally { s.done(); }
  }
});

test('AGENTS.md over the limit warns; project_doc_max_bytes raises the limit', () => {
  let s = setup({ config: trusted, files: { 'AGENTS.md': 'x'.repeat(32769) } });
  try {
    const f = codexCheck.run(s.ctx);
    assert.equal(f.length, 1); assert.match(f[0].message, /32769 bytes.*first 32768/);
  } finally { s.done(); }
  s = setup({ config: (d) => `project_doc_max_bytes = 65536\n${trusted(d)}`, files: { 'AGENTS.md': 'x'.repeat(40000) } });
  try { assert.deepEqual(codexCheck.run(s.ctx), []); } finally { s.done(); }
});
