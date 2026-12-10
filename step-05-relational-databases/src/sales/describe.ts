// describe_schema: the tables, columns, keys and links, read from Postgres's
// own catalog, so the answer always matches the live database (not what the
// migration files meant to create).
//
// Only the tables in TABLES can be described: the names are fixed here, never
// taken from the model. No sample rows are returned, so the result stays small
// enough for the model to reason about (practice question 9).
import type { ReadOnlyDb } from "../db/client";
import type { DescribeSchemaOutput, SchemaTable } from "./schemas";

/** Tool name -> the real, schema-qualified table. */
const TABLES: Record<SchemaTable, string> = {
  categories: "public.categories",
  customers: "public.customers",
  products: "public.products",
  orders: "public.orders",
  order_items: "public.order_items",
  flat_sales: "staging.flat_sales",
};
const QUALIFIED_TO_NAME = new Map(Object.entries(TABLES).map(([name, qualified]) => [qualified, name as SchemaTable]));

const ON_DELETE = { a: "no action", r: "restrict", c: "cascade", n: "set null", d: "set default" } as const;

interface ColumnRow extends Record<string, unknown> {
  table_name: string;
  table_comment: string | null;
  column_name: string;
  data_type: string;
  nullable: boolean;
  description: string | null;
}

interface ConstraintRow extends Record<string, unknown> {
  table_name: string;
  kind: "p" | "f" | "u" | "c";
  columns: string[];
  ref_table: string | null;
  ref_columns: string[] | null;
  on_delete: keyof typeof ON_DELETE;
  definition: string;
}

export async function describeSchema(db: ReadOnlyDb, orgId: string, only?: SchemaTable): Promise<DescribeSchemaOutput> {
  const names: SchemaTable[] = only ? [only] : (Object.keys(TABLES) as SchemaTable[]);
  const qualified = names.map((n) => TABLES[n]);

  const columns = await db.query<ColumnRow>(
    `SELECT n.nspname || '.' || c.relname AS table_name,
            obj_description(c.oid, 'pg_class') AS table_comment,
            a.attname::text AS column_name,
            format_type(a.atttypid, a.atttypmod) AS data_type,
            NOT a.attnotnull AS nullable,
            col_description(c.oid, a.attnum) AS description
     FROM pg_class AS c
     JOIN pg_namespace AS n ON n.oid = c.relnamespace
     JOIN pg_attribute AS a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE n.nspname || '.' || c.relname = ANY($1::text[])
     ORDER BY table_name, a.attnum`,
    [qualified],
  );

  // Primary keys (p), foreign keys (f), unique (u) and check (c) constraints,
  // with their columns in key order.
  const constraints = await db.query<ConstraintRow>(
    `SELECT n.nspname || '.' || c.relname AS table_name,
            con.contype::text AS kind,
            array(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
                  JOIN pg_attribute AS a ON a.attrelid = con.conrelid AND a.attnum = k.attnum ORDER BY k.ord) AS columns,
            CASE WHEN con.contype = 'f' THEN fn.nspname || '.' || fc.relname END AS ref_table,
            CASE WHEN con.contype = 'f' THEN
              array(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
                    JOIN pg_attribute AS a ON a.attrelid = con.confrelid AND a.attnum = k.attnum ORDER BY k.ord)
            END AS ref_columns,
            con.confdeltype::text AS on_delete,
            pg_get_constraintdef(con.oid) AS definition
     FROM pg_constraint AS con
     JOIN pg_class AS c ON c.oid = con.conrelid
     JOIN pg_namespace AS n ON n.oid = c.relnamespace
     LEFT JOIN pg_class AS fc ON fc.oid = con.confrelid
     LEFT JOIN pg_namespace AS fn ON fn.oid = fc.relnamespace
     WHERE n.nspname || '.' || c.relname = ANY($1::text[]) AND con.contype IN ('p', 'f', 'u', 'c')
     ORDER BY table_name, con.contype, con.conname`,
    [qualified],
  );

  // Row counts for the caller's company only. Fixed SQL, one count per table.
  const counts = await db.query<Record<SchemaTable, number>>(
    `SELECT (SELECT count(*) FROM public.categories  WHERE org_id = $1) AS categories,
            (SELECT count(*) FROM public.customers   WHERE org_id = $1) AS customers,
            (SELECT count(*) FROM public.products    WHERE org_id = $1) AS products,
            (SELECT count(*) FROM public.orders      WHERE org_id = $1) AS orders,
            (SELECT count(*) FROM public.order_items WHERE org_id = $1) AS order_items,
            (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1) AS flat_sales`,
    [orgId],
  );
  const rowCounts = counts.rows[0];

  const shortName = (qualifiedName: string): string => QUALIFIED_TO_NAME.get(qualifiedName) ?? qualifiedName;

  const tables = names.map((name) => {
    const qualifiedName = TABLES[name];
    const cols = columns.rows.filter((r) => r.table_name === qualifiedName);
    const cons = constraints.rows.filter((r) => r.table_name === qualifiedName);
    return {
      name,
      purpose: cols[0]?.table_comment ?? null,
      columns: cols.map((c) => ({ name: c.column_name, type: c.data_type, nullable: c.nullable, description: c.description })),
      primaryKey: cons.find((c) => c.kind === "p")?.columns ?? [],
      foreignKeys: cons
        .filter((c) => c.kind === "f")
        .map((c) => ({
          columns: c.columns,
          referencesTable: shortName(c.ref_table ?? ""),
          referencesColumns: c.ref_columns ?? [],
          onDelete: ON_DELETE[c.on_delete] ?? "no action",
        })),
      uniqueKeys: cons.filter((c) => c.kind === "u").map((c) => c.columns),
      checks: cons.filter((c) => c.kind === "c").map((c) => c.definition),
      rowCount: Number(rowCounts?.[name] ?? 0),
    };
  });

  const relationships = tables.flatMap((table) =>
    table.foreignKeys.map((fk) => ({ from: fk.referencesTable, to: table.name, kind: "one-to-many" as const, via: fk.columns })),
  );

  return { tables, relationships };
}
