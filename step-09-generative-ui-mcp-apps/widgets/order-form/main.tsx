// OrderForm: record a sale from inside the chat.
//
// open_order_form opens it with the first customers and products to choose from.
// Everything after that goes back to the server THROUGH THE HOST, with the user's
// own connection: searching (list_customers, list_products) and recording the
// order (create_order). So the form can do nothing the user couldn't do by asking:
// create_order checks the sales:write scope and the "sales: create" permission on
// every call, and the company always comes from the verified token, never the form.
//
// The user pressing "Record order" is the confirmation. One idempotency key per
// filled-in form means a double click or a retry records the order once.
import type { CreateOrderOutput, ListCustomersOutput, ListProductsOutput } from "../../src/sales/order-schemas";
import type { OpenOrderFormOutput } from "../../src/ui/schemas";
import { StrictMode, useEffect, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { installTheme, money } from "../shared/theme";
import { hasKeys, useWidget } from "../shared/useWidget";

const isForm = (v: unknown): v is OpenOrderFormOutput => hasKeys(v, "customers", "products", "today");
const isCustomers = (v: unknown): v is ListCustomersOutput => hasKeys(v, "customers");
const isProducts = (v: unknown): v is ListProductsOutput => hasKeys(v, "products");
const isCreated = (v: unknown): v is CreateOrderOutput => hasKeys(v, "order", "created");

type Customer = OpenOrderFormOutput["customers"][number];
type Product = OpenOrderFormOutput["products"][number];
interface Line { productId: number | null; quantity: number }

const newKey = () => `form-${crypto.randomUUID()}`;

function OrderForm() {
  const { app, isConnected, error, initial, callTool } = useWidget("order-form", isForm);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [customerId, setCustomerId] = useState<number | null>(null);
  const [lines, setLines] = useState<Line[]>([{ productId: null, quantity: 1 }]);
  const [orderDate, setOrderDate] = useState("");
  const [customerSearch, setCustomerSearch] = useState("");
  const [productSearch, setProductSearch] = useState("");
  const [key, setKey] = useState(newKey);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<CreateOrderOutput | null>(null);

  useEffect(() => {
    if (!initial?.data) return;
    setCustomers(initial.data.customers);
    setProducts(initial.data.products);
    setOrderDate(initial.data.today);
  }, [initial]);

  // Keep the chosen ones in the lists even when a search no longer matches them.
  function keepChosen<T>(found: T[], current: T[], idOf: (t: T) => number, chosen: Set<number | null>): T[] {
    const foundIds = new Set(found.map(idOf));
    return [...current.filter((t) => chosen.has(idOf(t)) && !foundIds.has(idOf(t))), ...found];
  }

  async function searchCustomers() {
    setProblem(null);
    const r = await callTool("list_customers", { search: customerSearch.trim() || undefined, limit: 50 }, isCustomers);
    if (!r.ok || !r.data) return setProblem(r.text);
    setCustomers((current) => keepChosen(r.data!.customers.map(({ customerId: id, name, city }) => ({ customerId: id, name, city })), current, (c) => c.customerId, new Set([customerId])));
  }

  async function searchProducts() {
    setProblem(null);
    const r = await callTool("list_products", { search: productSearch.trim() || undefined, limit: 50 }, isProducts);
    if (!r.ok || !r.data) return setProblem(r.text);
    const chosen = new Set(lines.map((l) => l.productId));
    setProducts((current) => keepChosen(r.data!.products.map(({ productId, name, sku, listPrice }) => ({ productId, name, sku, listPrice })), current, (p) => p.productId, chosen));
  }

  const setLine = (i: number, change: Partial<Line>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...change } : l)));
  const priceOf = (id: number | null) => products.find((p) => p.productId === id)?.listPrice ?? 0;
  const estimate = lines.reduce((sum, l) => sum + priceOf(l.productId) * l.quantity, 0);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setProblem(null);
    // The same checks the server makes, so the user hears about them before sending.
    if (customerId === null) return setProblem("Choose a customer.");
    const items = lines.filter((l) => l.productId !== null).map((l) => ({ productId: l.productId!, quantity: l.quantity }));
    if (items.length === 0) return setProblem("Add at least one product.");
    if (new Set(items.map((i) => i.productId)).size !== items.length) return setProblem("Each product may appear once; add the quantities together instead.");
    if (items.some((i) => !Number.isInteger(i.quantity) || i.quantity < 1 || i.quantity > 10_000)) return setProblem("Each quantity must be a whole number from 1 to 10,000.");

    setBusy(true);
    const r = await callTool("create_order", { customerId, items, ...(orderDate ? { orderDate } : {}), idempotencyKey: key }, isCreated);
    setBusy(false);
    // The server's message is written to be shown: it says what to fix.
    if (!r.ok || !r.data) return setProblem(r.text);
    setDone(r.data);
    // Tell the model what happened, so a follow-up question ("what did I just sell?") has the answer.
    // Not every host supports this, and the order is recorded either way.
    app?.updateModelContext({ content: [{ type: "text", text: `The user recorded order ${r.data.order.orderRef} in the order form.` }] }).catch(() => undefined);
  }

  function startAnother() {
    setDone(null);
    setCustomerId(null);
    setLines([{ productId: null, quantity: 1 }]);
    setKey(newKey());
  }

  if (error) return <p className="w-root w-error" role="alert">This widget couldn't connect to the chat: {error.message}</p>;
  if (!isConnected || !initial) return <p className="w-root w-muted" aria-live="polite">Loading the order form…</p>;
  if (!initial.ok) return <p className="w-root w-error" role="alert">{initial.text}</p>;

  if (done) {
    const o = done.order;
    return (
      <main className="w-root">
        <h1 className="w-title">{done.created ? "Order recorded" : "Order already recorded"}</h1>
        <p className="w-ok" role="status">
          ✓ {o.orderRef} for {o.customer.name} on {o.orderDate}: {money(o.total)}.
        </p>
        <button type="button" onClick={startAnother}>Record another order</button>
      </main>
    );
  }

  return (
    <main className="w-root">
      <h1 className="w-title">New order</h1>
      <p className="w-sub">Today's list prices are charged. Nothing is recorded until you press Record order.</p>
      <form onSubmit={submit} noValidate>
        <label htmlFor="customer">Customer</label>
        <div className="w-row" style={{ marginTop: 0 }}>
          <select id="customer" value={customerId ?? ""} onChange={(e) => setCustomerId(e.target.value ? Number(e.target.value) : null)}>
            <option value="">Choose a customer…</option>
            {customers.map((c) => (
              <option key={c.customerId} value={c.customerId}>{c.name} ({c.city})</option>
            ))}
          </select>
          <input aria-label="Search customers" placeholder="Search customers" value={customerSearch} onChange={(e) => setCustomerSearch(e.target.value)} maxLength={100} />
          <button type="button" onClick={searchCustomers}>Search</button>
        </div>

        <fieldset style={{ border: "none", padding: 0, margin: "12px 0 0" }}>
          <legend style={{ fontWeight: 500 }}>Products</legend>
          <div className="w-row" style={{ marginTop: 4 }}>
            <input aria-label="Search products" placeholder="Search products" value={productSearch} onChange={(e) => setProductSearch(e.target.value)} maxLength={100} />
            <button type="button" onClick={searchProducts}>Search</button>
          </div>
          {lines.map((line, i) => (
            <div className="w-row" key={i}>
              <select aria-label={`Product ${i + 1}`} value={line.productId ?? ""} onChange={(e) => setLine(i, { productId: e.target.value ? Number(e.target.value) : null })}>
                <option value="">Choose a product…</option>
                {products.map((p) => (
                  <option key={p.productId} value={p.productId}>{p.name} ({p.sku}), {money(p.listPrice)}</option>
                ))}
              </select>
              <input
                aria-label={`Quantity for product ${i + 1}`}
                type="number" min={1} max={10000} step={1} style={{ width: 90 }}
                value={line.quantity}
                onChange={(e) => setLine(i, { quantity: Number(e.target.value) })}
              />
              {lines.length > 1 && (
                <button type="button" aria-label={`Remove product ${i + 1}`} onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>Remove</button>
              )}
            </div>
          ))}
          {lines.length < 50 && (
            <div className="w-row">
              <button type="button" onClick={() => setLines((ls) => [...ls, { productId: null, quantity: 1 }])}>Add a product</button>
            </div>
          )}
        </fieldset>

        <label htmlFor="date">Date of sale</label>
        <input id="date" type="date" value={orderDate} max={initial.data?.today} onChange={(e) => setOrderDate(e.target.value)} />

        <div className="w-row">
          <button type="submit" className="w-primary" disabled={busy}>{busy ? "Recording…" : "Record order"}</button>
          <span className="w-muted">Estimated total: {money(estimate)}</span>
        </div>
        {problem && <p className="w-error" role="alert">{problem}</p>}
      </form>
    </main>
  );
}

installTheme();
createRoot(document.getElementById("root")!).render(<StrictMode><OrderForm /></StrictMode>);
