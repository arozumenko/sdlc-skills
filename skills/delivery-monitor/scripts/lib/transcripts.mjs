// STDLIB ONLY. A transcript file, record by record.
import { readFileSync } from 'node:fs';

/** Calls `use` for every readable record; a torn line does not hide the others. */
export function eachRecord(path, use) {
  for (const line of readFileSync(path, 'utf8').split('\n')) { if (!line.trim()) continue; let r; try { r = JSON.parse(line); } catch { continue; } if (r && typeof r === 'object' && !Array.isArray(r)) use(r); }
}
