import { bindings, defineConfig } from "cf/config";

// Step 09's Worker, copied from step 08 (itself converted from step 07's wrangler.jsonc with `cf migrate`) and
// set up by hand. Every resource below is step 09's OWN, so step 08 keeps
// working while it is graded. Each id is a placeholder until you create the
// resource (Claude runs the cf command after you approve it) and paste its id here.
// A placeholder id makes `cf deploy` fail, which is safer than reaching step 08's resources.
//
// Secrets are not here:
//   BETTER_AUTH_SECRET   signs sessions and the OAuth flow
//   locally:  .dev.vars (copy .dev.vars.example)
//   deployed: cf workers secrets update BETTER_AUTH_SECRET  (you run it and paste the value)
// There is no DATABASE_URL: the Worker reaches Neon only through Hyperdrive. The
// owner's connection string (migrations and seeds) lives in .env.migrate on your machine only.
export default defineConfig({
	worker: {
		name: "learn-mcp-step-09",
		// Today's date in UTC when this step was created. A local date ahead of UTC is rejected.
		// No nodejs_compat flag: Node.js compatibility is on by default from 2026-08-04
		// (the pg driver needs it, for its Buffer and stream use).
		compatibilityDate: "2026-12-14",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		env: {
			// The Worker's public origin. Access tokens are issued for <this>/mcp and
			// checked against it, so it must match the URL clients connect to exactly.
			// Not a secret. Locally, .dev.vars overrides it with http://localhost:5173 (cf dev's port).
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-09.zahidaraeesi.workers.dev"),

			// A secret the Worker requires: declared here so it is typed, never given a value here.
			// Locally from .dev.vars; deployed with cf workers secrets update BETTER_AUTH_SECRET.
			BETTER_AUTH_SECRET: bindings.secret(),

			// D1 holds auth data only: users, sessions, companies, members and the OAuth
			// apps and tokens. Migrations live in ./migrations and are applied with
			//   npm run db:auth:local    (for npm run dev)
			//   npm run db:auth:remote   (before npm run deploy)
			// cf has no migrations_dir setting: those scripts pass --dir migrations.
			// (npm test applies them to its own simulated database.)
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-09-auth",
				id: "91a6491d-8796-4eca-9407-63939beb541e",
			}),

			// Hyperdrive: the Worker's ONLY way to Neon, connecting as step06_app (no
			// BYPASSRLS) to the step-09 branch. The role keeps its step 06 name on purpose:
			// migration 0007 created it, and an applied migration must never change.
			// Query caching is OFF ("caching": {"disabled": true}): a cache keys on the
			// query text, not on the company set in the transaction (book lesson 19.10).
			// No connection string here: it would put a password in a committed file. For
			// npm run dev, set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env.
			HYPERDRIVE: bindings.hyperdrive({
				id: "486cccab2ebd4cf5b8313a4882467339",
			}),
			// The dedicated (enterprise-tier) company's OWN database, also caching off and
			// also as step06_app. The tenant router (src/tenant/router.ts) sends a company
			// here only when the tenants table says tier = 'dedicated',
			// database_binding = 'HYPERDRIVE_ENTERPRISE'. One entry per dedicated company.
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "486cccab2ebd4cf5b8313a4882467339",
			}),

			// Step 08: Workers AI, for embeddings (@cf/baai/bge-m3, 1,024 dimensions). The
			// binding needs no API key: the Worker's own account pays, within its daily free
			// allowance first. Passages and questions are embedded with the same model.
			AI: bindings.ai(),
			// Which embedder src/search/embedding.ts uses: "workers-ai" (the real model) here.
			// The tests set "test", a deterministic embedder that needs no network.
			EMBEDDER: bindings.text("workers-ai"),

			// Per-company settings cache, always under a key that starts with the company
			// (org:<orgId>:settings, built by tenantKey in src/tenant/keys.ts).
			TENANT_KV: bindings.kv({
				id: "f752936123cb437aa1a54144a5f6024d",
			}),
		},
	},
});
