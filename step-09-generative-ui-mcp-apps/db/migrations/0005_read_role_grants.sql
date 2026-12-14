-- 0005: read-only access for the Worker.
--
-- Least privilege: the deployed Worker connects as a role that can only READ the
-- sales tables, so even a bug in a tool can't change or delete business data.
-- Only the migration script uses the owner's connection string.
--
-- Create the role once per Neon branch, by hand, in the Neon console (Roles,
-- then New role) or with neonctl. Its name must be step05_reader. Neon creates it
-- with a password you copy into the Worker's DATABASE_URL.
--
-- The guard: if the role doesn't exist (a local Postgres, or a branch where you
-- haven't created it yet), this migration does nothing and says so. Once you
-- create the role later, run the GRANT statements below by hand, or make a new
-- branch and apply all migrations again. (A finished migration never runs twice.)
-- NOTES.md has the exact commands.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'step05_reader') THEN
    GRANT USAGE ON SCHEMA public, staging TO step05_reader;
    -- Only the tables the tools read. Not the migration log, and not the
    -- in-between walkthrough tables in staging.
    GRANT SELECT ON public.categories, public.customers, public.products, public.orders, public.order_items
      TO step05_reader;
    GRANT SELECT ON staging.flat_sales TO step05_reader;
    RAISE NOTICE 'Granted read-only access to step05_reader.';
  ELSE
    RAISE NOTICE 'Role step05_reader does not exist, so no grants were made. Create it, then run the GRANTs in 0005 by hand.';
  END IF;
END
$$;
