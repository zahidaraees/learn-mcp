// The guard's configuration, read from the database catalog (book lessons 19.8 to 19.10).
//
// Every table is found from the catalog, not listed by hand: a table added by a
// later migration with an org_id column and no forced policy fails here, as does
// a policy whose USING or WITH CHECK doesn't compare org_id with the company set
// for the transaction (for example a planted WITH CHECK (true)).
import { describe, expect, it } from "vitest";
import { withOwnerDb } from "./db";

const APP = "step06_app";
// How Postgres prints the policy expression back (pg_policies.qual / with_check).
const TENANT_EXPR = "(org_id = current_setting('app.tenant_id'::text, true))";

/** Every ordinary table in public or staging with an org_id column: the business tables. */
async function businessTables(): Promise<string[]> {
  const { rows } = await withOwnerDb((db) =>
    db.query<{ name: string }>(
      `SELECT n.nspname || '.' || c.relname AS name
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
       WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'staging')
       ORDER BY 1`,
    ),
  );
  return rows.map((r) => r.name);
}

describe("row-level security is forced on every business table", () => {
  it("finds all fourteen business tables (step 08 added policy_documents and policy_passages)", async () => {
    expect(await businessTables()).toEqual([
      "public.categories",
      "public.company_settings",
      "public.customers",
      "public.order_items",
      "public.orders",
      "public.policy_documents",
      "public.policy_passages",
      "public.products",
      "public.tenants",
      "staging.flat_sales",
      "staging.lines_2nf",
      "staging.orders_2nf",
      "staging.products_2nf",
      "staging.sales_lines_1nf",
    ]);
  });

  it("has ENABLE and FORCE on each, so even the owner's queries are filtered (unless a role has BYPASSRLS)", async () => {
    const tables = await businessTables();
    const { rows } = await withOwnerDb((db) =>
      db.query<{ name: string; enabled: boolean; forced: boolean }>(
        `SELECT n.nspname || '.' || c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname || '.' || c.relname = ANY($1::text[])`,
        [tables],
      ),
    );
    expect(rows.length).toBe(14);
    for (const row of rows) expect({ table: row.name, enabled: row.enabled, forced: row.forced }).toEqual({ table: row.name, enabled: true, forced: true });
  });

  it("gives each a policy whose USING and WITH CHECK both compare org_id with the transaction's company, and no looser policy", async () => {
    const tables = await businessTables();
    const { rows } = await withOwnerDb((db) =>
      db.query<{ name: string; policyname: string; permissive: string; roles: string[]; cmd: string; qual: string | null; with_check: string | null }>(
        `SELECT schemaname || '.' || tablename AS name, policyname, permissive, roles::text[] AS roles, cmd, qual, with_check
         FROM pg_policies WHERE schemaname || '.' || tablename = ANY($1::text[])`,
        [tables],
      ),
    );
    for (const table of tables) {
      const policies = rows.filter((r) => r.name === table);
      expect(policies.length, `${table} has no policy`).toBeGreaterThan(0);
      // Policies for all commands and all roles, not only the connector, so a
      // script running as the owner is filtered the same way.
      expect(policies.some((p) => p.cmd === "ALL" && p.roles.includes("public")), table).toBe(true);
      for (const p of policies) {
        // Any permissive policy is OR-ed with the others, so every one must be tight.
        expect(p.qual, `${table}.${p.policyname} USING`).toBe(TENANT_EXPR);
        // A missing WITH CHECK falls back to USING, which is fine; a different one is not.
        if (p.cmd !== "SELECT" && p.cmd !== "DELETE") {
          expect(p.with_check ?? TENANT_EXPR, `${table}.${p.policyname} WITH CHECK`).toBe(TENANT_EXPR);
        }
      }
    }
  });
});

describe("the connector role can't undo the guard (book lesson 19.10)", () => {
  it("step06_app has no BYPASSRLS, isn't a superuser, and can't create roles or databases", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query("SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolcanlogin FROM pg_roles WHERE rolname = $1", [APP]),
    );
    expect(rows[0]).toEqual({
      rolbypassrls: false,
      rolsuper: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolreplication: false,
      rolcanlogin: true,
    });
  });

  it("isn't a member of any role, so it inherits nothing (on Neon, not neon_superuser)", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query("SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = $1", [APP]),
    );
    expect(rows).toEqual([]);
  });

  it("owns nothing and may not create anything in public or staging", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ owned: number; create_public: boolean; create_staging: boolean }>(
        `SELECT (SELECT count(*)::int FROM pg_class WHERE relowner = (SELECT oid FROM pg_roles WHERE rolname = $1)) AS owned,
                has_schema_privilege($1, 'public', 'CREATE') AS create_public,
                has_schema_privilege($1, 'staging', 'CREATE') AS create_staging`,
        [APP],
      ),
    );
    expect(rows[0]).toEqual({ owned: 0, create_public: false, create_staging: false });
  });

  it("has exactly the table rights the tools need: read the business tables, insert orders and lines, upsert settings, nothing else", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ name: string; sel: boolean; ins: boolean; upd: boolean; del: boolean; trunc: boolean }>(
        `SELECT n.nspname || '.' || c.relname AS name,
                has_table_privilege($1, c.oid, 'SELECT') AS sel, has_table_privilege($1, c.oid, 'INSERT') AS ins,
                has_table_privilege($1, c.oid, 'UPDATE') AS upd, has_table_privilege($1, c.oid, 'DELETE') AS del,
                has_table_privilege($1, c.oid, 'TRUNCATE') AS trunc
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r', 'p', 'v', 'm') AND n.nspname IN ('public', 'staging')
         ORDER BY 1`,
        [APP],
      ),
    );
    const readable = [
      "public.categories",
      "public.company_settings",
      "public.customers",
      "public.order_items",
      "public.orders",
      "public.policy_documents",
      "public.policy_passages",
      "public.products",
      "public.tenants",
      "staging.flat_sales",
    ];
    const writable = ["public.company_settings", "public.order_items", "public.orders", "public.policy_documents", "public.policy_passages"];
    // Step 07: settings are upserted (INSERT ... ON CONFLICT DO UPDATE). The tenants table is read-only to the Worker.
    // Step 08: add_policy_document bumps a document's version the same way.
    const updatable = ["public.company_settings", "public.policy_documents"];
    // Step 08: replacing a document deletes its old passages. Nothing else is ever deleted by the Worker.
    const deletable = ["public.policy_passages"];
    for (const row of rows) {
      expect(row, row.name).toEqual({
        name: row.name,
        sel: readable.includes(row.name),
        ins: writable.includes(row.name),
        upd: updatable.includes(row.name),
        del: deletable.includes(row.name),
        trunc: false,
      });
    }
  });

  it("leaves TRUNCATE to nobody, the owner included: row-level security doesn't apply to TRUNCATE", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ name: string }>(
        `SELECT n.nspname || '.' || c.relname AS name
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id'
         WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'staging')
           AND (has_table_privilege(current_user, c.oid, 'TRUNCATE') OR has_table_privilege($1, c.oid, 'TRUNCATE')
                OR has_table_privilege('public', c.oid, 'TRUNCATE'))`,
        [APP],
      ),
    );
    expect(rows).toEqual([]);
  });

  it("can run no SECURITY DEFINER function, which would read with its owner's rights", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query(
        `SELECT n.nspname || '.' || p.proname AS name
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND has_function_privilege($1, p.oid, 'EXECUTE')`,
        [APP],
      ),
    );
    expect(rows).toEqual([]);
  });

  it("can read no view that runs with its owner's rights, and no materialized view (neither applies the policies)", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query(
        `SELECT n.nspname || '.' || c.relname AS name, c.relkind
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('v', 'm') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND has_table_privilege($1, c.oid, 'SELECT')
           AND (c.relkind = 'm' OR NOT coalesce(c.reloptions @> ARRAY['security_invoker=true'], false))`,
        [APP],
      ),
    );
    expect(rows).toEqual([]);
  });

  it("may run the vector extension's functions (cosine distance behind <=>) and nothing SECURITY DEFINER among them", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ functions: number; executable: number; definer: number; cosine: boolean }>(
        `SELECT count(*)::int AS functions,
                count(*) FILTER (WHERE has_function_privilege($1, p.oid, 'EXECUTE'))::int AS executable,
                count(*) FILTER (WHERE p.prosecdef)::int AS definer,
                has_function_privilege($1, 'cosine_distance(vector, vector)', 'EXECUTE') AS cosine
         FROM pg_depend d
         JOIN pg_extension e ON e.oid = d.refobjid AND d.refclassid = 'pg_extension'::regclass
         JOIN pg_proc p ON p.oid = d.objid AND d.classid = 'pg_proc'::regclass
         WHERE e.extname = 'vector' AND d.deptype = 'e'`,
        [APP],
      ),
    );
    expect(rows[0]!.functions).toBeGreaterThan(0);
    expect(rows[0]).toMatchObject({ executable: rows[0]!.functions, definer: 0, cosine: true });
  });

  it("can't read the migration log", async () => {
    const { rows } = await withOwnerDb((db) => db.query("SELECT has_table_privilege($1, 'public.schema_migrations', 'SELECT') AS sel", [APP]));
    expect(rows[0]).toEqual({ sel: false });
  });
});
