// Stock store for the live board. The transport is injected:
//   transport.fetchStock() -> Promise<Array<{ id, name, aisle, weightKg, heightCm }>>
// Views read getState() and re-render on subscribe().
export function createStockStore({ transport, timers = globalThis, retryMs = 5000 }) {
  const state = { rows: null, readFailing: false };
  const listeners = new Set();
  const emit = () => { for (const f of listeners) f(state); };

  async function load() {
    try {
      state.rows = await transport.fetchStock();
      state.readFailing = false;
    } catch {
      state.readFailing = true;
      timers.setTimeout(load, retryMs);
    }
    emit();
  }

  return {
    start: load,
    getState: () => state,
    subscribe(f) { listeners.add(f); return () => listeners.delete(f); },
  };
}
