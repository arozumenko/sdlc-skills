// STDLIB ONLY. A re-cut may give a task a new id. This module alone knows which ids are one task.

/** Every rename of a run so far, earlier id → current id. The stored field is `budget_item_map`, its name from when only the
 * budget read it; run files from before it was kept for every plan have only the last re-cut's `supersedes`. */
const renamesOf = (run) => ({ ...(run?.budget_item_map ?? {}), ...(run?.supersedes?.item_map ?? {}) });

/** The rename map to store after a re-cut that renames by `renameMap` and leaves `items` in the plan. */
export function composeRenames(prev, renameMap, items) {
  const live = new Set(items.map((i) => i.item_id)), out = {};
  for (const [from, to] of Object.entries({ ...renamesOf(prev), ...(renameMap ?? {}) })) out[from] = renameMap?.[to] ?? to;
  for (const from of Object.keys(out)) if (live.has(from) || out[from] === from) delete out[from];
  return out;
}

/** Maps any id a task of `run` has had to the id `items` holds it under. `items` may be an earlier catalogue of the run (a report
 * that ends before a rename), so ids count as one task when they lead to the same current id. A catalogue lists its own version
 * before the rows it keeps from earlier ones, so the first row of a task is the task. An unknown id maps to itself. */
export function itemMapper(run, items = run.items) {
  const renames = renamesOf(run), current = new Set(run.items.map((i) => i.item_id));
  const finalId = (id) => { const seen = new Set(); while (!current.has(id) && Object.hasOwn(renames, id) && !seen.has(id)) { seen.add(id); id = renames[id]; } return id; };
  const rows = new Map();
  for (const { item_id } of items) { const to = finalId(item_id); if (!rows.has(to)) rows.set(to, item_id); }
  return (id) => (typeof id === 'string' ? rows.get(finalId(id)) ?? id : id);
}
