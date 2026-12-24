import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const migrations = await readD1Migrations("./migrations");

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: {
				bindings: { MIGRATIONS: migrations },
				d1Databases: ["DB_ONE", "DB_TWO"],
				r2Buckets: ["BUCKET_ONE", "BUCKET_TWO"],
			},
		}),
	],
});
