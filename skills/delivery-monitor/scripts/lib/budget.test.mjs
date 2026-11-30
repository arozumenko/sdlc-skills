import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../delivery.mjs';
import { DEFAULT_CAPS, stepLimits } from './budget.mjs';
async function cli(r, args) { let stdout = '', stderr = ''; const code = await main(args, { repo: r, now: Date.parse('2026-11-30T00:00:00Z'), env: { DELIVERY_NO_SYNC: '1' }, stdout: { write: s => stdout += s }, stderr: { write: s => stderr += s } }); return { code, stdout, stderr }; }
test('stepLimits returns built-in defaults', () => {
  assert.deepEqual(DEFAULT_CAPS, { budgetDefaultUsd: 10, budgetSessionUsd: 250 });
  assert.deepEqual(stepLimits({}), { dispatchUsd: 10, sessionUsd: 250 });
  assert.deepEqual(stepLimits(), { dispatchUsd: 10, sessionUsd: 250 });
});
test('profile keys override them', () => {
  assert.deepEqual(stepLimits({ budgetDefaultUsd: 4, budgetSessionUsd: 100 }), { dispatchUsd: 4, sessionUsd: 100 });
  assert.deepEqual(stepLimits({ budgetDefaultUsd: 4 }), { dispatchUsd: 4, sessionUsd: 250 });
});
test('a non-positive value is rejected', () => {
  for (const bad of [0, -1, NaN, '5', Infinity]) {
    assert.throws(() => stepLimits({ budgetDefaultUsd: bad }), /budgetDefaultUsd/);
    assert.throws(() => stepLimits({ budgetSessionUsd: bad }), /budgetSessionUsd/);
  }
});
test('profile set accepts the two keys', async () => {
  const r = mkdtempSync(join(tmpdir(), 'dm-limits-'));
  const set = async v => { writeFileSync(join(r, 'p.json'), JSON.stringify(v)); return cli(r, ['profile', 'set', '--from', 'p.json']); };
  assert.equal((await set({ budgetDefaultUsd: 5, budgetSessionUsd: 120 })).code, 0);
  assert.equal((await set({ budgetDefaultUsd: 0 })).code, 2);
  assert.equal((await set({ budgetSessionUsd: -3 })).code, 2);
});
