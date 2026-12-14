// The widgets as MCP Apps UI resources (step 09).
//
// Each widget is one self-contained HTML file (React, code and CSS inlined by
// npm run build:widgets), served at a ui:// URI with the MCP Apps MIME type. A tool
// names its widget in _meta.ui.resourceUri (see src/sales/tools.ts), and the host
// fetches the resource and renders it in a sandboxed frame beside the tool's result.
//
// What the widgets may do in that frame is declared here, and kept to nothing:
// - csp: no connectDomains and no resourceDomains. The widgets fetch nothing and
//   load nothing from the network; all their data comes from tool results, and
//   every further call goes through the host to this server (app.callServerTool),
//   with the user's own connection and the usual scope, role and company checks.
// - The HTML holds no data at all, so it is the same for every company and user.
//   Each company's data only ever arrives in that user's own tool results.
//
// Only standard @modelcontextprotocol/ext-apps APIs: nothing Claude- or ChatGPT-specific.
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_HTML } from "./widgets.generated";

export const WIDGETS = {
  ordersTable: {
    uri: "ui://stockroom/orders-table",
    file: "orders-table",
    title: "Orders table",
    description: "An interactive table of the company's orders, with a Show more button for the next page.",
  },
  salesChart: {
    uri: "ui://stockroom/sales-chart",
    file: "sales-chart",
    title: "Sales chart",
    description: "A bar chart of revenue by month, product, customer or category, with a table view.",
  },
  orderForm: {
    uri: "ui://stockroom/order-form",
    file: "order-form",
    title: "Order form",
    description: "A form to record a new sales order: choose a customer and products, then confirm.",
  },
} as const;
export type WidgetKey = keyof typeof WIDGETS;

/** What every widget asks of the host: no network, and a visible border so it reads as a card. */
const UI_META = { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } };

export function registerWidgetResources(server: McpServer): void {
  for (const [key, widget] of Object.entries(WIDGETS)) {
    registerAppResource(
      server,
      key,
      widget.uri,
      { title: widget.title, description: widget.description, mimeType: RESOURCE_MIME_TYPE, _meta: UI_META },
      async () => ({
        contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: WIDGET_HTML[widget.file], _meta: UI_META }],
      }),
    );
  }
}
