-- 0008: exactly the rights the Worker needs, and none of the rights that could undo the guard.
--
-- step06_app may:
-- - read the five business tables and the old spreadsheet (the read tools);
-- - insert orders and order lines (create_order), and take the next order ID.
-- It may NOT update, delete or truncate anything, change the schema, read the
-- migration log, or run functions it wasn't given.
--
-- TRUNCATE is revoked from everyone, the owner included: row-level security
-- doesn't apply to TRUNCATE, so one TRUNCATE would empty every company's rows.
-- (The owner could grant it back to itself; the point is that no script or tool
-- ever has it by accident.)

-- --- the connector's rights ---------------------------------------------------------

GRANT USAGE ON SCHEMA public, staging TO step06_app;

GRANT SELECT ON public.categories, public.customers, public.products, public.orders, public.order_items TO step06_app;
GRANT SELECT ON staging.flat_sales TO step06_app;

GRANT INSERT ON public.orders, public.order_items TO step06_app;
-- create_order takes the next order ID first, to build the order number from it.
GRANT USAGE ON SEQUENCE public.orders_order_id_seq TO step06_app;

-- --- what nobody gets ----------------------------------------------------------------

REVOKE ALL ON public.schema_migrations FROM PUBLIC;

DO $$
DECLARE
  t regclass;
BEGIN
  FOR t IN
    SELECT c.oid::regclass
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'staging')
  LOOP
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, step06_app, CURRENT_USER', t);
  END LOOP;
END
$$;

-- No one but the owner may create objects in public (Postgres 15+ already does
-- this; saying it again costs nothing and protects older branches).
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA staging FROM PUBLIC;

-- Functions are executable by PUBLIC by default. A SECURITY DEFINER function runs
-- with its owner's rights and could read past the policies, so the connector gets
-- no function it wasn't granted by name. (There are none today.)
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public, staging FROM PUBLIC;

-- And the same for anything the owner creates later.
ALTER DEFAULT PRIVILEGES IN SCHEMA public, staging REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public, staging REVOKE ALL ON TABLES FROM PUBLIC;

-- --- the step 05 reader ----------------------------------------------------------------
-- This branch was made from step-05, so it still has step05_reader and its grants.
-- Step 06 doesn't use it. Revoking here changes this branch only; step-05 keeps
-- working while it is graded. Delete the role in the Neon console for this branch
-- once the migration has run.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'step05_reader') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA public, staging FROM step05_reader;
    REVOKE USAGE ON SCHEMA public, staging FROM step05_reader;
    RAISE NOTICE 'Revoked step05_reader''s rights on this branch. Delete the role in the Neon console.';
  END IF;
END
$$;
