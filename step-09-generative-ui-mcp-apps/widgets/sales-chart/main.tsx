// SalesChart: get_sales_summary's groups as a bar chart, with a table view.
//
// The tool already returns totals, not raw orders: at most 24 groups plus an
// "others" line, so the payload stays tiny however many sales there are.
// "Group by" calls get_sales_summary again THROUGH THE HOST with the same dates.
//
// One series, so one colour (the host's accent) and no legend. Every bar carries
// its label and value as text, and a table view shows the same numbers, so
// nothing is read from colour or length alone.
import type { GetSalesSummaryOutput } from "../../src/sales/order-schemas";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { installTheme, money } from "../shared/theme";
import { hasKeys, useWidget } from "../shared/useWidget";

const isSummary = (v: unknown): v is GetSalesSummaryOutput => hasKeys(v, "groupBy", "groups", "totals", "period");
const GROUPS = ["month", "product", "customer", "category"] as const;
type Group = (typeof GROUPS)[number];

const compact = (n: number) => n.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 });

function Bars({ summary }: { summary: GetSalesSummaryOutput }) {
  const [hover, setHover] = useState<number | null>(null);
  const rows = summary.groups;
  const max = Math.max(...rows.map((g) => g.revenue), 1);
  const labelW = 150;
  const valueW = 70;
  const barH = 18;
  const gap = 8;
  const width = 560;
  const plotW = width - labelW - valueW;
  const height = rows.length * (barH + gap);

  return (
    <div style={{ position: "relative" }}>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        role="img"
        aria-label={`Revenue by ${summary.groupBy}, ${rows.length} bars. The table view lists the same numbers.`}
      >
        {rows.map((g, i) => {
          const y = i * (barH + gap);
          const w = Math.max((g.revenue / max) * plotW, 2);
          const r = Math.min(4, w / 2);
          // A bar square at the baseline and rounded (4px) at its data end.
          const path = `M${labelW},${y} h${w - r} a${r},${r} 0 0 1 ${r},${r} v${barH - 2 * r} a${r},${r} 0 0 1 ${-r},${r} h${-(w - r)} z`;
          return (
            <g
              key={g.key}
              tabIndex={0}
              aria-label={`${g.label}: ${money(g.revenue)}, ${g.orders} orders, ${g.units} units`}
              onMouseEnter={() => setHover(i)}
              onMouseLeave={() => setHover(null)}
              onFocus={() => setHover(i)}
              onBlur={() => setHover(null)}
            >
              {/* A hit target the full row high and wide, bigger than the bar itself. */}
              <rect x={0} y={y - gap / 2} width={width} height={barH + gap} fill="transparent" />
              <text x={labelW - 8} y={y + barH / 2} textAnchor="end" dominantBaseline="central" fill="var(--w-text)" fontSize="12">
                {g.label.length > 22 ? `${g.label.slice(0, 21)}…` : g.label}
              </text>
              <path d={path} fill="var(--w-accent)" opacity={hover === null || hover === i ? 1 : 0.55} />
              <text x={labelW + w + 6} y={y + barH / 2} dominantBaseline="central" fill="var(--w-muted)" fontSize="12">
                {compact(g.revenue)}
              </text>
            </g>
          );
        })}
      </svg>
      {hover !== null && rows[hover] && (
        <div
          role="status"
          style={{
            position: "absolute", right: 0, top: 0, background: "var(--w-bg)", border: "1px solid var(--w-border)",
            borderRadius: "var(--w-radius)", padding: "6px 10px", boxShadow: "var(--shadow-sm, none)",
          }}
        >
          <strong>{rows[hover].label}</strong>
          <br />{money(rows[hover].revenue)}
          <br /><span className="w-muted">{rows[hover].orders} orders · {rows[hover].units} units</span>
        </div>
      )}
    </div>
  );
}

function Table({ summary }: { summary: GetSalesSummaryOutput }) {
  return (
    <div className="w-scroll">
      <table>
        <caption>Revenue by {summary.groupBy}</caption>
        <thead>
          <tr>
            <th scope="col">{summary.groupBy[0]!.toUpperCase() + summary.groupBy.slice(1)}</th>
            <th scope="col" className="num">Orders</th>
            <th scope="col" className="num">Units</th>
            <th scope="col" className="num">Revenue</th>
          </tr>
        </thead>
        <tbody>
          {summary.groups.map((g) => (
            <tr key={g.key}>
              <th scope="row">{g.label}</th>
              <td className="num">{g.orders}</td>
              <td className="num">{g.units}</td>
              <td className="num">{money(g.revenue)}</td>
            </tr>
          ))}
          {summary.others && (
            <tr>
              <th scope="row" className="w-muted">{summary.others.groups} others</th>
              <td className="num">—</td>
              <td className="num">{summary.others.units}</td>
              <td className="num">{money(summary.others.revenue)}</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

function SalesChart() {
  const { isConnected, error, initial, input, callTool } = useWidget("sales-chart", isSummary);
  const [summary, setSummary] = useState<GetSalesSummaryOutput | null>(null);
  const [view, setView] = useState<"chart" | "table">("chart");
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (initial?.data) setSummary(initial.data);
  }, [initial]);

  async function regroup(groupBy: Group) {
    if (!summary || groupBy === summary.groupBy) return;
    setLoading(true);
    setProblem(null);
    // Keep the dates and the number of groups the model asked for.
    const keep = Object.fromEntries(Object.entries(input ?? {}).filter(([k, v]) => ["from", "to", "top"].includes(k) && v !== undefined));
    const next = await callTool("get_sales_summary", { ...keep, groupBy }, isSummary);
    setLoading(false);
    if (!next.ok || !next.data) return setProblem(next.text);
    setSummary(next.data);
  }

  if (error) return <p className="w-root w-error" role="alert">This widget couldn't connect to the chat: {error.message}</p>;
  if (!isConnected || !initial) return <p className="w-root w-muted" aria-live="polite">Loading the sales summary…</p>;
  if (!initial.ok || !summary) return <p className="w-root w-error" role="alert">{initial.text}</p>;

  const t = summary.totals;
  return (
    <main className="w-root">
      <h1 className="w-title">Revenue by {summary.groupBy}</h1>
      <p className="w-sub">
        {summary.period ? `${summary.period.from} to ${summary.period.to}: ` : ""}
        {money(t.revenue)} from {t.orders.toLocaleString("en-US")} orders (average {money(t.averageOrderValue)}).
      </p>
      <div className="w-row" role="group" aria-label="Group by">
        {GROUPS.map((g) => (
          <button key={g} type="button" aria-pressed={summary.groupBy === g} disabled={loading} onClick={() => regroup(g)}>
            {g[0]!.toUpperCase() + g.slice(1)}
          </button>
        ))}
        <span style={{ flex: 1 }} />
        <button type="button" onClick={() => setView(view === "chart" ? "table" : "chart")}>
          {view === "chart" ? "Show table" : "Show chart"}
        </button>
      </div>
      {problem && <p className="w-error" role="alert">{problem}</p>}
      <div style={{ marginTop: 12 }}>
        {summary.groups.length === 0 ? (
          <p className="w-muted">This company has no sales in this period.</p>
        ) : view === "chart" ? (
          <Bars summary={summary} />
        ) : (
          <Table summary={summary} />
        )}
      </div>
      {view === "chart" && summary.others && (
        <p className="w-muted">Plus {summary.others.groups} more, worth {money(summary.others.revenue)} together (in the table view).</p>
      )}
    </main>
  );
}

installTheme();
createRoot(document.getElementById("root")!).render(<StrictMode><SalesChart /></StrictMode>);
