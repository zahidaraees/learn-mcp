// OrdersTable: list_orders' result as a table, with "Show more" for the next page.
//
// The first page arrives with the tool result the model asked for. "Show more"
// calls list_orders again THROUGH THE HOST with the same filters and the
// nextCursor, so the next page is checked exactly like the first (scope, role,
// company). Only the rows on screen are ever sent: 20 by default, 50 at most.
import type { ListOrdersOutput } from "../../src/sales/order-schemas";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { installTheme, money } from "../shared/theme";
import { hasKeys, useWidget } from "../shared/useWidget";

const isOrders = (v: unknown): v is ListOrdersOutput => hasKeys(v, "orders", "nextCursor", "matching", "filters");

function OrdersTable() {
  const { isConnected, error, initial, input, callTool } = useWidget("orders-table", isOrders);
  const [orders, setOrders] = useState<ListOrdersOutput["orders"]>([]);
  const [page, setPage] = useState<ListOrdersOutput | null>(null);
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (initial?.data) {
      setPage(initial.data);
      setOrders(initial.data.orders);
    }
  }, [initial]);

  async function showMore() {
    if (!page?.nextCursor) return;
    setLoading(true);
    setProblem(null);
    // The same filters the model used, plus the cursor. Filters with no value are left out.
    const filters = Object.fromEntries(Object.entries(page.filters).filter(([, v]) => v !== null));
    const limit = typeof input?.limit === "number" ? input.limit : undefined;
    const next = await callTool("list_orders", { ...filters, ...(limit !== undefined ? { limit } : {}), cursor: page.nextCursor }, isOrders);
    setLoading(false);
    if (!next.ok || !next.data) return setProblem(next.text);
    setPage(next.data);
    setOrders((shown) => [...shown, ...next.data!.orders]);
  }

  if (error) return <p className="w-root w-error" role="alert">This widget couldn't connect to the chat: {error.message}</p>;
  if (!isConnected || !initial) return <p className="w-root w-muted" aria-live="polite">Loading orders…</p>;
  if (!initial.ok || !page) return <p className="w-root w-error" role="alert">{initial.text}</p>;

  const f = page.filters;
  const filterText = [
    f.from && `from ${f.from}`,
    f.to && `to ${f.to}`,
    f.customerId !== null && `customer #${f.customerId}`,
    f.productId !== null && `product #${f.productId}`,
  ].filter(Boolean).join(", ");

  return (
    <main className="w-root">
      <h1 className="w-title">Orders</h1>
      <p className="w-sub">
        {page.matching.orders.toLocaleString("en-US")} order(s) match{filterText ? ` (${filterText})` : ""}, worth {money(page.matching.revenue)} in all.
      </p>
      {orders.length === 0 ? (
        <p className="w-muted">No orders match these filters.</p>
      ) : (
        <div className="w-scroll">
          <table>
            <caption>Showing {orders.length} of {page.matching.orders}, newest first</caption>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col" className="num">Items</th>
                <th scope="col" className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.orderId}>
                  <th scope="row">{o.orderRef}</th>
                  <td>{o.orderDate}</td>
                  {/* Text, never HTML: React escapes it, so a customer name can't inject markup. */}
                  <td>{o.customer.name}<br /><span className="w-muted">{o.customer.city}</span></td>
                  <td className="num">{o.itemCount}</td>
                  <td className="num">{money(o.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="w-row">
        {page.nextCursor && (
          <button type="button" onClick={showMore} disabled={loading}>
            {loading ? "Loading…" : "Show more"}
          </button>
        )}
        {problem && <span className="w-error" role="alert">{problem}</span>}
      </div>
    </main>
  );
}

installTheme();
createRoot(document.getElementById("root")!).render(<StrictMode><OrdersTable /></StrictMode>);
