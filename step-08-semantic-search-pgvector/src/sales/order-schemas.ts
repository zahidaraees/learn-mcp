// Zod schemas for the step 06 tools: list_orders, get_order, list_customers,
// list_products, get_sales_summary and create_order.
//
// Like schemas.ts: inputs are strict objects, so an unknown key (an org_id or
// user_id the model made up) is refused, because the company and user always
// come from the verified token. Every schema is a z.object, as SDK v2 expects.
// The descriptions are written for the model.
import { z } from "zod";

const IsoDate = z.iso.date().describe("A date as YYYY-MM-DD, such as 2025-03-31.");
const Id = (what: string) => z.number().int().positive().max(Number.MAX_SAFE_INTEGER).describe(`The ${what}'s ID.`);
const Money = z.number().describe("An amount in Pakistani rupees (PKR).");

const PageLimit = z
  .number()
  .int()
  .min(1, "limit must be at least 1")
  .max(50, "limit must be 50 or fewer")
  .default(20)
  .describe("How many rows to return on this page, from 1 to 50. Defaults to 20.");

const Cursor = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe("Leave it out for the first page. For the next page, pass the nextCursor from the previous result, unchanged, with the same filters.");

const NextCursor = z
  .string()
  .nullable()
  .describe("Pass this as cursor to get the next page, with the same filters. null means this is the last page.");

const Search = z
  .string()
  .trim()
  .min(1, "search must not be empty")
  .max(80, "search must be 80 characters or fewer")
  .optional();

const fromBeforeTo = <T extends { from?: string | undefined; to?: string | undefined }>(input: T) =>
  !input.from || !input.to || input.from <= input.to;

// --- list_orders -------------------------------------------------------------------------

export const ListOrdersInput = z
  .strictObject({
    from: IsoDate.optional().describe("Only orders on or after this date (YYYY-MM-DD)."),
    to: IsoDate.optional().describe("Only orders on or before this date (YYYY-MM-DD)."),
    customerId: Id("customer").optional().describe("Only this customer's orders. Find IDs with list_customers."),
    productId: Id("product").optional().describe("Only orders that include this product. Find IDs with list_products."),
    limit: PageLimit,
    cursor: Cursor,
  })
  .refine(fromBeforeTo, { message: "from must be on or before to.", path: ["from"] });
export type ListOrdersInput = z.infer<typeof ListOrdersInput>;

export const OrderSummary = z.object({
  orderId: z.number().int(),
  orderRef: z.string().describe("The order number people use, such as SO-2025-0042."),
  orderDate: z.string().describe("The date of the sale, YYYY-MM-DD."),
  customer: z.object({ customerId: z.number().int(), name: z.string(), city: z.string() }),
  itemCount: z.number().int().describe("How many different products are on the order."),
  total: Money.describe("The order's total in PKR: quantity times the price charged, summed over its lines."),
});

export const ListOrdersOutput = z.object({
  orders: z.array(OrderSummary).describe("One page of orders, newest first."),
  nextCursor: NextCursor,
  matching: z
    .object({ orders: z.number().int(), revenue: Money })
    .describe("How many orders match the filters in all, across every page, and their combined value."),
  filters: z.object({
    from: z.string().nullable(),
    to: z.string().nullable(),
    customerId: z.number().int().nullable(),
    productId: z.number().int().nullable(),
  }),
});
export type ListOrdersOutput = z.infer<typeof ListOrdersOutput>;

// --- get_order ---------------------------------------------------------------------------

export const GetOrderInput = z.strictObject({
  orderRef: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9-]{1,40}$/, "orderRef is an order number such as SO-2025-0042.")
    .describe("The order number, such as SO-2025-0042, as list_orders shows it."),
});

export const OrderLine = z.object({
  productId: z.number().int(),
  sku: z.string(),
  name: z.string(),
  quantity: z.number().int(),
  unitPrice: Money.describe("The price charged per unit on the day of sale (PKR)."),
  lineTotal: Money,
});

export const OrderDetail = z.object({
  orderId: z.number().int(),
  orderRef: z.string(),
  orderDate: z.string(),
  customer: z.object({ customerId: z.number().int(), name: z.string(), email: z.string(), city: z.string() }),
  items: z.array(OrderLine),
  total: Money,
  recordedAt: z.string().nullable().describe("When the order was recorded through create_order (ISO 8601), or null for imported history."),
});
export type OrderDetail = z.infer<typeof OrderDetail>;

export const GetOrderOutput = z.object({ order: OrderDetail });

// --- list_customers / list_products ---------------------------------------------------------

export const ListCustomersInput = z.strictObject({
  search: Search.describe("Only customers whose name, email or city contains this text (not case-sensitive)."),
  limit: PageLimit,
  cursor: Cursor,
});
export type ListCustomersInput = z.infer<typeof ListCustomersInput>;

export const ListCustomersOutput = z.object({
  customers: z.array(z.object({ customerId: z.number().int(), name: z.string(), email: z.string(), city: z.string() })),
  nextCursor: NextCursor,
});
export type ListCustomersOutput = z.infer<typeof ListCustomersOutput>;

export const ListProductsInput = z.strictObject({
  search: Search.describe("Only products whose name, SKU or category contains this text (not case-sensitive)."),
  limit: PageLimit,
  cursor: Cursor,
});
export type ListProductsInput = z.infer<typeof ListProductsInput>;

export const ListProductsOutput = z.object({
  products: z.array(
    z.object({
      productId: z.number().int(),
      sku: z.string(),
      name: z.string(),
      category: z.string(),
      listPrice: Money.describe("Today's catalog price (PKR). create_order charges this price."),
    }),
  ),
  nextCursor: NextCursor,
});
export type ListProductsOutput = z.infer<typeof ListProductsOutput>;

// --- get_sales_summary -------------------------------------------------------------------------

export const SUMMARY_GROUPS = ["month", "product", "customer", "category"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

export const GetSalesSummaryInput = z
  .strictObject({
    groupBy: z
      .enum(SUMMARY_GROUPS)
      .describe(
        "How to group the totals: month (in date order), product, customer or category (each ranked by revenue, highest first).",
      ),
    from: IsoDate.optional().describe("The first day to include. Leave it out to start at the company's first sale."),
    to: IsoDate.optional().describe("The last day to include. Leave it out to end at the company's latest sale."),
    top: z
      .number()
      .int()
      .min(1, "top must be at least 1")
      .max(24, "top must be 24 or fewer")
      .default(12)
      .describe(
        "How many groups to return, from 1 to 24 (default 12). For product, customer and category these are the highest " +
          "by revenue; for month, the latest months. Everything else is added up in others.",
      ),
  })
  .refine(fromBeforeTo, { message: "from must be on or before to.", path: ["from"] });
export type GetSalesSummaryInput = z.infer<typeof GetSalesSummaryInput>;

export const GetSalesSummaryOutput = z.object({
  groupBy: z.enum(SUMMARY_GROUPS),
  period: z.object({ from: z.string(), to: z.string() }).nullable().describe("The dates covered, or null if the company has no sales."),
  currency: z.literal("PKR"),
  groups: z.array(
    z.object({
      key: z.string().describe("The month (YYYY-MM) or the product, customer or category ID."),
      label: z.string(),
      orders: z.number().int().describe("Orders that include this group."),
      units: z.number().int(),
      revenue: Money,
    }),
  ),
  others: z
    .object({ groups: z.number().int(), units: z.number().int(), revenue: Money })
    .nullable()
    .describe("Everything outside the returned groups, added up; null when nothing was left out."),
  totals: z.object({ orders: z.number().int(), units: z.number().int(), revenue: Money, averageOrderValue: Money }),
});
export type GetSalesSummaryOutput = z.infer<typeof GetSalesSummaryOutput>;

// --- create_order -----------------------------------------------------------------------------

/** Today's date in UTC as YYYY-MM-DD. */
export const todayUtc = (): string => new Date().toISOString().slice(0, 10);

export const CreateOrderInput = z
  .strictObject({
    customerId: Id("customer").describe("Who is buying. Find the ID with list_customers."),
    items: z
      .array(
        z.strictObject({
          productId: Id("product").describe("What is sold. Find the ID with list_products."),
          quantity: z
            .number()
            .int("quantity must be a whole number")
            .min(1, "quantity must be at least 1")
            .max(10_000, "quantity must be 10,000 or fewer")
            .describe("How many units, from 1 to 10,000."),
        }),
      )
      .min(1, "An order needs at least one item.")
      .max(50, "An order can have at most 50 items.")
      .refine((items) => new Set(items.map((i) => i.productId)).size === items.length, {
        message: "Each product may appear only once; add the quantities together instead.",
      })
      .describe("The order lines, 1 to 50, each product once. Prices are not sent: today's list price is charged."),
    orderDate: IsoDate.optional().describe("The date of the sale, YYYY-MM-DD. Defaults to today (UTC). It can't be in the future."),
    idempotencyKey: z
      .string()
      .regex(/^[A-Za-z0-9_-]{8,64}$/, "idempotencyKey must be 8 to 64 letters, digits, - or _.")
      .optional()
      .describe(
        "Optional. A unique key for this order, such as a random ID you make up. If you call again with the same key " +
          "(for example after a timeout), you get the order already recorded instead of a duplicate.",
      ),
  })
  .refine((input) => !input.orderDate || (input.orderDate >= "2000-01-01" && input.orderDate <= todayUtc()), {
    message: "orderDate must be between 2000-01-01 and today (UTC).",
    path: ["orderDate"],
  });
export type CreateOrderInput = z.infer<typeof CreateOrderInput>;

export const CreateOrderOutput = z.object({
  order: OrderDetail,
  created: z.boolean().describe("true if this call recorded the order; false if idempotencyKey matched an order recorded earlier."),
});
export type CreateOrderOutput = z.infer<typeof CreateOrderOutput>;
