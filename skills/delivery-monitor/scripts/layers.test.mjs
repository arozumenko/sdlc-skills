// The hooks use the library, never the other way round: a library file that loads a hook drags the hook's whole engine along.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const lib = new URL('./lib/', import.meta.url);
test('no library file imports a hook', () => {
  const files = readdirSync(lib).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'));
  assert.ok(files.length > 20);
  assert.deepEqual(files.filter((f) => /(?:from|import)\s*\(?\s*['"][^'"]*hooks\//.test(readFileSync(new URL(f, lib), 'utf8'))), []);
});
