// In-memory data for the back office read API.
export const store = {
  orders: new Map([
    ["o-1", { id: "o-1", customerId: "c-1", total: 4200 }],
    ["o-2", { id: "o-2", customerId: "c-2", total: 1350 }],
  ]),
  products: new Map([
    ["p-1", { id: "p-1", name: "Kettle", price: 2900 }],
    ["p-2", { id: "p-2", name: "Mug", price: 650 }],
  ]),
  invoices: new Map([
    ["i-1", { id: "i-1", orderId: "o-1", amount: 4200 }],
  ]),
  customers: new Map([
    ["c-1", { id: "c-1", name: "Ada" }],
    ["c-2", { id: "c-2", name: "Linus" }],
  ]),
};
