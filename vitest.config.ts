import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { mutate } from "./test/mutations.ts";

const migrations = await readD1Migrations("./migrations");

export default defineConfig({
	// The cache does not know that PROBE changes the source.
	test: { fsModuleCache: !process.env.PROBE },
	plugins: [
		mutate(),
		cloudflareTest({
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: {
				bindings: {
					MIGRATIONS: migrations,
					// The race test's size. The defaults keep a local run short; a long run sets them higher.
					RACE_SEEDS: Number(process.env.RACE_SEEDS ?? 40),
					RACE_STEPS: Number(process.env.RACE_STEPS ?? 1000),
				},
				d1Databases: ["DB_ONE", "DB_TWO", "DB_NEW", "DB_OLD", "RACE_DB_ONE", "RACE_DB_TWO"],
				r2Buckets: ["BUCKET_ONE", "BUCKET_TWO"],
			},
		}),
	],
});
