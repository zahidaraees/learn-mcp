-- 0009: row-level security on every business table (book lessons 19.8 and 19.9).
--
-- Every table that has an org_id column, in public and staging, gets:
-- - ENABLE ROW LEVEL SECURITY: the policies apply;
-- - FORCE ROW LEVEL SECURITY: they apply to the table's owner too, so no role
--   we connect as skips them by accident (a role with BYPASSRLS still would,
--   which is why the connector has NOBYPASSRLS; see 0007);
-- - one policy for ALL commands and ALL roles:
--     USING      decides which rows a query may see, update or delete;
--     WITH CHECK decides which rows a query may write.
--   Both compare org_id with the company set for THIS transaction by
--   set_config('app.tenant_id', $1, true) (src/db/tenant.ts).
--
-- Failing closed: current_setting('app.tenant_id', true) returns NULL when no
-- company was ever set on the connection (the `true` means "missing is fine,
-- don't raise an error"), and an empty string on a pooled connection where an
-- earlier transaction set it and ended. org_id is never NULL or empty, so in
-- both cases the comparison is never true: a query that forgot to set the
-- company sees no rows and can write none.
--
-- The tables are found from the catalog, not typed by hand, so a table added in
-- the same list later can't be missed here. test/rls-config.test.ts checks every
-- org_id table again on every test run, so a table added by a LATER migration
-- without a policy fails the tests.
--
-- From now on, anything that reads or writes business rows (seed scripts and
-- later migrations included) must set the company first, the same way.

DO $$
DECLARE
  t regclass;
BEGIN
  FOR t IN
    SELECT c.oid::regclass
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
    WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'staging')
    ORDER BY 1
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s AS PERMISSIVE FOR ALL TO PUBLIC '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
    RAISE NOTICE 'Row-level security forced on %', t;
  END LOOP;
END
$$;
