// Stock board: all items.
export function renderStockBoard(state) {
  if (state.rows === null) return state.readFailing ? "Stock unavailable, retrying" : "Loading…";
  return state.rows.map((r) => `${r.name} (${r.aisle})`).join("\n");
}
