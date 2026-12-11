// Copies the demo sales data into your own company, so your signed-in account
// sees data in Claude and ChatGPT.
//
//   npm run db:seed -- --org <your-organization-id>
//   npm run db:seed -- --org <organization-id> --database ENTERPRISE   (a dedicated company, step 07)
//
// Find your organization ID on the /account page of your running server, or with:
//   npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "SELECT id, name FROM organization"
// (use --local instead of --remote for the database npm run dev uses).
//
// It writes, so it uses MIGRATION_DATABASE_URL (the owner), like the migrations.
import pg from "pg";
import { seedCompany } from "../db/seed.ts";
import { loadMigrateEnv, tenantDatabase } from "./tenant-databases.ts";

loadMigrateEnv();

const orgFlag = process.argv.indexOf("--org");
const orgId = orgFlag >= 0 ? process.argv[orgFlag + 1] : undefined;
// Step 07: a dedicated company's data goes in ITS database (MIGRATION_DATABASE_URL_<NAME>).
const dbFlag = process.argv.indexOf("--database");
const databaseName = dbFlag >= 0 ? process.argv[dbFlag + 1] : undefined;
let url: string | undefined;
try {
  url = databaseName ? tenantDatabase(databaseName).url : process.env.MIGRATION_DATABASE_URL;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

if (!orgId) {
  console.error("Usage: npm run db:seed -- --org <your-organization-id>");
  process.exit(1);
}
if (!url) {
  console.error("MIGRATION_DATABASE_URL is not set. See migrate.env.example.");
  process.exit(1);
}

const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error("Database connection error:", error.message));
try {
  await client.connect();
  const result = await seedCompany(client, orgId);
  if (result.ok) console.log(`Copied ${result.orders} orders and ${result.lines} order lines into company ${orgId}.`);
  else {
    console.error(result.reason);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await client.end();
}
