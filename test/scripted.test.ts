// The few cases that need one exact order of the calls to the stores, or midnight between two statements. The race
// meets them too rarely, and a test over HTTP has no hand in that order.
import { applyD1Migrations, createExecutionContext, type D1Migration, waitOnExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Env, serve } from "../src/app";
import { sha256 } from "../src/cache";
import type { Config } from "../src/config";
import type { Identify } from "../src/identity";
import { actionResult } from "./messages";

const {
	MIGRATIONS,
	DB_ONE: db,
	BUCKET_ONE: bucket,
} = testEnv as unknown as { MIGRATIONS: D1Migration[]; DB_ONE: D1Database; BUCKET_ONE: R2Bucket };
const DAYS = "unixepoch() / 86400";
const ACTION = "a".repeat(64);

let config: Config;
let env: Env;

beforeAll(() => applyD1Migrations(db, MIGRATIONS));
beforeEach(async () => {
	for (const table of ["files", "results", "state", "usage", "disagreements"]) await db.exec(`DELETE FROM ${table}`);
	await db.exec("INSERT INTO state DEFAULT VALUES");
	await bucket.delete(await keys());
	config = {};
	env = { DB_ONE: db, BUCKET_ONE: bucket, PROJECT_ONE: config };
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const text = (value: string) => new TextEncoder().encode(value);
const small = text;
const large = (name: string) => text(name.padEnd(20_000, "."));
/** Sends as someone in a farm. */
const as =
	(who: string, writer = who): Identify =>
	async () => ({ name: `job of ${who}`, access: "write", who, writer });
/** Nothing is counted by chance. */
async function ask(path: string, who: Identify, body?: Uint8Array<ArrayBuffer>): Promise<Response> {
	const headers = body && { "Content-Length": String(body.length) };
	const request = new Request(`https://cache.test/${path}`, { method: body ? "PUT" : "GET", body, headers });
	const ctx = createExecutionContext();
	const response = await serve(request, env, ctx, who, () => 1);
	await waitOnExecutionContext(ctx);
	return response;
}
const get = (path: string) => ask(`one/${path}`, as("ci", ""));
const put = (path: string, body: Uint8Array<ArrayBuffer>) => ask(`one/${path}`, as("ci", ""), body);
async function store(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
	const hash = await sha256(bytes);
	expect((await put(`cas/${hash}`, bytes)).status).toBe(200);
	return hash;
}
const keys = async () => (await bucket.list()).objects.map(({ key }) => key);
const hashes = async (table: string) =>
	(await db.prepare(`SELECT hash FROM ${table} ORDER BY hash`).all<{ hash: string }>()).results.map((row) => row.hash);
const age = (table: string, hash: string, days: number) =>
	db.prepare(`UPDATE ${table} SET used = ${DAYS} - ?2 WHERE hash = ?1`).bind(hash, days).run();

describe("midnight inside the batch that touches a result", () => {
	const TODAY = Math.floor(Date.now() / 86_400_000);
	/** The real database, but in batch `n` its clock shows `days(n, i)` for statement `i`. */
	function clocked(days: (n: number, i: number) => number) {
		type Lazy = { sql: string; args: unknown[] };
		let batches = 0;
		const real = ({ sql, args }: Lazy, day: number) =>
			db.prepare(sql.replaceAll("unixepoch()", String(day * 86_400))).bind(...args);
		const prepare = (sql: string, args: unknown[] = []) => ({
			...{ sql, args, bind: (...args: unknown[]) => prepare(sql, args) },
			all: () => real({ sql, args }, TODAY).all(),
		});
		const batch = (statements: Lazy[]) => {
			batches++;
			return db.batch(statements.map((one, i) => real(one, days(batches, i))));
		};
		env.DB_ONE = { prepare, batch };
		return () => batches;
	}
	beforeEach(async () => {
		const file = await store(small("a"));
		await put(`ac/${ACTION}`, actionResult([file]));
		await age("results", ACTION, 1);
		await age("files", file, 1);
	});

	it("serves the result only with the new day, for its files too", async () => {
		clocked((n, i) => (n === 1 && i < 2 ? TODAY : TODAY + 1));
		expect((await get(`ac/${ACTION}`)).status).toBe(200);
		const used = await db.prepare("SELECT r.used AS result, f.used AS file FROM results r, files f").first();
		expect(used).toEqual({ result: TODAY + 1, file: TODAY + 1 });
	});

	it("gives up with a miss when the clock jumps back and forth", async () => {
		const batches = clocked((n, i) => {
			if (n > 20) throw new Error("no end");
			return i < 2 ? TODAY : TODAY + 1;
		});
		expect((await get(`ac/${ACTION}`)).status).toBe(404);
		expect(batches()).toBe(3);
	});
});

describe("the limits of a month and of a day", () => {
	it("keeps a lost object's row when midnight opens the limit only after its results had to stay", async () => {
		Object.assign(config, { max_requests: 1000, max_rows: 2000 });
		const file = await store(large("lost"));
		await put(`ac/${ACTION}`, actionResult([file]));
		await bucket.delete(await keys());
		await db.exec(`INSERT INTO usage (who, day, rows) VALUES ('*', ${DAYS}, 200)`);
		env.DB_ONE = {
			prepare: (sql: string) =>
				db.prepare(sql.startsWith("DELETE FROM files") ? sql.replaceAll("unixepoch()", "(unixepoch() + 86400)") : sql),
			batch: (statements: D1PreparedStatement[]) => db.batch(statements),
		};
		expect((await get(`cas/${file}`)).status).toBe(404);
		expect([await hashes("results"), await hashes("files")]).toEqual([[ACTION], [file]]);
	});
});

describe("a farm", () => {
	const result = (name: string) => store(small(name)).then((file) => actionResult([file]));
	const by = (response: Response) => ["Writer", "Confirmed"].map((name) => response.headers.get(`X-Stockhand-${name}`));
	const path = `one/ac/${ACTION}`;

	it("compares also when the first result comes in the middle of the second's upload", async () => {
		const [first, later] = [await result("a"), await result("b")];
		let raced = false;
		env.DB_ONE = {
			prepare: (sql: string) => db.prepare(sql),
			batch: async (statements: D1PreparedStatement[]) => {
				if (!raced) {
					raced = true;
					await ask(path, as("ann"), first);
				}
				return db.batch(statements);
			},
		};
		expect(by(await ask(path, as("bob"), later))).toEqual(["ann", "!"]);
	});

	it("does not confirm another result that took the place of the compared one", async () => {
		const [first, other] = [await result("a"), await result("b")];
		await ask(path, as("ann"), first);
		env.DB_ONE = {
			prepare: (sql: string) => db.prepare(sql),
			batch: async (statements: D1PreparedStatement[]) => {
				await db.prepare("UPDATE results SET body = ?1").bind(other).run();
				return db.batch(statements);
			},
		};
		expect(by(await ask(path, as("bob"), first))).toEqual(["ann", null]);
		expect((await db.prepare("SELECT * FROM results").all()).results).toMatchObject([
			{ body: [...other], confirmed: "" },
		]);
	});
});
