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

/** The first item of `next` that takes an earlier id of another task: every record under that id already belongs to that task.
 * A task renamed back to its own earlier id is not one, and an item the plan already had is not refused now. */
export function reusedId(prev, renameMap, next) {
  const renames = renameMap ?? {}, past = renamesOf(prev), earlier = { ...past, ...renames };
  const had = new Set(prev.items.map((i) => i.item_id)), from = Object.fromEntries(Object.entries(renames).map(([a, b]) => [b, a]));
  const hit = next.find(({ item_id: id }) => {
    if (!Object.hasOwn(earlier, id)) return false;
    if (Object.hasOwn(from, id)) return past[id] !== from[id];
    return !had.has(id) || Object.hasOwn(renames, id);
  });
  return hit ? { id: hit.item_id, now: earlier[hit.item_id] } : null;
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

/** What a re-cut records about its own catalogue does not move with a rename: an estimate belongs to its version, and older
 * versions wrote a cancellation for the earlier id of every renamed task. A cancellation by hand is about the task and moves. */
export const staysWithId = (o) => o.event === 'estimated' || (o.event === 'cancelled' && o.raw === 'removed-from-plan');

/** The cancellations an older version wrote for a rename, when the task has its earlier id again: the plan has the item, and
 * nothing ever put it back. A task that did leave the plan is marked so there, or was reopened. */
export function withoutRenameCancellations(run, observations) {
  const live = new Set(run.items.filter((i) => !i.cancelled).map((i) => i.item_id));
  const reopened = new Set(observations.filter((o) => o.event === 'reopened').map((o) => o.item_id));
  return observations.filter((o) => !(o.plan === run.run && o.event === 'cancelled' && staysWithId(o) && live.has(o.item_id) && !reopened.has(o.item_id)));
}

/** `observations` as if every one of `run` had been recorded under the id its task has now. */
export function underCurrentIds(run, observations) {
  const idNow = itemMapper(run), refOf = new Map(run.items.map((i) => [i.item_id, i.ref]));
  return withoutRenameCancellations(run, observations).map((o) => {
    const id = o.plan === run.run && o.item_id != null && !staysWithId(o) ? idNow(o.item_id) : o.item_id;
    if (id === o.item_id) return o;
    // Each id of a task has its own creation; the two do not compete, and the task was created at the first.
    const own = o.event !== 'created' && o.transition_id.startsWith(`${o.item_id}/`);
    const moved = { ...o, item_id: id, ref: refOf.get(id), transition_id: own ? id + o.transition_id.slice(o.item_id.length) : o.transition_id };
    if (o._at) Object.defineProperty(moved, '_at', { value: o._at, enumerable: false }); // where it was read from
    return moved;
  });
}

/** What `resolveObservations` returned, with every run's records under current ids. Applied before a reader chooses between
 * competing records, so two about one task compete also when a rename lies between them. */
export function resolvedUnderCurrentIds(resolved, runs) {
  const move = (list) => runs.reduce((all, run) => underCurrentIds(run, all), list);
  return { ...resolved, active: move(resolved.active), conflicts: resolved.conflicts.map((c) => ({ ...c, variants: move(c.variants ?? []) })) };
}
