// Writes db/migrations/0001_staging_flat_sales.sql: the messy spreadsheet of
// one year of Stockroom demo sales (calendar year 2025) that the rest of the
// migrations normalize.
//
//   npm run db:generate-flat-sales
//
// The output is committed, so you never need to run this unless you want to
// change the sample data. A seeded random generator makes it deterministic:
// the same script always writes the same file, so the migration's checksum
// never changes by accident. Never re-run it after the migration has been
// applied anywhere: an applied migration must not change (book lesson 19.6).
//
// The spreadsheet has the problems real ones have, on purpose:
// - every row repeats the customer's name, email and city and the product's
//   name, category and price (the cause of update, insert and delete anomalies);
// - one customer moved from Lahore to Karachi, and only some of their later
//   rows were updated, so they appear with two cities;
// - two products changed price on 1 July, so the same product has two prices;
// - a few early rows spell the "Stationery" category as "Stationary";
// - a few rows put several products in one cell ("Stapler; Staples Box"),
//   with matching lists in the category, price and quantity cells.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

// mulberry32: a tiny seeded random generator, so the data is the same every run.
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const random = rng(20250105);
const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
const between = (min: number, max: number): number => min + Math.floor(random() * (max - min + 1));

interface Product {
  name: string;
  category: string;
  price: number; // PKR, until 30 June 2025
  julyPrice?: number; // the new catalog price from 1 July 2025
}

const PRODUCTS: Product[] = [
  { name: "A4 Copy Paper (500 sheets)", category: "Stationery", price: 1450, julyPrice: 1600 },
  { name: "Ballpoint Pens (box of 50)", category: "Stationery", price: 900 },
  { name: "Stapler", category: "Stationery", price: 850 },
  { name: "Staples Box", category: "Stationery", price: 220 },
  { name: "Lever Arch File", category: "Stationery", price: 480 },
  { name: "Whiteboard Markers (set of 4)", category: "Stationery", price: 640 },
  { name: "Packing Tape 48mm", category: "Packaging", price: 180 },
  { name: "Corrugated Box Medium", category: "Packaging", price: 95 },
  { name: "Bubble Wrap Roll 50m", category: "Packaging", price: 2400 },
  { name: "Stretch Film 18in", category: "Packaging", price: 1650, julyPrice: 1890 },
  { name: "Shipping Labels (roll of 500)", category: "Packaging", price: 1100 },
  { name: "Floor Cleaner 5L", category: "Cleaning Supplies", price: 1350 },
  { name: "Hand Wash 500ml", category: "Cleaning Supplies", price: 320 },
  { name: "Microfibre Cloths (pack of 10)", category: "Cleaning Supplies", price: 760 },
  { name: "Garbage Bags Large (pack of 30)", category: "Cleaning Supplies", price: 540 },
  { name: "Green Tea (100 bags)", category: "Beverages", price: 1150 },
  { name: "Instant Coffee 200g", category: "Beverages", price: 1950 },
  { name: "Mineral Water 1.5L (case of 6)", category: "Beverages", price: 600 },
  { name: "Tea Whitener 1kg", category: "Beverages", price: 1480 },
  { name: "Assorted Biscuits (carton)", category: "Snacks", price: 2200 },
  { name: "Salted Nuts 500g", category: "Snacks", price: 1700 },
  { name: "USB Flash Drive 64GB", category: "Office Electronics", price: 1800 },
  { name: "Wireless Mouse", category: "Office Electronics", price: 2300 },
  { name: "Calculator 12-digit", category: "Office Electronics", price: 1250 },
  // Sold exactly once all year: deleting that one order line would erase the
  // only record that Stockroom sells it (the delete anomaly).
  { name: "Label Printer", category: "Office Electronics", price: 18500 },
];
const RARE_PRODUCT = "Label Printer";

interface Customer {
  name: string;
  email: string;
  city: string;
  /** How often this customer orders, relative to others. */
  weight: number;
  /** The first month (1 to 12) they can order, so new customers arrive through the year. */
  firstMonth: number;
}

const CUSTOMER_NAMES: Array<[string, string]> = [
  ["Ayesha Traders", "Lahore"],
  ["Bilal General Store", "Karachi"],
  ["Crescent Distributors", "Faisalabad"],
  ["Daewoo Office Mart", "Islamabad"],
  ["Ehsan Wholesale", "Multan"],
  ["Faran Packaging House", "Karachi"],
  ["Ghani Brothers", "Peshawar"],
  ["Hamza Stationers", "Rawalpindi"],
  ["Indus Retail Co.", "Hyderabad"],
  ["Jinnah Super Store", "Quetta"],
  ["Khyber Cash & Carry", "Peshawar"],
  ["Lucky Mart", "Lahore"],
  ["Mehran Supplies", "Karachi"],
  ["Noor Departmental Store", "Islamabad"],
  ["Orient Office Solutions", "Lahore"],
  ["Pak Pantry", "Karachi"],
  ["Qasim & Sons", "Sialkot"],
  ["Ravi Distributors", "Lahore"],
  ["Sadiq Mini Mart", "Gujranwala"],
  ["Taj Traders", "Multan"],
  ["Umer Enterprises", "Faisalabad"],
  ["Viqar Corporate Supplies", "Islamabad"],
  ["Wahid Kiryana", "Bahawalpur"],
  ["Xpress Packers", "Karachi"],
  ["Yasir Bookshop", "Rawalpindi"],
  ["Zam Zam Store", "Quetta"],
  ["Al-Falah Mart", "Lahore"],
  ["Barkat Wholesale", "Sargodha"],
  ["City Office Hub", "Karachi"],
  ["Dua Grocers", "Islamabad"],
  ["Evergreen Cleaners", "Lahore"],
  ["Fresh Basket", "Karachi"],
  ["Gulberg Gift Shop", "Lahore"],
  ["Hilltop Cafe", "Murree"],
  ["Iqbal Medical Store", "Sialkot"],
  ["Jamal Hardware", "Faisalabad"],
  ["Kohinoor Textiles Office", "Faisalabad"],
  ["Liberty Book Depot", "Lahore"],
  ["Model Town Mart", "Lahore"],
  ["Nishat Canteen", "Multan"],
];

// The customer who moved from Lahore to Karachi in September.
const MOVER = "Ayesha Traders";
const MOVE_DATE = "2025-09-01";

const customers: Customer[] = CUSTOMER_NAMES.map(([name, city], index) => ({
  name,
  city,
  email: `${name.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, ".").replace(/^\.|\.$/g, "")}@example.com`,
  // A few big, regular customers and a long tail of occasional ones.
  weight: index < 6 ? 6 : index < 16 ? 3 : 1,
  // Most customers exist from January; some arrive later in the year.
  firstMonth: index < 24 ? 1 : between(2, 11),
}));
// Make sure the mover is a regular customer with orders both before and after the move.
customers[0]!.firstMonth = 1;

interface Line {
  product: Product;
  quantity: number;
  unitPrice: number;
  categoryText: string;
}
interface Order {
  ref: string;
  date: string;
  customer: Customer;
  city: string;
  lines: Line[];
}

function priceOn(product: Product, date: string): number {
  return product.julyPrice && date >= "2025-07-01" ? product.julyPrice : product.price;
}

// Build about 300 orders across 2025, a little busier towards the end of the year.
const orders: Order[] = [];
const totalWeight = customers.reduce((sum, c) => sum + c.weight, 0);
for (let month = 1; month <= 12; month += 1) {
  const count = 20 + Math.floor(month / 2) + between(0, 4);
  const daysInMonth = new Date(Date.UTC(2025, month, 0)).getUTCDate();
  for (let i = 0; i < count; i += 1) {
    // Pick a customer by weight, among those who have started buying.
    let customer: Customer;
    do {
      let roll = random() * totalWeight;
      customer = customers.find((c) => (roll -= c.weight) < 0) ?? customers[customers.length - 1]!;
    } while (customer.firstMonth > month);

    const date = `2025-${String(month).padStart(2, "0")}-${String(between(1, daysInMonth)).padStart(2, "0")}`;
    const lineCount = between(1, 4);
    const used = new Set<string>();
    const lines: Line[] = [];
    while (lines.length < lineCount) {
      const product = pick(PRODUCTS);
      // The rare product is placed exactly once, below.
      if (product.name === RARE_PRODUCT || used.has(product.name)) continue;
      used.add(product.name);
      lines.push({
        product,
        quantity: product.price > 1500 ? between(1, 6) : between(2, 40),
        unitPrice: priceOn(product, date),
        categoryText: product.category,
      });
    }

    // The mover: after the move, only some orders were typed with the new city.
    let city = customer.city;
    if (customer.name === MOVER && date >= MOVE_DATE) city = random() < 0.5 ? "Karachi" : "Lahore";

    orders.push({ ref: "", date, customer, city, lines });
  }
}

// Sort by date, then number the orders in date order: SO-2025-0001, ...
orders.sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? -1 : 1));
orders.forEach((order, index) => {
  order.ref = `SO-2025-${String(index + 1).padStart(4, "0")}`;
});

// The mover's last order must show the new city, so "the latest city" is Karachi.
const moverOrders = orders.filter((o) => o.customer.name === MOVER);
const lastMoverOrder = moverOrders[moverOrders.length - 1]!;
if (lastMoverOrder.date < MOVE_DATE) throw new Error("The mover needs an order after the move date.");
lastMoverOrder.city = "Karachi";
// And at least one order after the move still shows the old city.
const staleAfterMove = moverOrders.filter((o) => o.date >= MOVE_DATE);
if (!staleAfterMove.some((o) => o.city === "Lahore")) staleAfterMove[0]!.city = "Lahore";

// The rare product: one line, in one mid-year order.
const rareOrder = orders[Math.floor(orders.length / 2)]!;
const rare = PRODUCTS.find((p) => p.name === RARE_PRODUCT)!;
rareOrder.lines.push({ product: rare, quantity: 1, unitPrice: rare.price, categoryText: rare.category });

// The misspelling: the first five Stationery lines of the year say "Stationary".
let typos = 0;
for (const order of orders) {
  for (const line of order.lines) {
    if (typos < 5 && line.product.category === "Stationery") {
      line.categoryText = "Stationary";
      typos += 1;
    }
  }
}

// Multi-value cells: eight orders with two or more lines were typed as ONE
// spreadsheet row, with "; " between the values in each cell.
const multiValueRefs = new Set(
  orders
    .filter((o) => o.lines.length >= 2)
    .filter((_, index) => index % 17 === 3)
    .slice(0, 8)
    .map((o) => o.ref),
);
if (multiValueRefs.size < 8) throw new Error("Not enough multi-line orders for the multi-value rows.");

// --- Write the SQL -----------------------------------------------------------------

const quote = (value: string): string => `'${value.replace(/'/g, "''")}'`;
const rows: string[] = [];
for (const order of orders) {
  const common = [quote(order.ref), quote(order.date), quote(order.customer.name), quote(order.customer.email), quote(order.city)];
  if (multiValueRefs.has(order.ref)) {
    const join = (values: Array<string | number>) => quote(values.join("; "));
    rows.push(
      `  (${[
        ...common,
        join(order.lines.map((l) => l.product.name)),
        join(order.lines.map((l) => l.categoryText)),
        join(order.lines.map((l) => l.unitPrice.toFixed(2))),
        join(order.lines.map((l) => l.quantity)),
      ].join(", ")})`,
    );
  } else {
    for (const line of order.lines) {
      rows.push(
        `  (${[
          ...common,
          quote(line.product.name),
          quote(line.categoryText),
          quote(line.unitPrice.toFixed(2)),
          quote(String(line.quantity)),
        ].join(", ")})`,
      );
    }
  }
}

const lineCount = orders.reduce((sum, o) => sum + o.lines.length, 0);
const sql = `-- 0001: the flat sales spreadsheet, loaded as it arrived.
--
-- GENERATED by scripts/generate-flat-sales.ts. Don't edit by hand, and never
-- regenerate it once this migration has been applied: an applied migration
-- must stay exactly as it was (the runner checks a checksum of every file).
--
-- One row per order line, as the client exported it: the customer's name,
-- email and city and the product's name, category and price are repeated on
-- every row. A few rows hold several products in one cell, separated by "; ".
-- Every cell is text, because that is what a spreadsheet import gives you;
-- migration 0002 turns them into proper types.
--
-- ${orders.length} orders, ${lineCount} order lines, ${rows.length} spreadsheet rows,
-- ${customers.length} customers, ${PRODUCTS.length} products, all owned by the demo company.

CREATE SCHEMA IF NOT EXISTS staging;

COMMENT ON SCHEMA staging IS
  'Raw imports and the in-between tables of the 1NF, 2NF and 3NF walkthrough. Tools read only staging.flat_sales, to compare it with the normalized tables.';

CREATE TABLE staging.flat_sales (
  -- Every business row belongs to a company (the org_id from Better Auth in D1).
  org_id         text   NOT NULL,
  row_id         bigint GENERATED BY DEFAULT AS IDENTITY,
  order_ref      text   NOT NULL,
  order_date     text   NOT NULL,
  customer_name  text   NOT NULL,
  customer_email text   NOT NULL,
  customer_city  text   NOT NULL,
  product_names  text   NOT NULL,
  category       text   NOT NULL,
  unit_price     text   NOT NULL,
  quantity       text   NOT NULL,
  PRIMARY KEY (org_id, row_id)
);

COMMENT ON TABLE staging.flat_sales IS
  'The client''s spreadsheet as imported: one row per order line, customer and product details repeated on every row. Kept to show the anomalies normalization removes.';

-- The demo company owns the sample data. scripts/seed-company.ts copies it
-- into a real company, so a signed-in account has data to ask about.
INSERT INTO staging.flat_sales
  (org_id, order_ref, order_date, customer_name, customer_email, customer_city, product_names, category, unit_price, quantity)
SELECT 'demo', v.* FROM (VALUES
${rows.join(",\n")}
) AS v(order_ref, order_date, customer_name, customer_email, customer_city, product_names, category, unit_price, quantity);
`;

const target = join(import.meta.dirname, "..", "db", "migrations", "0001_staging_flat_sales.sql");
writeFileSync(target, sql);
console.log(`Wrote ${target}: ${orders.length} orders, ${lineCount} lines, ${rows.length} rows.`);
