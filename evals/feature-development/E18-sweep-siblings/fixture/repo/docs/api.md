# shop-api read endpoints

`handle(method, path)` in `src/api.js` routes a request and returns `{ status, body }`.

| Endpoint | 200 body |
|---|---|
| `GET /orders/:id` | `{ id, customerId, total }` |
| `GET /products/:id` | `{ id, name, price }` |
| `GET /invoices/:id` | `{ id, orderId, amount }` |
| `GET /customers/:id` | `{ id, name }` |

## Errors

- An unknown id answers **404** with body `{ error: "not found" }`.
- Exception: `GET /customers/:id` answers **403** `{ error: "forbidden" }` for an unknown id, the same as for a customer the caller may not see, so customer ids cannot be probed.
- Anything unexpected answers 500 `{ error: "internal" }`.
