import { applyD1Migrations, createExecutionContext, type D1Migration, waitOnExecutionContext } from "cloudflare:test";
import { exports, env as testEnv } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Env, isSampled, serve, tick } from "../src/app";
import { sha256 } from "../src/cache";
import type { Config } from "../src/config";
import type { Identify } from "../src/identity";
import worker from "../src/index";
import { actionResult, tree } from "./messages";

const stores = testEnv as unknown as {
	MIGRATIONS: D1Migration[];
	DB_ONE: D1Database;
	DB_TWO: D1Database;
	DB_NEW: D1Database;
	DB_OLD: D1Database;
	BUCKET_ONE: R2Bucket;
	BUCKET_TWO: R2Bucket;
};
const { DB_ONE: db, BUCKET_ONE: bucket } = stores;
const DAYS = "unixepoch() / 86400";

let config: Config;
let env: Env;
let log: ReturnType<typeof vi.spyOn>;
let errors: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
	for (const one of [stores.DB_ONE, stores.DB_TWO]) await applyD1Migrations(one, stores.MIGRATIONS);
});

beforeEach(async () => {
	for (const one of [stores.DB_ONE, stores.DB_TWO]) {
		for (const table of ["files", "results", "state", "usage", "disagreements"]) await one.exec(`DELETE FROM ${table}`);
		await one.exec("INSERT INTO state DEFAULT VALUES");
	}
	for (const one of [stores.BUCKET_ONE, stores.BUCKET_TWO]) {
		const { objects } = await one.list();
		await one.delete(objects.map(({ key }) => key));
	}
	config = { readers: [{ name: "ann", sha256: await sha256(text("ann's token")) }] };
	const two: Config = { readers: [{ name: "bob", sha256: await sha256(text("bob's token")) }] };
	env = { ...stores, PROJECT_ONE: config, PROJECT_TWO: two };
	// Nothing is counted by chance, only what a test asks for.
	vi.spyOn(Math, "random").mockReturnValue(0.9999);
	log = vi.spyOn(console, "log").mockImplementation(() => {});
	errors = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const text = (value: string) => new TextEncoder().encode(value);
const small = (name: string) => text(name);
const large = (name: string) => text(name.padEnd(20_000, "."));
const basic = (token: string) => ({ Authorization: `Basic ${btoa(`login:${token}`)}` });

async function through(handle: (ctx: ExecutionContext) => Promise<Response>): Promise<Response> {
	const ctx = createExecutionContext();
	const response = await handle(ctx);
	await waitOnExecutionContext(ctx);
	return response;
}
/** As a main job would, with an identity only a test can give. */
const writer: Identify = async () => ({ name: "main", access: "write", who: "ci", writer: "" });
const send = (request: Request) => through((ctx) => serve(request, env, ctx, writer));
/** Through the Worker as shipped. */
const ship = (path: string, init?: RequestInit) =>
	through((ctx) => worker.fetch(new Request(`https://cache.test${path}`, init) as never, env, ctx));

const get = (path: string) => send(new Request(`https://cache.test/one/${path}`));
const put = (path: string, body: Uint8Array<ArrayBuffer>) =>
	send(
		new Request(`https://cache.test/one/${path}`, {
			method: "PUT",
			body,
			headers: { "Content-Length": String(body.length) },
		}),
	);
async function store(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
	const hash = await sha256(bytes);
	expect((await put(`cas/${hash}`, bytes)).status).toBe(200);
	return hash;
}
const keys = async () => (await bucket.list()).objects.map(({ key }) => key);
const state = () => db.prepare("SELECT * FROM state").first<Record<string, number>>();
const hashes = async (table: string) =>
	(await db.prepare(`SELECT hash FROM ${table} ORDER BY hash`).all<{ hash: string }>()).results.map((row) => row.hash);
const age = (table: string, hash: string, days: number) =>
	db.prepare(`UPDATE ${table} SET used = ${DAYS} - ?2 WHERE hash = ?1`).bind(hash, days).run();
const ACTION = "a".repeat(64);
const OTHER = "b".repeat(64);

describe("routes", () => {
	it("maps a dashed name to its own stores, and says which binding is missing", async () => {
		env = { PROJECT_MY_APP: config, DB_MY_APP: stores.DB_TWO, BUCKET_MY_APP: stores.BUCKET_TWO };
		expect((await ship(`/my-app/cas/${ACTION}`, { headers: basic("ann's token") })).status).toBe(404);
		delete env.BUCKET_MY_APP;
		log.mockClear();
		const failed = await ship(`/my-app/cas/${ACTION}`, { headers: basic("ann's token") });
		expect([failed.status, await failed.text()]).toEqual([
			503,
			"the cache failed on this request, the reason is in the Worker's log\n",
		]);
		expect(errors.mock.lastCall?.[0]).toContain("BUCKET_MY_APP");
		expect(log).not.toHaveBeenCalled();
	});

	it.each([
		["PROJECT_my_app", { readers: [] }, "must be named PROJECT_MY_APP"],
		["PROJECT_MY_APP", '{"readers": []}', "PROJECT_MY_APP must be a JSON variable, not text"],
		["PROJECT_MY_APP", "", "PROJECT_MY_APP must be a JSON variable, not text"],
	])("turns /healthz red and says why in the log for %s = %j", async (variable, value, reason) => {
		env = { ...env, [variable]: value, DB_MY_APP: stores.DB_TWO, BUCKET_MY_APP: stores.BUCKET_TWO };
		await tick(env);
		expect((await ship("/healthz")).status).toBe(503);
		expect(errors.mock.calls.flat()).toEqual([expect.stringContaining(reason), expect.stringContaining(reason)]);
	});

	it("answers /healthz red and says why when there is no project", async () => {
		const bare = await exports.default.fetch("https://cache.test/healthz");
		expect([bare.status, await bare.text()]).toEqual([
			503,
			"no project is configured, set a JSON variable PROJECT_<NAME>\n",
		]);
	});
});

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

describe("the month's requests", () => {
	const LIMIT = 10_000;
	const spend = async (requests: number) => {
		await db.exec("DELETE FROM usage");
		await db.prepare("UPDATE state SET requests = ?1").bind(requests).run();
	};
	const requests = async (one = db) => one.prepare("SELECT requests FROM state").first("requests");
	const said = (status: number) =>
		log.mock.calls.filter(([line]: unknown[]) => JSON.parse(String(line)).status === status);
	/** Sends as `who`, with the chance fixed: 0 always counts and logs, 1 never. */
	const roll = (chance: number, path: string, who: Identify = writer, body?: Uint8Array<ArrayBuffer>) => {
		const headers = body && { "Content-Length": String(body.length) };
		const request = new Request(`https://cache.test/${path}`, { method: body ? "PUT" : "GET", body, headers });
		return through((ctx) => serve(request, env, ctx, who, () => chance));
	};
	beforeEach(() => {
		config.max_requests = LIMIT;
	});

	it("serves below the limit, and at it refuses result reads and every upload without a call to R2", async () => {
		const [a, b] = [await store(small("a")), await store(large("b"))];
		const dir = await store(tree([a], "n".repeat(20_000)));
		await put(`ac/${ACTION}`, actionResult([a, b]));
		await spend(LIMIT - 1);
		expect((await get(`ac/${ACTION}`)).status).toBe(200);
		expect((await put(`ac/${ACTION}`, actionResult([a, b], [dir]))).status).toBe(200);
		await store(small("c"));

		await spend(LIMIT);
		await age("files", a, 9);
		await age("results", ACTION, 9);
		const before = [await db.prepare("SELECT * FROM files").all(), await db.prepare("SELECT * FROM results").all()];
		const touched = vi.fn(() => Promise.reject(new Error("a call to R2")));
		env.BUCKET_ONE = { get: touched, put: touched, delete: touched, list: touched };
		const [small2, large2] = [small("new"), large("new")];
		const refused = [
			await get(`ac/${ACTION}`),
			await get(`ac/${OTHER}`),
			await put(`cas/${a}`, small("a")),
			await put(`cas/${b}`, large("b")),
			await put(`cas/${await sha256(small2)}`, small2),
			await put(`cas/${await sha256(large2)}`, large2),
			await put(`ac/${OTHER}`, actionResult([a])),
			await put(`ac/${ACTION}`, actionResult([b], [dir])),
		];
		expect(refused.map(({ status }) => status)).toEqual(refused.map(() => 507));
		const texts = await Promise.all(refused.map((response) => response.text()));
		expect(new Set(texts)).toEqual(
			new Set([
				"the project's requests for this month are used up, builds go on without the cache until next month or a higher max_requests\n",
			]),
		);
		expect(touched).not.toHaveBeenCalled();
		const after = [await db.prepare("SELECT * FROM files").all(), await db.prepare("SELECT * FROM results").all()];
		expect(after.map(({ results }) => results)).toEqual(before.map(({ results }) => results));
		expect((await state())?.puts).toBe(2);
	});

	it("goes on to serve files until 110%", async () => {
		const files = [await store(small("a")), await store(large("b"))];
		await spend(LIMIT * 1.1 - 1);
		for (const file of files) expect((await get(`cas/${file}`)).status).toBe(200);
		expect((await get(`cas/${OTHER}`)).status).toBe(404);
		await spend(LIMIT * 1.1);
		for (const file of [...files, OTHER]) expect((await get(`cas/${file}`)).status).toBe(507);
	});

	it("counts 1,000 for a chosen request with a valid token, and nothing else", async () => {
		await roll(0, `one/cas/${ACTION}`);
		expect(await requests()).toBe(1000);
		await roll(0, `one/cas/${ACTION}`, writer, small("wrong bytes"));
		expect(await requests()).toBe(2000);
		await roll(1, `one/cas/${ACTION}`);
		expect((await roll(0, `one/cas/${ACTION}`, async () => null)).status).toBe(401);
		expect([await requests(), await requests(stores.DB_TWO)]).toEqual([2000, 0]);
	});

	it("serves a chosen request though its count cannot be written, and logs that", async () => {
		const broken = {} as D1PreparedStatement;
		const down = { bind: () => broken };
		env.DB_ONE = {
			prepare: (sql: string) => (sql.includes("requests + ?1") ? down : db.prepare(sql)),
			batch: async (all: D1PreparedStatement[]) => {
				if (all.includes(broken)) throw new Error("no count");
				return db.batch(all);
			},
		};
		const file = await store(small("a"));
		expect((await roll(0, `one/cas/${file}`)).status).toBe(200);
		expect(await requests()).toBe(0);
		expect(errors).toHaveBeenCalledTimes(1);
		expect(String(errors.mock.lastCall)).toContain("no count");
	});

	it("chooses 1 in 1,000, to within 10% over a million", () => {
		let seed = 1;
		const random = () => {
			seed = (seed * 48271) % 2147483647;
			return seed / 2147483647;
		};
		let counted = 0;
		for (let i = 0; i < 1e6; i++) if (isSampled(random)) counted += 1000;
		expect(Math.abs(counted - 1e6)).toBeLessThan(1e5);
	});

	it("leaves other projects alone, and opens with a higher limit or a new month", async () => {
		await spend(LIMIT);
		expect((await get(`ac/${ACTION}`)).status).toBe(507);
		expect((await roll(1, `two/ac/${ACTION}`)).status).toBe(404);
		config.max_requests = LIMIT + 1;
		expect((await get(`ac/${ACTION}`)).status).toBe(404);
		config.max_requests = LIMIT;
		await tick(env);
		expect((await get(`ac/${ACTION}`)).status).toBe(404); // the first run began this month
		await spend(LIMIT);
		await tick(env);
		expect((await get(`ac/${ACTION}`)).status).toBe(507);
		await db.exec("UPDATE state SET month = '2020-01'");
		await tick(env);
		expect((await get(`ac/${ACTION}`)).status).toBe(404);
	});

	it("allows 3 million without a number of its own, and wants a whole one", async () => {
		config.max_requests = undefined;
		await spend(2_999_999);
		expect((await get(`ac/${ACTION}`)).status).toBe(404);
		await spend(3_000_000);
		expect((await get(`ac/${ACTION}`)).status).toBe(507);
		config.max_requests = 1.5;
		expect((await get(`ac/${ACTION}`)).status).toBe(503);
	});

	it("logs a refusal only for a chosen request, and all else always", async () => {
		await spend(LIMIT * 1.1);
		const nobody: Identify = async () => null;
		for (const chance of [1, 0]) {
			await roll(chance, `one/ac/${ACTION}`);
			await roll(chance, `one/cas/${ACTION}`);
			await roll(chance, `one/cas/${ACTION}`, nobody);
			await roll(chance, "elsewhere");
			await roll(chance, `two/ac/${ACTION}`);
			const lines = [said(507).length, said(401).length, said(404).length];
			expect(lines).toEqual(chance ? [0, 0, 1] : [2, 1, 3]);
		}
		expect(JSON.parse(String(said(507)[0][0]))).toMatchObject({ project: "one", sampled: 1000 });
		expect(JSON.parse(String(said(401)[0][0]))).toMatchObject({ sampled: 1000 });
		// A full cache is news, not a flood.
		await spend(0);
		await db.exec("UPDATE state SET full = 1");
		log.mockClear();
		await roll(1, `one/cas/${await sha256(small("x"))}`, writer, small("x"));
		expect(said(507)).toHaveLength(1);
	});

	it("shows in the timer's line and in /healthz, which stays green", async () => {
		await tick(env);
		expect(log.mock.calls.flat().join()).toMatch(/"requests":0,.*"max_requests":10000/);
		expect(errors).not.toHaveBeenCalled();
		await spend(LIMIT);
		await tick(env);
		expect(errors).toHaveBeenCalledTimes(1);
		const line = JSON.parse(String(errors.mock.calls[0][0]));
		expect(line).toMatchObject({ project: "one", requests: LIMIT, max_requests: LIMIT, over_budget: true });
		const health = await ship("/healthz");
		expect([health.status, await health.json()]).toEqual([200, expect.objectContaining({ projects_over_budget: 1 })]);
	});
});

/** Sends as someone in a farm, or as a reader. */
const as =
	(who: string, writer = who, more = {}): Identify =>
	async () => ({ name: `job of ${who}`, access: "write", who, writer, ...more });
/** With the chance fixed: 0 always counts, 1 only what is counted for certain. */
const ask = (path: string, who: Identify, body?: Uint8Array<ArrayBuffer>, chance = 1) => {
	const headers = body && { "Content-Length": String(body.length) };
	const request = new Request(`https://cache.test/${path}`, { method: body ? "PUT" : "GET", body, headers });
	return through((ctx) => serve(request, env, ctx, who, () => chance));
};
const told = async (response: Response) => [response.status, await response.text()];
const lines = async (table = "usage") => (await db.prepare(`SELECT * FROM ${table}`).all()).results;

describe("the limits of a month and of a day", () => {
	const MONTH = "UPDATE state SET";
	const day = (who: string, column: string, number: number) =>
		db
			.prepare(`INSERT INTO usage (who, day, ${column}) VALUES (?1, ${DAYS}, ?2)
				ON CONFLICT DO UPDATE SET ${column} = excluded.${column}`)
			.bind(who, number)
			.run();
	const bob = as("bob", "bob", { maxRequestsDay: 50, maxRowsDay: 60 });
	beforeEach(() => {
		Object.assign(config, { max_requests: 1000, max_rows: 2000 });
	});

	it.each([
		["this month's writes", () => db.exec(`${MONTH} rows = 2000`), "writes for this month .* higher max_rows"],
		["today's writes", () => day("*", "rows", 200), "writes for today .* higher max_rows"],
		["their own writes of today", () => day("bob", "rows", 60), "your .* writes for today .* higher max_rows_day"],
	])("stops everything that writes when %s are used up", async (_, use, reason) => {
		const [old, now] = [await store(small("old")), await store(large("now"))];
		await put(`ac/${ACTION}`, actionResult([old]));
		const alone = await store(large("alone"));
		await ask(`one/ac/${OTHER}`, as("ann"), actionResult([now]));
		await age("files", old, 5);
		await age("results", ACTION, 5);
		await use();
		const all = async () => [await lines("files"), await lines("results"), await lines("disagreements"), await state()];
		const before = await all();
		const [small2, large2] = [small("new"), large("new")];
		const refused = [
			await ask(`one/cas/${old}`, bob, small("old")),
			await ask(`one/cas/${await sha256(small2)}`, bob, small2),
			await ask(`one/cas/${await sha256(large2)}`, bob, large2),
			await ask(`one/ac/${"c".repeat(64)}`, bob, actionResult([now])),
			await ask(`one/ac/${ACTION}`, bob, actionResult([old])),
			await ask(`one/ac/${ACTION}`, bob),
		];
		for (const [i, response] of refused.entries()) {
			const text = expect.stringMatching(
				new RegExp(
					i < 4 ? `^${reason.startsWith("your") ? "" : "the .*"}${reason}` : `^the result is stored, but .*${reason}`,
				),
			);
			expect(await told(response)).toEqual([507, text]);
		}
		// What needs no write goes on.
		for (const path of [`ac/${OTHER}`, `cas/${old}`, `cas/${now}`]) {
			expect((await ask(`one/${path}`, bob)).status).toBe(200);
		}
		expect((await ask(`one/cas/${now}`, bob, large("now"))).status).toBe(200);
		for (const files of [[now], [old]]) {
			expect((await ask(`one/ac/${OTHER}`, bob, actionResult(files))).status).toBe(200);
		}
		// A lost object's row stays, and that ends too.
		await bucket.delete(await keys());
		for (const lost of [now, alone]) expect((await ask(`one/cas/${lost}`, bob)).status).toBe(404);
		expect(await all()).toEqual(before);
	});

	it("keeps a lost object's row when midnight opens the limit only after its results had to stay", async () => {
		const file = await store(large("lost"));
		await put(`ac/${ACTION}`, actionResult([file]));
		await bucket.delete(await keys());
		await day("*", "rows", 200);
		env.DB_ONE = {
			prepare: (sql: string) =>
				db.prepare(sql.startsWith("DELETE FROM files") ? sql.replaceAll("unixepoch()", "(unixepoch() + 86400)") : sql),
			batch: (statements: D1PreparedStatement[]) => db.batch(statements),
		};
		expect((await get(`cas/${file}`)).status).toBe(404);
		expect([await hashes("results"), await hashes("files")]).toEqual([[ACTION], [file]]);
	});

	it("opens for writes in a new month", async () => {
		await db.exec(`${MONTH} rows = 2000`);
		const path = `cas/${await sha256(small("a"))}`;
		expect((await put(path, small("a"))).status).toBe(507);
		await db.exec(`${MONTH} month = '2020-01'`);
		await tick(env);
		expect((await put(path, small("a"))).status).toBe(200);
	});

	it("still lets the hourly run delete, and opens on another day", async () => {
		const old = await store(small("old"));
		await day("*", "rows", 200);
		await db.exec("UPDATE state SET emptying = 1");
		await tick(env);
		expect(await hashes("files")).toEqual([]);
		expect((await put(`cas/${old}`, small("old"))).status).toBe(507);
		await db.exec("UPDATE usage SET day = day - 1");
		expect((await put(`cas/${old}`, small("old"))).status).toBe(200);
	});

	it.each([
		["today's requests", "*", 100, "the project's requests for today .* higher max_requests"],
		["their own requests of today", "bob", 50, "your requests for today .* higher max_requests_day"],
	])("stops at %s, but serves files for a tenth more", async (_, who, number, reason) => {
		const file = await store(small("a"));
		await put(`ac/${ACTION}`, actionResult([file]));
		await day(who, "requests", number - 1);
		expect((await ask(`one/ac/${ACTION}`, bob)).status).toBe(200);
		await day(who, "requests", number);
		const text = expect.stringMatching(new RegExp(`^${reason}`));
		expect(await told(await ask(`one/ac/${ACTION}`, bob))).toEqual([507, text]);
		expect(await told(await ask(`one/cas/${file}`, bob, small("a")))).toEqual([507, text]);
		expect((await ask(`one/cas/${file}`, bob)).status).toBe(200);
		await day(who, "requests", number * 1.1);
		expect(await told(await ask(`one/cas/${file}`, bob))).toEqual([507, text]);
		// Another caller has a day of their own, and only that.
		expect((await get(`cas/${file}`)).status).toBe(who === "*" ? 507 : 200);
	});

	it("allows a tenth of max_puts a day, counted exactly, and all of max_bytes", async () => {
		Object.assign(config, { max_puts: 20, max_bytes: 40_000 });
		await store(large("1"));
		await store(large("1"));
		await store(large("2"));
		const third = large("3");
		const path = `cas/${await sha256(third)}`;
		config.max_bytes = 100_000;
		expect(await told(await put(path, third))).toEqual([507, expect.stringContaining("large uploads for today")]);
		await db.exec("UPDATE state SET day = day - 1");
		await store(third);
		expect(await state()).toMatchObject({ puts: 3, puts_today: 1, objects: 3 });
	});

	it("deletes a member's day and the disagreements when they are 90 days old", async () => {
		for (const days of [89, 91]) {
			await db.exec(`INSERT INTO usage (who, day) VALUES ('*', ${DAYS} - ${days})`);
			await db.exec(`INSERT INTO disagreements VALUES ('${days}', 'bob', 'ann', '', '[]', ${DAYS} - ${days})`);
		}
		await tick(env);
		expect([(await lines()).length, (await lines("disagreements")).map(({ hash }) => hash)]).toEqual([1, ["89"]]);
	});
});

describe("counting written rows", () => {
	const rows = async () => (await state())?.rows;
	/** Asks with the chance just below and just at `billed` in 1,000. */
	async function counts(billed: number, deed: (chance: number) => Promise<Response>) {
		await db.exec("UPDATE state SET rows = 0");
		expect((await deed(billed / 1000)).status).toBe(200);
		expect(await rows()).toBe(0);
		expect((await deed((billed - 0.5) / 1000)).status).toBe(200);
		expect(await rows()).toBe(1000);
	}
	const send = (path: string, chance: number, body?: Uint8Array<ArrayBuffer>) =>
		ask(`one/${path}`, as("bob"), body, chance);

	it("takes a batch by the rows that D1 bills: 2 for a small file or a result, 3 for a large file", async () => {
		await counts(2, async (chance) => send(`cas/${await sha256(small(`${chance}`))}`, chance, small(`${chance}`)));
		await counts(2, (chance) => send(`ac/${(chance * 1e4).toFixed().padStart(64, "0")}`, chance, actionResult([])));
		await counts(2, async (chance) => {
			// The reservation, 1 row, and the file's row, 2, are two batches.
			const bytes = large(`${chance}`);
			return send(`cas/${await sha256(bytes)}`, chance, bytes);
		});
	});

	it("takes a touch by its size, and one of over 1,000 rows as it is", async () => {
		const names = JSON.stringify(Array.from({ length: 600 }, (_, i) => i.toString(16).padStart(64, "0")));
		await db
			.prepare("INSERT INTO files (hash, data, size, db, used) SELECT value, x'', 0, 500, 0 FROM json_each(?1)")
			.bind(names)
			.run();
		await put(`ac/${ACTION}`, actionResult(await hashes("files")));
		await db.exec("DELETE FROM usage");
		await db.exec("UPDATE state SET rows = 0");
		await age("results", ACTION, 1);
		await db.exec("UPDATE files SET used = used - 1");
		expect((await send(`ac/${ACTION}`, 0.9999)).status).toBe(200);
		expect(await rows()).toBe(1202);
		const today = await db.prepare(`SELECT ${DAYS}`).first(DAYS);
		expect(await lines()).toEqual(["*", "bob"].map((who) => ({ who, day: today, requests: 0, rows: 1202 })));
		// Nothing written, nothing counted.
		expect((await send(`ac/${ACTION}`, 0.001)).status).toBe(200);
		expect(await rows()).toBe(1202);
	});
});

describe("a farm", () => {
	const result = (name: string, note = "") => store(small(name)).then((file) => actionResult([file], [], note));
	const by = (response: Response) => ["Writer", "Confirmed"].map((name) => response.headers.get(`X-Stockhand-${name}`));
	const [ann, bob, cid] = [as("ann"), as("bob"), as("cid")];
	const path = `one/ac/${ACTION}`;

	it("keeps the first result, and touches it and its files when another comes", async () => {
		const [first, later] = [await result("a", "first"), await result("a", "later")];
		for (const who of [writer, ann]) {
			await db.exec("DELETE FROM results");
			expect((await ask(path, who, first)).status).toBe(200);
			await age("results", ACTION, 5);
			await db.exec("UPDATE files SET used = used - 5");
			expect((await ask(path, who, later)).status).toBe(200);
			expect(new Uint8Array(await (await get(`ac/${ACTION}`)).arrayBuffer())).toEqual(first);
			const used = `SELECT ${DAYS} - r.used AS result, ${DAYS} - f.used AS file FROM results r, files f`;
			expect(await db.prepare(used).first()).toEqual({ result: 0, file: 0 });
		}
	});

	it("notes the first member who agrees, once, and compares no more", async () => {
		const same = await result("a", "first");
		expect(by(await ask(path, ann, same))).toEqual(["ann", null]);
		expect(by(await ask(path, ann, same))).toEqual(["ann", null]);
		expect(by(await ask(path, writer, same))).toEqual(["ann", null]);
		expect(by(await ask(path, bob, await result("a", "later"), 0))).toEqual(["ann", "bob"]);
		expect(by(await ask(path, cid, await result("b"), 0))).toEqual(["ann", "bob"]);
		expect(by(await get(`ac/${ACTION}`))).toEqual(["ann", "bob"]);
		expect([(await state())?.agreed, await lines("disagreements")]).toEqual([1000, []]);
		expect(errors).not.toHaveBeenCalled();
	});

	it("writes a difference down, says so in the log, answers 200 and keeps the first", async () => {
		const first = await result("a");
		await ask(path, ann, first);
		expect(by(await ask(path, bob, await result("b")))).toEqual(["ann", "!"]);
		expect(by(await ask(path, cid, first))).toEqual(["ann", "!"]);
		expect(new Uint8Array(await (await get(`ac/${ACTION}`)).arrayBuffer())).toEqual(first);
		const [a, b] = [await sha256(small("a")), await sha256(small("b"))];
		const differs = [
			[`out: file ${a}, 0 bytes`, "first"],
			[`out: file ${b}, 0 bytes`, "later"],
		].sort();
		const shape = await sha256(text('["out"]'));
		expect(await lines("disagreements")).toEqual([
			{
				...{ hash: ACTION, writer: "bob", first_writer: "ann", shape, day: expect.any(Number) },
				differs: JSON.stringify(differs),
			},
		]);
		expect(errors).toHaveBeenCalledTimes(1);
		expect(JSON.parse(String(errors.mock.lastCall?.[0]))).toMatchObject({
			...{ status: 200, hash: ACTION, who: "job of bob" },
			error: expect.stringContaining("bob sent another result than ann stored"),
		});
	});

	it("does not compare with a result from before the farm", async () => {
		await ask(path, writer, await result("a"));
		expect(by(await ask(path, bob, await result("b")))).toEqual([null, null]);
		expect(await lines("disagreements")).toEqual([]);
	});

	it("compares also when the first result comes in the middle of the second's upload", async () => {
		const [first, later] = [await result("a"), await result("b")];
		let raced = false;
		env.DB_ONE = {
			prepare: (sql: string) => db.prepare(sql),
			batch: async (statements: D1PreparedStatement[]) => {
				if (!raced) {
					raced = true;
					await ask(path, ann, first);
				}
				return db.batch(statements);
			},
		};
		expect(by(await ask(path, bob, later))).toEqual(["ann", "!"]);
	});

	it("does not confirm another result that took the place of the compared one", async () => {
		const [first, other] = [await result("a"), await result("b")];
		await ask(path, ann, first);
		env.DB_ONE = {
			prepare: (sql: string) => db.prepare(sql),
			batch: async (statements: D1PreparedStatement[]) => {
				await db.prepare("UPDATE results SET body = ?1").bind(other).run();
				return db.batch(statements);
			},
		};
		expect(by(await ask(path, bob, first))).toEqual(["ann", null]);
		expect(await lines("results")).toMatchObject([{ body: [...other], confirmed: "" }]);
	});

	it("treats a removed member's results as absent, replaces and deletes them, and keeps the files", async () => {
		const [first, later] = [await result("a", "poison"), await result("a", "good")];
		await ask(path, bob, first);
		await ask(`one/ac/${OTHER}`, bob, first);
		await ask(path, ann, first);
		const epoch = async () => (await get(`cas/${OTHER}`)).headers.get("X-Stockhand-Epoch");
		const before = await epoch();
		config.removed = ["bob"];
		expect(await epoch()).not.toBe(before);
		expect((await get(`ac/${ACTION}`)).status).toBe(404);
		expect(by(await ask(path, ann, later))).toEqual(["ann", null]);
		expect(new Uint8Array(await (await get(`ac/${ACTION}`)).arrayBuffer())).toEqual(later);
		expect(by(await get(`ac/${ACTION}`))).toEqual(["ann", null]);
		await tick(env);
		expect([await hashes("results"), (await hashes("files")).length]).toEqual([[ACTION], 1]);
	});

	it("does not count a removed member's confirmation, and takes another's", async () => {
		const same = await result("a");
		await ask(path, ann, same);
		expect(by(await ask(path, bob, same))).toEqual(["ann", "bob"]);
		config.removed = ["bob"];
		expect(by(await get(`ac/${ACTION}`))).toEqual(["ann", null]);
		expect(by(await ask(path, cid, same))).toEqual(["ann", "cid"]);
		expect(by(await get(`ac/${ACTION}`))).toEqual(["ann", "cid"]);
	});

	it("puts the epoch on every answer to a valid identity, and changes it at both ends of an emptying", async () => {
		const epochs = async () => {
			const reader: Identify = async () => ({ name: "eve", access: "read", who: "eve", writer: "" });
			const answers = [
				await get(`ac/${ACTION}`),
				await get(`cas/${ACTION}`),
				await put(`cas/${ACTION}`, small("wrong")),
				await ask(`one/cas/${ACTION}`, reader, small("x")),
				await ask("one/usage", reader),
			];
			const all = new Set(answers.map(({ headers }) => headers.get("X-Stockhand-Epoch")));
			expect(all.size).toBe(1);
			return [...all][0];
		};
		const seen = [await epochs()];
		expect(seen[0]).toMatch(/^[0-9a-f]{16}$/);
		await db.exec("UPDATE state SET emptying = 1");
		seen.push(await epochs());
		await tick(env);
		seen.push(await epochs());
		expect(new Set(seen).size).toBe(3);
		expect((await ship(`/one/ac/${ACTION}`)).headers.get("X-Stockhand-Epoch")).toBeNull();
	});
});

describe("timer", () => {
	it("goes on to the next project after an error, and logs both", async () => {
		env.DB_ONE = undefined;
		await tick(env);
		expect(errors.mock.calls.flat().join()).toContain("DB_ONE");
		expect(log.mock.calls.flat().join()).toContain('"project":"two"');
	});
});
