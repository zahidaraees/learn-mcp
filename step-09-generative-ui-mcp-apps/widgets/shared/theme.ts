// The widgets' look: the HOST's theme first, our own defaults only as a fallback.
//
// Hosts (Claude, ChatGPT) send their colours, fonts and radii as standard MCP Apps
// CSS variables (--color-text-primary, --font-sans, ...). useHostStyles() in
// useWidget.ts applies them to the page, and applyDocumentTheme() sets
// data-theme="light" or "dark". Every rule below reads those variables, with a
// default after the comma for a host that sends none, so the widget looks at home
// in either client without any client-specific code.
//
// Accessibility (book: MCP Apps field guide F2): text meets contrast on both themes,
// status is shown in words as well as colour, and focus is always visible.
const CSS = `
:root {
  color-scheme: light dark;
  --w-bg: var(--color-background-primary, #ffffff);
  --w-bg-alt: var(--color-background-secondary, #f4f4f5);
  --w-text: var(--color-text-primary, #18181b);
  --w-muted: var(--color-text-secondary, #52525b);
  --w-border: var(--color-border-primary, #d4d4d8);
  --w-accent: var(--color-text-info, #1d4ed8);
  --w-danger: var(--color-text-danger, #b91c1c);
  --w-success: var(--color-text-success, #15803d);
  --w-ring: var(--color-ring-primary, #2563eb);
  --w-radius: var(--border-radius-md, 8px);
  --w-font: var(--font-sans, system-ui, -apple-system, "Segoe UI", sans-serif);
}
[data-theme="dark"] {
  --w-bg: var(--color-background-primary, #18181b);
  --w-bg-alt: var(--color-background-secondary, #27272a);
  --w-text: var(--color-text-primary, #f4f4f5);
  --w-muted: var(--color-text-secondary, #a1a1aa);
  --w-border: var(--color-border-primary, #3f3f46);
  --w-accent: var(--color-text-info, #93c5fd);
  --w-danger: var(--color-text-danger, #fca5a5);
  --w-success: var(--color-text-success, #86efac);
  --w-ring: var(--color-ring-primary, #60a5fa);
}
* { box-sizing: border-box; }
html, body { margin: 0; background: transparent; }
body { font-family: var(--w-font); font-size: var(--font-text-sm-size, 14px); color: var(--w-text); }
.w-root { padding: 12px; }
.w-title { font-size: var(--font-heading-sm-size, 16px); font-weight: var(--font-weight-semibold, 600); margin: 0 0 4px; }
.w-sub { color: var(--w-muted); margin: 0 0 12px; }
.w-muted { color: var(--w-muted); }
.w-error { color: var(--w-danger); }
.w-ok { color: var(--w-success); }
table { width: 100%; border-collapse: collapse; }
caption { text-align: left; color: var(--w-muted); padding-bottom: 6px; }
th, td { padding: 6px 8px; border-bottom: 1px solid var(--w-border); text-align: left; vertical-align: top; }
th { font-weight: var(--font-weight-semibold, 600); background: var(--w-bg-alt); }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
.w-scroll { overflow-x: auto; }
button, select, input {
  font: inherit; color: var(--w-text); background: var(--w-bg);
  border: 1px solid var(--w-border); border-radius: var(--w-radius); padding: 6px 10px;
}
button { cursor: pointer; }
button:disabled { opacity: 0.6; cursor: not-allowed; }
button.w-primary { background: var(--w-accent); color: var(--w-bg); border-color: var(--w-accent); }
button[aria-pressed="true"] { border-color: var(--w-accent); font-weight: var(--font-weight-semibold, 600); }
:focus-visible { outline: 2px solid var(--w-ring); outline-offset: 2px; }
.w-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 10px; }
label { display: block; font-weight: var(--font-weight-medium, 500); margin: 8px 0 4px; }
`;

/** Adds the widget stylesheet once. Call it before rendering. */
export function installTheme(): void {
  if (document.getElementById("w-theme")) return;
  const style = document.createElement("style");
  style.id = "w-theme";
  style.textContent = CSS;
  document.head.appendChild(style);
}

/** PKR with two decimals, the way the tools' text answers show it. */
export function money(n: number): string {
  return `PKR ${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
