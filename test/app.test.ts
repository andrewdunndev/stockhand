import { applyD1Migrations, createExecutionContext, type D1Migration, waitOnExecutionContext } from "cloudflare:test";
import { exports, env as testEnv } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pkg from "../package.json";
import { type Env, isSampled, serve, tick } from "../src/app";
import { sha256 } from "../src/cache";
import type { Config, Identify } from "../src/identity";
import worker from "../src/index";
import { actionResult, tree } from "./messages";

const stores = testEnv as unknown as {
	MIGRATIONS: D1Migration[];
	DB_ONE: D1Database;
	DB_TWO: D1Database;
	DB_NEW: D1Database;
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
		for (const table of ["files", "results", "state"]) await one.exec(`DELETE FROM ${table}`);
		await one.exec("INSERT INTO state DEFAULT VALUES");
	}
	for (const one of [stores.BUCKET_ONE, stores.BUCKET_TWO]) {
		const { objects } = await one.list();
		await one.delete(objects.map(({ key }) => key));
	}
	config = { readers: [{ name: "ann", sha256: await sha256(text("ann's token")) }] };
	const two: Config = { readers: [{ name: "bob", sha256: await sha256(text("bob's token")) }] };
	env = { ...stores, PROJECT_ONE: config, PROJECT_TWO: two };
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
const writer: Identify = async () => ({ name: "main", access: "write" });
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
/** The timer's last line about project one. */
const ran = () =>
	log.mock.calls
		.map(([line]: unknown[]) => JSON.parse(String(line)))
		.findLast((line: Record<string, unknown>) => line.kind === "timer" && line.project === "one");
const hashes = async (table: string) =>
	(await db.prepare(`SELECT hash FROM ${table} ORDER BY hash`).all<{ hash: string }>()).results.map((row) => row.hash);
const age = (table: string, hash: string, days: number) =>
	db.prepare(`UPDATE ${table} SET used = ${DAYS} - ?2 WHERE hash = ?1`).bind(hash, days).run();
const ACTION = "a".repeat(64);
const OTHER = "b".repeat(64);

describe("who may do what", () => {
	const path = `/one/cas/${ACTION}`;

	it("lets a reader read, with netrc's base64 or a URL login's base64url", async () => {
		expect((await ship(path, { headers: basic("ann's token") })).status).toBe(404);
		config.readers?.push({ name: "odd", sha256: await sha256(text("~~~???")) });
		const encoded = btoa("x:~~~???").replaceAll("+", "-").replaceAll("/", "_");
		expect(encoded).toMatch(/[-_]/);
		expect((await ship(path, { headers: { Authorization: `Basic ${encoded}` } })).status).toBe(404);
	});

	it("answers no token, a bad one, another project's and an unknown project alike", async () => {
		const answers = await Promise.all([
			ship(path),
			ship(path, { headers: basic("wrong") }),
			ship(path, { headers: basic("") }),
			ship(path, { headers: { Authorization: "Basic !" } }),
			ship(path, { headers: { Authorization: "Bearer ann's token" } }),
			ship(path, { headers: basic("bob's token") }),
			ship(`/nine/cas/${ACTION}`, { headers: basic("ann's token") }),
		]);
		expect(answers.map(({ status }) => status)).toEqual(answers.map(() => 401));
		expect(new Set(await Promise.all(answers.map((answer) => answer.text()))).size).toBe(1);
	});

	it("lets no read token write, whatever the config says", async () => {
		const bytes = small("mine");
		const init = { method: "PUT", body: bytes };
		const target = `/one/cas/${await sha256(bytes)}`;
		expect((await ship(target, { ...init, headers: basic("ann's token") })).status).toBe(403);
		expect((await ship(target, init)).status).toBe(401);
		Object.assign(config, { ci_rules: [{ access: "write" }] });
		Object.assign(config.readers?.[0] ?? {}, { access: "write" });
		expect((await ship(target, { ...init, headers: basic("ann's token") })).status).toBe(403);
		expect(await hashes("files")).toEqual([]);
	});

	it("logs one line per request, with the name and without the token", async () => {
		await ship(path, { headers: basic("ann's token") });
		expect(log).toHaveBeenCalledTimes(1);
		const line = String(log.mock.calls[0][0]);
		const told = { project: "one", who: "ann", kind: "cas", hash: ACTION, method: "GET", status: 404 };
		expect(JSON.parse(line)).toMatchObject(told);
		expect(line).not.toContain("token");
	});
});

describe("routes", () => {
	it.each([
		["GET", "/", 404],
		["GET", `/one/cas/${"A".repeat(64)}`, 404],
		["GET", `/one/cas/${"a".repeat(63)}`, 404],
		["GET", `/one/xy/${ACTION}`, 404],
		["GET", `/cas/${ACTION}`, 404],
		["DELETE", `/one/cas/${ACTION}`, 405],
		["HEAD", `/one/ac/${ACTION}`, 405],
	])("answers %s %s with %i", async (method, path, status) => {
		expect((await ship(path, { method })).status).toBe(status);
	});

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
		["PROJECT_MY_APP", { max_byte: 1 }, "ci_rules, not max_byte"],
	])("turns /healthz red and says why in the log for %s = %j", async (variable, value, reason) => {
		env = { ...env, [variable]: value, DB_MY_APP: stores.DB_TWO, BUCKET_MY_APP: stores.BUCKET_TWO };
		await tick(env);
		expect((await ship("/healthz")).status).toBe(503);
		expect(errors.mock.calls.flat()).toEqual([expect.stringContaining(reason), expect.stringContaining(reason)]);
	});

	it("keeps /healthz green when a project is added, and red if its timer does not run for 3 hours", async () => {
		await applyD1Migrations(stores.DB_NEW, stores.MIGRATIONS);
		env = { PROJECT_NEW: config, DB_NEW: stores.DB_NEW, BUCKET_NEW: stores.BUCKET_TWO };
		expect((await ship("/healthz")).status).toBe(200);
		await stores.DB_NEW.exec("UPDATE state SET last_run = last_run - 10900");
		expect((await ship("/healthz")).status).toBe(503);
	});

	it("says how to repair a state table without its row", async () => {
		await db.exec("DELETE FROM state");
		await tick(env);
		expect((await ship("/healthz")).status).toBe(503);
		expect((await put(`cas/${await sha256(small("a"))}`, small("a"))).status).toBe(503);
		expect((await put(`ac/${ACTION}`, actionResult([]))).status).toBe(503);
		const repair = expect.stringContaining("run INSERT INTO state DEFAULT VALUES");
		expect(errors.mock.calls.flat()).toEqual([repair, repair, repair, repair]);
	});

	it("answers /healthz red and says why when there is no project", async () => {
		const bare = await exports.default.fetch("https://cache.test/healthz");
		expect([bare.status, await bare.text()]).toEqual([
			503,
			"no project is configured, set a JSON variable PROJECT_<NAME>\n",
		]);
	});

	it("answers /healthz with the version, and red until every timer has run", async () => {
		expect((await ship("/healthz")).status).toBe(503);
		await tick(env);
		const green = await ship("/healthz");
		expect([green.status, await green.json()]).toEqual([
			200,
			{ version: pkg.version, seconds_since_last_run: expect.any(Number), projects_over_budget: 0 },
		]);
		await stores.DB_TWO.exec("UPDATE state SET last_run = last_run - 10900");
		const red = await ship("/healthz");
		expect([red.status, await red.json()]).toEqual([503, expect.objectContaining({ version: pkg.version })]);
	});
});

describe("files", () => {
	it.each([
		["small, in the row", small("hello"), 0],
		["large, in R2", large("hello"), 1],
	])("stores one once and serves it: %s", async (_, bytes, objects) => {
		const hash = await store(bytes);
		await store(bytes);
		expect(await keys()).toHaveLength(objects);
		const response = await get(`cas/${hash}`);
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
	});

	it.each([
		["small", small("hello")],
		["large", large("hello")],
	])("refuses bytes with another hash: %s", async (_, bytes) => {
		expect((await put(`cas/${ACTION}`, bytes)).status).toBe(400);
		expect([await hashes("files"), await keys()]).toEqual([[], []]);
	});

	it("wants a Content-Length", async () => {
		const request = new Request(`https://cache.test/one/cas/${ACTION}`, { method: "PUT", body: small("x") });
		request.headers.delete("Content-Length");
		expect((await send(request)).status).toBe(411);
	});

	it("keeps one object when a file is sent many times at once", async () => {
		const bytes = large("twins");
		const [hash] = await Promise.all([store(bytes), store(bytes), store(bytes), store(bytes)]);
		expect(await keys()).toHaveLength(1);
		expect((await get(`cas/${hash}`)).status).toBe(200);
	});

	it("drops an object someone deleted by hand, and the results that name it", async () => {
		const lost = await store(large("lost"));
		const kept = await store(small("kept"));
		await put(`ac/${ACTION}`, actionResult([lost, kept]));
		await put(`ac/${OTHER}`, actionResult([kept]));
		await bucket.delete(await keys());
		expect((await get(`cas/${lost}`)).status).toBe(404);
		expect(errors).toHaveBeenCalledTimes(1);
		expect([await hashes("results"), await hashes("files")]).toEqual([[OTHER], [kept]]);
	});
});

describe("results", () => {
	it("serves a result back byte for byte", async () => {
		const body = actionResult([await store(small("a")), await store(large("b"))], [], "note");
		expect((await put(`ac/${ACTION}`, body)).status).toBe(200);
		expect(new Uint8Array(await (await get(`ac/${ACTION}`)).arrayBuffer())).toEqual(body);
		expect((await get(`ac/${OTHER}`)).status).toBe(404);
	});

	it.each([5, 20_000])("opens a tree, in a row or in R2 (name of %i)", async (length) => {
		const [a, b] = [small("a"), small("b")];
		const dir = await store(tree([await sha256(a), await sha256(b)], "n".repeat(length)));
		await store(a);
		expect((await put(`ac/${ACTION}`, actionResult([], [dir]))).status).toBe(409);
		expect(await hashes("results")).toEqual([]);
		await store(b);
		expect((await put(`ac/${ACTION}`, actionResult([], [dir]))).status).toBe(200);
	});

	it("refuses one that names a missing file or tree, and lets the empty file pass", async () => {
		expect((await put(`ac/${ACTION}`, actionResult([OTHER]))).status).toBe(409);
		expect((await put(`ac/${ACTION}`, actionResult([], [OTHER]))).status).toBe(409);
		expect((await put(`ac/${ACTION}`, actionResult([await sha256(small(""))]))).status).toBe(200);
	});

	it("refuses what is not a result, or names a tree that is not one", async () => {
		expect((await put(`ac/${ACTION}`, small("\x0b"))).status).toBe(400);
		const notTree = await store(small("\x0b"));
		expect((await put(`ac/${ACTION}`, actionResult([], [notTree]))).status).toBe(400);
	});

	it("takes 10,000 files, and not one more", async () => {
		const names = JSON.stringify(Array.from({ length: 10_001 }, (_, i) => i.toString(16).padStart(64, "0")));
		await db
			.prepare("INSERT INTO files (hash, data, size, db, used) SELECT value, x'', 0, 500, 0 FROM json_each(?1)")
			.bind(names)
			.run();
		const files = await hashes("files");
		expect((await put(`ac/${ACTION}`, actionResult(files.slice(1)))).status).toBe(200);
		const many = await put(`ac/${ACTION}`, actionResult(files));
		expect([many.status, await many.text()]).toEqual([413, expect.stringMatching(/ 10000 files, .*no-remote-cache-/)]);
	});

	it("says which size is too large", async () => {
		const long = await put(`ac/${ACTION}`, new Uint8Array(1024 * 1024 + 1));
		expect([long.status, await long.text()]).toEqual([
			413,
			expect.stringMatching(/result .* 1 MiB, .*no-remote-cache-/),
		]);
		const dir = await store(new Uint8Array(16 * 1024 * 1024 + 1));
		const wide = await put(`ac/${ACTION}`, actionResult([], [dir]));
		expect([wide.status, await wide.text()]).toEqual([
			413,
			expect.stringMatching(/directory .* 16 MiB, .*no-remote-cache-/),
		]);
	});

	it("writes a use down once a day, and then for the files too", async () => {
		const file = await store(small("a"));
		await put(`ac/${ACTION}`, actionResult([file]));
		const days = `SELECT ${DAYS} - r.used AS result, ${DAYS} - f.used AS file FROM results r, files f`;
		for (const [before, after] of [
			[0, 0],
			[1, 0],
		]) {
			await age("results", ACTION, before);
			await age("files", file, before);
			expect((await get(`ac/${ACTION}`)).status).toBe(200);
			expect(await db.prepare(days).first()).toEqual({ result: after, file: after });
		}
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
			first: () => real({ sql, args }, TODAY).first(),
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

describe("caps", () => {
	it.each([
		["emptying = 1, full = 1, puts = 9", ["is being emptied", "is being emptied", "is being emptied"]],
		["full = 1, puts = 9", ["is full,", "is full,", "is full,"]],
		["puts = 9, bytes = 90000", ["stored", "higher max_puts", "stored"]],
		["bytes = 90000", ["stored", "does not fit under max_bytes, raise it", "stored"]],
	])("says what refused a small file, a large one and a result: %s", async (columns, reasons) => {
		Object.assign(config, { max_bytes: 100_000, max_puts: 9 });
		await db.exec(`UPDATE state SET ${columns}`);
		const [a, b] = [small("a"), large("b")];
		const answers = [
			await put(`cas/${await sha256(a)}`, a),
			await put(`cas/${await sha256(b)}`, b),
			await put(`ac/${ACTION}`, actionResult([])),
		];
		expect(answers.map(({ status }) => status)).toEqual(reasons.map((reason) => (reason === "stored" ? 200 : 507)));
		const told = log.mock.calls.map(([line]: unknown[]) => JSON.parse(String(line)).outcome);
		expect(told).toEqual(reasons.map((reason) => expect.stringContaining(reason)));
	});

	it("says that an emptying began while a large file was on its way", async () => {
		const bytes = large("late");
		env.BUCKET_ONE = {
			put: async (...args: Parameters<R2Bucket["put"]>) => {
				await db.exec("UPDATE state SET emptying = 1");
				return bucket.put(...args);
			},
			delete: (key: string) => bucket.delete(key),
		};
		const response = await put(`cas/${await sha256(bytes)}`, bytes);
		expect([response.status, await response.text()]).toEqual([507, expect.stringContaining("is being emptied")]);
		expect(await keys()).toEqual([]);
	});

	it("refuses a large file over max_bytes, and one over max_puts until the month ends", async () => {
		Object.assign(config, { max_bytes: 50_000, max_puts: 3 });
		await store(large("1"));
		await store(large("2"));
		const third = large("3");
		expect((await put(`cas/${await sha256(third)}`, third)).status).toBe(507);
		config.max_bytes = 100_000;
		await store(third);
		const fourth = large("4");
		expect((await put(`cas/${await sha256(fourth)}`, fourth)).status).toBe(507);
		await store(large("1"));
		await db.exec("UPDATE state SET month = '2020-01'");
		await tick(env);
		await store(fourth);
	});

	it("evicts to 80%, the longest unused first, results with their files", async () => {
		config.max_bytes = 100_000;
		const files: string[] = [];
		for (let i = 0; i < 5; i++) files.push(await store(large(`${i}`)));
		await put(`ac/${ACTION}`, actionResult([files[0]]));
		await put(`ac/${OTHER}`, actionResult([files[1]]));
		for (const [i, days] of [9, 8, 7, 6, 0].entries()) await age("files", files[i], days);
		await age("results", ACTION, 9);
		await age("results", OTHER, 8);
		await tick(env);
		expect(await hashes("files")).toEqual(files.slice(1).sort());
		expect(await hashes("results")).toEqual([OTHER]);
		expect(await keys()).toHaveLength(4);
		expect((await state())?.bytes).toBe(80_000);
	});

	it("evicts more rows than one statement takes", async () => {
		config.max_bytes = 100_000;
		for (let i = 0; i < 5; i++) await store(large(`${i}`));
		const names = JSON.stringify(Array.from({ length: 2500 }, (_, i) => i.toString(16).padStart(64, "0")));
		for (const [table, columns, values] of [
			["files", "data, size", "x'', 0"],
			["results", "body, files", "x'', '[]'"],
		]) {
			await db
				.prepare(`INSERT INTO ${table} (hash, ${columns}, db, used) SELECT value, ${values}, 500, 1 FROM json_each(?1)`)
				.bind(names)
				.run();
		}
		await tick(env);
		expect([(await hashes("files")).length, (await hashes("results")).length]).toEqual([5, 0]);
	});

	it("recovers by itself when three days of uploads fill it", async () => {
		config.max_bytes = 100_000;
		const files: string[] = [];
		for (let i = 0; i < 5; i++) files.push(await store(large(`${i}`)));
		for (const [i, days] of [2, 2, 1, 1, 0].entries()) await age("files", files[i], days);
		const next = large("next");
		const path = `cas/${await sha256(next)}`;
		expect((await put(path, next)).status).toBe(507);
		await tick(env);
		expect((await put(path, next)).status).toBe(200);
		expect(await hashes("files")).toEqual([...files.slice(2), await sha256(next)].sort());
		expect((await state())?.full).toBe(0);
	});

	it("closes when all that is over the cap is younger than 2 days, serves on, and opens again", async () => {
		const file = await store(small("a"));
		await db.prepare(`UPDATE files SET db = 1600000000, used = ${DAYS} - 1`).run();
		await tick(env);
		expect(ran()).toMatchObject({ full: 1, r2_bytes: 0, d1_bytes: 1.6e9, max_d1_bytes: 1.5e9 });
		expect(await hashes("files")).toEqual([file]);
		expect((await put(`cas/${await sha256(small("b"))}`, small("b"))).status).toBe(507);
		expect((await put(`ac/${ACTION}`, actionResult([file]))).status).toBe(507);
		expect((await get(`cas/${file}`)).status).toBe(200);
		await age("files", file, 2);
		await tick(env);
		expect(ran()).toMatchObject({ full: 0, d1_bytes: 0, deleted: 1 });
		await store(small("b"));
		expect(await hashes("files")).toEqual([await sha256(small("b"))]);
	});
});

describe("the month's requests", () => {
	const LIMIT = 10_000;
	const spend = (requests: number) => db.prepare("UPDATE state SET requests = ?1").bind(requests).run();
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
		const down = { bind: () => ({ run: () => Promise.reject(new Error("no count")) }) };
		env.DB_ONE = {
			prepare: (sql: string) => (sql.includes("requests + ?1") ? down : db.prepare(sql)),
			batch: (statements: D1PreparedStatement[]) => db.batch(statements),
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

describe("timer", () => {
	it("logs the state after its run with the caps, and D1's bytes only when it counted", async () => {
		Object.assign(config, { max_bytes: 100_000, max_puts: 7 });
		await store(large("a"));
		const now = { full: 0, emptying: 0, r2_bytes: 20_000, max_bytes: 100_000, puts: 1, max_puts: 7 };
		await db.exec("UPDATE state SET month = strftime('%Y-%m', 'now')");
		await tick(env);
		expect(ran()).toMatchObject({ ...now, d1_bytes: 500 });
		await tick(env);
		expect(ran()).toMatchObject(now);
		expect(ran()).not.toHaveProperty("d1_bytes");
	});

	it("logs an emptying that it could not finish", async () => {
		await store(small("a"));
		await db.exec("UPDATE state SET emptying = 1");
		// Stands for a run that is stopped, or overtaken, before the last file is gone.
		env.DB_ONE = {
			prepare: (sql: string) => db.prepare(sql.startsWith("DELETE FROM files") ? sql.replace("<= ?1", "< 0") : sql),
			batch: (statements: D1PreparedStatement[]) => db.batch(statements),
		};
		await tick(env);
		expect(ran()).toMatchObject({ emptying: 1 });
	});

	it("empties a project: closed at once, open after the next run", async () => {
		const [a, b] = [await store(small("a")), await store(large("b"))];
		await put(`ac/${ACTION}`, actionResult([a, b]));
		await db.exec("UPDATE state SET emptying = 1");
		for (const path of [`ac/${ACTION}`, `cas/${a}`, `cas/${b}`]) expect((await get(path)).status).toBe(404);
		expect((await put(`cas/${a}`, small("a"))).status).toBe(507);
		expect((await put(`cas/${b}`, large("b"))).status).toBe(507);
		expect((await put(`ac/${ACTION}`, actionResult([]))).status).toBe(507);
		await tick(env);
		expect([await hashes("files"), await hashes("results"), await keys()]).toEqual([[], [], []]);
		expect(await state()).toMatchObject({ emptying: 0, bytes: 0 });
		await store(small("a"));
	});

	it("goes on to the next project after an error, and logs both", async () => {
		env.DB_ONE = undefined;
		await tick(env);
		expect(errors.mock.calls.flat().join()).toContain("DB_ONE");
		expect(log.mock.calls.flat().join()).toContain('"project":"two"');
	});

	it("leaves a young object without a row alone", async () => {
		await bucket.put(`${ACTION}/${crypto.randomUUID()}`, "x");
		await tick(env);
		expect(await keys()).toHaveLength(1);
	});

	it("sweeps an old object without a row, but only one whose key it could have made", async () => {
		const uuid = crypto.randomUUID();
		const kept = [
			ACTION,
			`${ACTION}/`,
			`${ACTION}/young`,
			`${ACTION}/${uuid}.bak`,
			`old/${ACTION}/${uuid}`,
			"notes.txt",
		];
		for (const key of [...kept, `${ACTION}/${uuid}`]) await bucket.put(key, "x");
		env.BUCKET_ONE = {
			delete: (gone: string[]) => bucket.delete(gone),
			list: async (options: R2ListOptions) => {
				const page = await bucket.list(options);
				return { ...page, objects: page.objects.map(({ key }) => ({ key, uploaded: new Date(0) })) };
			},
		};
		await tick(env);
		expect(ran()).toMatchObject({ strays: 1 });
		expect(await keys()).toEqual(kept.sort());
	});
});
