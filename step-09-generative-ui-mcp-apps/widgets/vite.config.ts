// The widget build: one self-contained HTML file per widget.
//
// The host renders a widget in a sandboxed frame that may load nothing from the
// network (the ui:// resources declare no outside domains). So React, the widget's
// code and its CSS are all inlined into one HTML file by vite-plugin-singlefile.
// A <script src="https://cdn..."> would render blank in the chat.
//
// singlefile needs ONE entry per build, so scripts/build-widgets.ts calls
// widgetConfig() once for each widget. This file is separate from the Worker's
// vite.config.mts on purpose: the widgets run in a browser, the Worker on workerd.
import react from "@vitejs/plugin-react";
import { join } from "node:path";
import { defineConfig, type InlineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

/** The widgets, by folder name under widgets/. Each folder has an index.html and a main.tsx. */
export const WIDGETS = ["orders-table", "sales-chart", "order-form"] as const;
export type WidgetName = (typeof WIDGETS)[number];

const widgetsDir = import.meta.dirname;

/** The Vite config that builds one widget into widgets/dist/<name>/index.html. */
export function widgetConfig(name: WidgetName): InlineConfig {
  return {
    configFile: false,
    root: join(widgetsDir, name),
    // Widgets are served as resources, not from a web server, so no base path.
    base: "./",
    plugins: [react(), viteSingleFile()],
    logLevel: "warn",
    build: {
      outDir: join(widgetsDir, "dist", name),
      emptyOutDir: true,
      // Small, readable output: no source maps (they would double the payload).
      sourcemap: false,
      target: "es2022",
    },
  };
}

// `vite build --config widgets/vite.config.ts` builds the widget named in WIDGET
// (orders-table by default); npm run build:widgets builds them all.
export default defineConfig(widgetConfig((process.env.WIDGET as WidgetName | undefined) ?? "orders-table"));
