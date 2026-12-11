-- 0010: which database each company lives in, and each company's own settings (step 07).
--
-- tenants: one row per company that is NOT on the default shared tier. The
-- tenant router (src/tenant/router.ts) reads it for the caller's company at the
-- start of each request that touches business data. No row means "shared".
-- Only the owner writes it (npm run db:tenant:set-tier); the Worker may only read.
-- This table matters in the SHARED database. Dedicated databases get it too,
-- because every tenant database runs the same migrations, but it stays empty there.
--
-- company_settings: one row per company, read by get_company_settings and written
-- by the admin-only update_company_settings. It lives wherever the company's data
-- lives (shared or dedicated), so it goes through the tenant router like every
-- other business table. A company with no row uses the defaults in
-- src/company/settings.ts.
--
-- Both tables carry org_id and get the same row-level security as 0009:
-- ENABLE + FORCE, and one policy comparing org_id with the company set for the
-- transaction. 0009 found its tables from the catalog when it ran; these tables
-- are newer, so they are listed here by name. test/rls-config.test.ts checks
-- every org_id table on every run, so a table without a policy fails the tests.

CREATE TABLE public.tenants (
  org_id           text        PRIMARY KEY CHECK (org_id <> ''),
  tier             text        NOT NULL CHECK (tier IN ('shared', 'dedicated')),
  -- The Worker's Hyperdrive binding for a dedicated company, such as HYPERDRIVE_ENTERPRISE.
  database_binding text        CHECK (database_binding ~ '^HYPERDRIVE_[A-Z0-9_]{1,64}$'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- A dedicated company must name its binding; a shared one must not.
  CONSTRAINT tenants_binding_matches_tier CHECK ((tier = 'dedicated') = (database_binding IS NOT NULL))
);

CREATE TABLE public.company_settings (
  org_id                  text          PRIMARY KEY CHECK (org_id <> ''),
  currency                char(3)       NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month smallint      NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- Orders at or above this total count as large in this company's reports.
  sales_threshold         numeric(14,2) NOT NULL CHECK (sales_threshold >= 0),
  updated_at              timestamptz   NOT NULL DEFAULT now(),
  -- The Better Auth user ID of the admin who last changed them (an audit trail, not a foreign key: users live in D1).
  updated_by              text          NOT NULL
);

-- --- row-level security, exactly as in 0009 -------------------------------------------------

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.tenants AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_settings AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- --- the connector's rights (least privilege, as in 0008) ----------------------------------

-- The router reads the caller's own tier. Changing a tier is an operator's job, never the Worker's.
GRANT SELECT ON public.tenants TO step06_app;
-- Settings are read and upserted (INSERT ... ON CONFLICT DO UPDATE needs all three). Never deleted.
GRANT SELECT, INSERT, UPDATE ON public.company_settings TO step06_app;

-- Row-level security doesn't apply to TRUNCATE, so nobody gets it (as in 0008).
REVOKE TRUNCATE ON public.tenants, public.company_settings FROM PUBLIC, step06_app, CURRENT_USER;
