import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [cloudflare()],
	resolve: {
		// Better Auth's packages import Zod both as "zod" and as "zod/v4". Bundled
		// separately, those are two copies of Zod, and the Worker fails at start-up
		// with "ZodLazy is not a constructor". Pointing "zod/v4" at "zod" makes the
		// bundle use one copy (the version pinned in package.json).
		alias: {
			"zod/v4": "zod",
		},
	},
});
