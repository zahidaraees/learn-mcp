// Schemas for open_order_form (step 09), the one tool that exists only to open a widget.
// Like every tool, one Zod schema gives the TypeScript type, the runtime check and
// the JSON Schema the client sees. The widget imports these TYPES only.
import { z } from "zod";

const Search = z
  .string()
  .trim()
  .min(1, "search can't be empty")
  .max(100, "search must be 100 characters or fewer")
  .optional();

export const OpenOrderFormInput = z.strictObject({
  customerSearch: Search.describe("Optional. Start the customer list at customers whose name, email or city contains this text."),
  productSearch: Search.describe("Optional. Start the product list at products whose name, SKU or category contains this text."),
});
export type OpenOrderFormInput = z.infer<typeof OpenOrderFormInput>;

export const OpenOrderFormOutput = z.object({
  customers: z
    .array(z.object({ customerId: z.number().int(), name: z.string(), city: z.string() }))
    .describe("Up to 50 customers to choose from, in name order. The form can search for more."),
  products: z
    .array(z.object({ productId: z.number().int(), name: z.string(), sku: z.string(), listPrice: z.number() }))
    .describe("Up to 50 products with today's list price in PKR, in name order. The form can search for more."),
  today: z.string().describe("Today's date in UTC (YYYY-MM-DD), the default and latest date of sale."),
});
export type OpenOrderFormOutput = z.infer<typeof OpenOrderFormOutput>;
