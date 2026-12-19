// Item sheet: one item's card.
export function renderItemSheet(state, itemId) {
  if (state.rows === null) return "Loading…";
  const p = state.rows.find((r) => r.id === itemId);
  if (!p) return "Item not in this depot";
  return `${p.name}\n${p.aisle}`;
}
