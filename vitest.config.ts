import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { mutate } from "./test/mutations.ts";
import { Skips } from "./test/skips.ts";

const migrations = await readD1Migrations("./migrations");
// These run inside the Workers runtime. All others are plain Node, and ask a running program.
const inside = ["test/race.test.ts", "test/scripted.test.ts"];

export default defineConfig({
	test: {
		reporters: ["default", new Skips()],
		// Each file starts a simulator.
		maxWorkers: 3,
		projects: [
			{
				test: {
					name: "http",
					include: ["test/*.test.ts"],
					exclude: inside,
					testTimeout: 30_000,
					hookTimeout: 60_000,
				},
			},
			{
				test: { name: "inside", include: inside },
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
							d1Databases: ["DB_ONE", "RACE_DB_ONE", "RACE_DB_TWO"],
							r2Buckets: ["BUCKET_ONE"],
						},
					}),
				],
			},
		],
	},
});
