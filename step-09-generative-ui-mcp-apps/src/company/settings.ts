// Each company's own settings (book lesson 19.11): currency, the month its
// fiscal year starts and the order total it counts as a large sale.
//
// Source of truth: the company_settings table (migration 0010), reached through
// the tenant router, so a dedicated company's settings live in its own database.
// Cache: Workers KV under tenantKey(ctx, "settings"), that is org:<orgId>:settings,
// so two companies can never share an entry (practice question 3). An update
// deletes the cached entry; the next read fills it again from Neon.
//
// KV is eventually consistent: another location may serve the old value for up
// to about a minute after an update (and at most CACHE_TTL_SECONDS). That is fine
// for settings; it would not be for balances or permissions, which is why roles
// are read from D1 on every request instead.
import { z } from "zod";
import { tenantKey } from "../tenant/keys";
import type { TenantData } from "../tenant/router";

export const CACHE_TTL_SECONDS = 300;

/** What a company uses until an admin changes it. Stockroom's first customers are in Pakistan. */
export const DEFAULT_SETTINGS = { currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 100_000 } as const;

const Currency = z
  .string()
  .regex(/^[A-Z]{3}$/, "currency must be a three-letter ISO 4217 code in capitals, such as PKR or USD")
  .describe("The company's currency, as a three-letter ISO 4217 code in capitals, such as PKR, USD or AED.");
const FiscalYearStartMonth = z
  .number()
  .int()
  .min(1, "fiscalYearStartMonth must be from 1 to 12")
  .max(12, "fiscalYearStartMonth must be from 1 to 12")
  .describe("The month the company's fiscal year starts, from 1 (January) to 12 (December). Pakistan's starts in July (7).");
const SalesThreshold = z
  .number()
  .min(0, "salesThreshold can't be negative")
  .max(1_000_000_000, "salesThreshold must be at most 1,000,000,000")
  .describe("The order total, in the company's currency, at or above which an order counts as a large sale.");

export const CompanySettings = z.object({
  currency: Currency,
  fiscalYearStartMonth: FiscalYearStartMonth,
  salesThreshold: SalesThreshold,
  updatedAt: z.string().nullable().describe("When an admin last changed the settings (ISO 8601, UTC), or null if they are the defaults."),
});
export type CompanySettings = z.infer<typeof CompanySettings>;

export const GetCompanySettingsInput = z.strictObject({});

export const GetCompanySettingsOutput = z.object({
  settings: CompanySettings,
  isDefault: z.boolean().describe("True when no admin has changed the settings yet, so these are the defaults."),
});

// No company or user ID: the company is always the caller's own. strictObject refuses any extra argument.
export const UpdateCompanySettingsInput = z.strictObject({
  currency: Currency.optional(),
  fiscalYearStartMonth: FiscalYearStartMonth.optional(),
  salesThreshold: SalesThreshold.optional(),
});
export type UpdateCompanySettingsInput = z.infer<typeof UpdateCompanySettingsInput>;

export const UpdateCompanySettingsOutput = z.object({
  settings: CompanySettings,
  changed: z.array(z.enum(["currency", "fiscalYearStartMonth", "salesThreshold"])).describe("Which settings this call changed."),
});

interface SettingsRow extends Record<string, unknown> {
  currency: string;
  fiscal_year_start_month: number;
  sales_threshold: number;
  updated_at: string;
}

function fromRow(row: SettingsRow): CompanySettings {
  return {
    currency: row.currency.trim(),
    fiscalYearStartMonth: Number(row.fiscal_year_start_month),
    salesThreshold: Number(row.sales_threshold),
    updatedAt: row.updated_at,
  };
}

const defaults = (): CompanySettings => ({ ...DEFAULT_SETTINGS, updatedAt: null });

const SELECT_SETTINGS =
  "SELECT currency, fiscal_year_start_month, sales_threshold, updated_at FROM company_settings WHERE org_id = $1";

/**
 * The company's one settings row, or none. org_id is the primary key, so a
 * second row can only mean the query lost its org_id filter: fail closed rather
 * than quietly return whichever company's row came first. (The planted-bug
 * check in TENANCY.md found that taking rows[0] hid a missing filter.)
 */
function onlyRow(rows: SettingsRow[]): SettingsRow | undefined {
  if (rows.length > 1) throw new Error("company_settings returned more than one row for one company: the org_id filter is missing.");
  return rows[0];
}

/** The caller's company's settings: from KV if cached, otherwise from Neon (then cached). */
export async function readSettings(
  data: TenantData,
  kv: KVNamespace | undefined,
  tenant: { orgId: string },
): Promise<{ settings: CompanySettings; isDefault: boolean; source: "cache" | "database" }> {
  const key = tenantKey(tenant, "settings");
  if (kv) {
    try {
      const cached = CompanySettings.safeParse(await kv.get(key, "json"));
      // A cached value that doesn't match the schema is ignored, not trusted.
      if (cached.success) return { settings: cached.data, isDefault: cached.data.updatedAt === null, source: "cache" };
    } catch {
      // The cache is an optimisation: if KV fails, read the database.
    }
  }

  const row = await data.run(async (db) => onlyRow((await db.query<SettingsRow>(SELECT_SETTINGS, [db.orgId])).rows));
  const settings = row ? fromRow(row) : defaults();
  if (kv) await kv.put(key, JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS }).catch(() => {});
  return { settings, isDefault: !row, source: "database" };
}

/**
 * Changes some of the caller's company's settings in one transaction, then
 * clears the cached copy. The caller's admin role is checked by the tool before
 * this runs; row-level security makes sure the row written is the caller's.
 */
export async function updateSettings(
  data: TenantData,
  kv: KVNamespace | undefined,
  tenant: { orgId: string; userId: string },
  changes: UpdateCompanySettingsInput,
): Promise<z.infer<typeof UpdateCompanySettingsOutput>> {
  const changed = (["currency", "fiscalYearStartMonth", "salesThreshold"] as const).filter((k) => changes[k] !== undefined);

  const settings = await data.run(
    async (db) => {
      // Lock the row (if there is one) so two admins' changes can't interleave.
      const current = onlyRow((await db.query<SettingsRow>(`${SELECT_SETTINGS} FOR UPDATE`, [db.orgId])).rows);
      const base = current ? fromRow(current) : defaults();
      const next = {
        currency: changes.currency ?? base.currency,
        fiscalYearStartMonth: changes.fiscalYearStartMonth ?? base.fiscalYearStartMonth,
        salesThreshold: changes.salesThreshold ?? base.salesThreshold,
      };
      const { rows } = await db.query<SettingsRow>(
        `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at, updated_by)
         VALUES ($1, $2, $3, $4, now(), $5)
         ON CONFLICT (org_id) DO UPDATE SET
           currency = EXCLUDED.currency,
           fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
           sales_threshold = EXCLUDED.sales_threshold,
           updated_at = EXCLUDED.updated_at,
           updated_by = EXCLUDED.updated_by
         RETURNING currency, fiscal_year_start_month, sales_threshold, updated_at`,
        [db.orgId, next.currency, next.fiscalYearStartMonth, next.salesThreshold, tenant.userId],
      );
      return fromRow(rows[0]!);
    },
    { mode: "write" },
  );

  // Clear the cache only after the commit, so the next read can't cache the old row.
  if (kv) await kv.delete(tenantKey(tenant, "settings")).catch(() => {});
  return { settings, changed };
}
