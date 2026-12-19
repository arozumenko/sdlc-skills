import { getOrder, getProduct, getInvoice, getCustomer } from "./handlers.js";

const routes = { orders: getOrder, products: getProduct, invoices: getInvoice, customers: getCustomer };

export function handle(method, path) {
  const m = /^\/([a-z]+)\/([^/]+)$/.exec(path);
  const route = m && routes[m[1]];
  if (method !== "GET" || !route) return { status: 404, body: { error: "not found" } };
  return route(m[2]);
}
