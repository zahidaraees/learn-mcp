-- 0007: the connector role the Worker uses, step06_app.
--
-- Two roles from now on (book lesson 19.10):
-- - neondb_owner owns the tables and runs migrations and seeds, from your machine only.
-- - step06_app is what the Worker connects as, through Hyperdrive. It can read
--   and write business rows (0008 grants exactly which), but it can't change the
--   schema, and it has NO BYPASSRLS, so row-level security (0009) always applies.
--
-- Why SQL and not the Neon console: a role made in the console or the API joins
-- neon_superuser and gets BYPASSRLS, which skips every policy. A role made here
-- with NOBYPASSRLS doesn't. test/rls-config.test.ts reads rolbypassrls and fails
-- if it is ever true.
--
-- No password here: migrations are committed. Set it once per branch with
--   npm run db:app-role-password
-- which prints the connection string for Hyperdrive (or .env) and saves nothing.
--
-- NOINHERIT: the role gets no rights from any role it might be added to later.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'step06_app') THEN
    CREATE ROLE step06_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
  ELSE
    -- The role already exists (for example on a branch made after this ran, or a
    -- test branch that is reset on every run). Change only what is wrong, so this
    -- works without rights the owner may lack (changing REPLICATION needs REPLICATION).
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'step06_app' AND (rolsuper OR rolreplication)) THEN
      RAISE EXCEPTION 'step06_app is a superuser or replication role. Drop it and run the migrations again.';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'step06_app' AND rolbypassrls) THEN
      ALTER ROLE step06_app NOBYPASSRLS;
    END IF;
    ALTER ROLE step06_app NOCREATEDB NOCREATEROLE NOINHERIT LOGIN;
  END IF;
END
$$;

-- A runaway query is cancelled after 5 seconds, whatever the Worker sets.
ALTER ROLE step06_app SET statement_timeout = '5s';
-- A transaction left open (a Worker stopped mid-call) is closed after 10 seconds.
ALTER ROLE step06_app SET idle_in_transaction_session_timeout = '10s';

COMMENT ON ROLE step06_app IS 'learn-mcp step 06 Worker connector: business rows only, no schema changes, no BYPASSRLS.';
