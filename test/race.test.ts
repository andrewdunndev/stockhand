import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type * as App from "../src/app";
import { mutations } from "./mutations";
import { race } from "./race";

const { MIGRATIONS, RACE_DB_ONE, RACE_DB_TWO, RACE_SEEDS, RACE_STEPS } = env as unknown as {
	MIGRATIONS: D1Migration[];
	RACE_DB_ONE: D1Database;
	RACE_DB_TWO: D1Database;
	RACE_SEEDS: number;
	RACE_STEPS: number;
};
const MINUTES = 60_000;

const load = (mutation: string): Promise<typeof App> =>
	import(/* @vite-ignore */ `../src/app.ts?mutate=${encodeURIComponent(mutation)}`);

beforeAll(async () => {
	for (const db of [RACE_DB_ONE, RACE_DB_TWO]) await applyD1Migrations(db, MIGRATIONS);
});

describe("race", () => {
	it(`holds over ${RACE_SEEDS} seeds`, { timeout: 60 * MINUTES }, async () => {
		const app = await load("");
		for (let seed = 1; seed <= RACE_SEEDS; seed++) expect(await race(app, seed, RACE_STEPS)).toBeNull();
	});

	// The first seed that notices is searched, not written down, so that it cannot go stale.
	it.for(Object.keys(mutations))("notices when %s", { timeout: 10 * MINUTES }, async (mutation) => {
		const app = await load(mutation);
		let noticed: string | null = null;
		for (let seed = 1; seed <= 150 && !noticed; seed++) noticed = await race(app, seed, 2000);
		console.log(`${mutation}: ${noticed}`);
		expect(noticed).not.toBeNull();
	});
});
