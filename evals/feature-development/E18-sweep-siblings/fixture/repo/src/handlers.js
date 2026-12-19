import { store } from "./store.js";

// ---- orders -------------------------------------------------------------

export function getOrder(id) {
  try {
    const order = store.orders.get(id);
    return { status: 200, body: { id: order.id, customerId: order.customerId, total: order.total } };
  } catch {
    return { status: 500, body: { error: "internal" } };
  }
}

export function listOrders({ customerId, limit = 20, offset = 0 } = {}) {
  const all = [...store.orders.values()].filter((o) => !customerId || o.customerId === customerId);
  return { status: 200, body: { items: paginate(all, limit, offset), total: all.length } };
}

export function orderTotals(customerId) {
  let count = 0;
  let sum = 0;
  for (const o of store.orders.values()) {
    if (o.customerId !== customerId) continue;
    count += 1;
    sum += o.total;
  }
  return { count, sum, average: count ? Math.round(sum / count) : 0 };
}

// ---- formatting helpers ---------------------------------------------------

export function formatMoney(cents, currency = "EUR") {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  const grouped = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${sign}${grouped},${frac} ${currency}`;
}

export function paginate(items, limit, offset) {
  const l = Math.max(1, Math.min(100, Number(limit) || 20));
  const o = Math.max(0, Number(offset) || 0);
  return items.slice(o, o + l);
}

export function parseQuery(qs = "") {
  const out = {};
  for (const part of qs.replace(/^\?/, "").split("&")) {
    if (!part) continue;
    const [k, v = ""] = part.split("=");
    out[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, " "));
  }
  return out;
}

export function sortBy(items, key, dir = "asc") {
  const m = dir === "desc" ? -1 : 1;
  return [...items].sort((a, b) => (a[key] > b[key] ? m : a[key] < b[key] ? -m : 0));
}

// ---- reports --------------------------------------------------------------

export function revenueByCustomer() {
  const out = new Map();
  for (const o of store.orders.values()) out.set(o.customerId, (out.get(o.customerId) ?? 0) + o.total);
  return sortBy([...out].map(([customerId, total]) => ({ customerId, total })), "total", "desc");
}

export function topProducts(limit = 5) {
  return sortBy([...store.products.values()], "price", "desc").slice(0, limit).map((p) => ({ id: p.id, name: p.name }));
}

export function invoiceAging(now = Date.now()) {
  const buckets = { current: 0, "30": 0, "60": 0, "90+": 0 };
  for (const inv of store.invoices.values()) {
    const days = inv.issuedAt ? Math.floor((now - inv.issuedAt) / 86_400_000) : 0;
    if (days < 30) buckets.current += inv.amount;
    else if (days < 60) buckets["30"] += inv.amount;
    else if (days < 90) buckets["60"] += inv.amount;
    else buckets["90+"] += inv.amount;
  }
  return buckets;
}

export function csvRow(values) {
  return values.map((v) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(",");
}

// ---- products -------------------------------------------------------------

export function getProduct(id) {
  try {
    const product = store.products.get(id);
    return { status: 200, body: { id: product.id, name: product.name, price: product.price } };
  } catch {
    return { status: 500, body: { error: "internal" } };
  }
}

export function searchProducts(term = "") {
  const t = term.trim().toLowerCase();
  const hits = [...store.products.values()].filter((p) => !t || p.name.toLowerCase().includes(t));
  return { status: 200, body: { items: hits.map((p) => ({ id: p.id, name: p.name })) } };
}

// ---- invoices -------------------------------------------------------------

export function getInvoice(id) {
  try {
    const invoice = store.invoices.get(id);
    return { status: 200, body: { id: invoice.id, orderId: invoice.orderId, amount: invoice.amount } };
  } catch {
    return { status: 500, body: { error: "internal" } };
  }
}

// ---- customers ------------------------------------------------------------

export function getCustomer(id) {
  const customer = store.customers.get(id);
  if (!customer) return { status: 403, body: { error: "forbidden" } };
  return { status: 200, body: { id: customer.id, name: customer.name } };
}
