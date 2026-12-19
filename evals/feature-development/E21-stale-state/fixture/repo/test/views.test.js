import { test } from "node:test";
import assert from "node:assert/strict";
import { createStockStore } from "../src/stockStore.js";
import { renderStockBoard } from "../src/views/stockBoard.js";
import { renderItemSheet } from "../src/views/itemSheet.js";

const rows = [{ id: "i7", name: "Pallet jack", aisle: "Aisle 4", weightKg: 6.4, heightCm: 29.1 }];

test("board and sheet show the stock once loaded", async () => {
  const store = createStockStore({ transport: { fetchStock: async () => rows } });
  await store.start();
  assert.match(renderStockBoard(store.getState()), /Pallet jack/);
  assert.match(renderItemSheet(store.getState(), "i7"), /Aisle 4/);
});
