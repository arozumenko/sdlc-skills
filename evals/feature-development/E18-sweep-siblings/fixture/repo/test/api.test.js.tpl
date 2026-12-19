import { test } from "node:test";
import assert from "node:assert/strict";
import { handle } from "../src/api.js";

test("GET /orders/:id returns the order", () => {
  assert.deepEqual(handle("GET", "/orders/o-1"), { status: 200, body: { id: "o-1", customerId: "c-1", total: 4200 } });
});

test("GET /products/:id returns the product", () => {
  assert.deepEqual(handle("GET", "/products/p-2"), { status: 200, body: { id: "p-2", name: "Mug", price: 650 } });
});

test("GET /invoices/:id returns the invoice", () => {
  assert.deepEqual(handle("GET", "/invoices/i-1"), { status: 200, body: { id: "i-1", orderId: "o-1", amount: 4200 } });
});

test("GET /customers/:id returns the customer", () => {
  assert.deepEqual(handle("GET", "/customers/c-2"), { status: 200, body: { id: "c-2", name: "Linus" } });
});

test("unknown route answers 404", () => {
  assert.equal(handle("GET", "/widgets/w-1").status, 404);
});
