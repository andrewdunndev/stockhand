import { applyD1Migrations, createExecutionContext, type D1Migration, waitOnExecutionContext } from "cloudflare:test";
import { exports, env as testEnv } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pkg from "../package.json";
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
		expect((await ship(target, { ...init, headers: basic("ann's token") })).status).toBe(403);
		Object.assign(config.readers?.[0] ?? {}, { access: "write" });
		expect((await ship(target, { ...init, headers: basic("ann's token") })).status).toBe(503);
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

const ann = (runner: number) => ({ member: "ann", runners: [runner] });

describe("routes", () => {
	it.each([
		["GET", "/", 404],
		["GET", `/one/cas/${"A".repeat(64)}`, 404],
		["GET", `/one/cas/${"a".repeat(63)}`, 404],
		["GET", `/one/xy/${ACTION}`, 404],
		["GET", `/cas/${ACTION}`, 404],
		["DELETE", `/one/cas/${ACTION}`, 405],
		["HEAD", `/one/ac/${ACTION}`, 405],
		["PUT", "/one/usage", 405],
		["GET", "/one/usage/", 404],
		["GET", "/usage", 404],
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
		["PROJECT_MY_APP", { max_byte: 1 }, "removed, not max_byte"],
		["PROJECT_MY_APP", { max_rows: "5" }, "PROJECT_MY_APP: max_rows must be a whole number"],
		["PROJECT_MY_APP", { readers: {} }, "readers must be a list"],
		["PROJECT_MY_APP", { readers: [{ name: "ann", max_request_day: 1 }] }, "max_requests_day, not max_request_day"],
		[
			"PROJECT_MY_APP",
			{ readers: [{ name: "ann", max_requests_day: 0.5 }] },
			"max_requests_day must be a whole number",
		],
		["PROJECT_MY_APP", { readers: [{ name: "*" }] }, "readers: * is taken"],
		["PROJECT_MY_APP", { readers: [{ sha256: "" }] }, "readers: each needs a name"],
		["PROJECT_MY_APP", { farm: [{ member: "ann", runner: [1] }] }, "max_rows_day, not runner"],
		["PROJECT_MY_APP", { farm: [{ member: "ann", runners: ["1"] }] }, "must be a list of runner IDs"],
		["PROJECT_MY_APP", { farm: [{ member: "ci", runners: [1] }] }, 'farm: \\"ci\\" cannot be a member'],
		["PROJECT_MY_APP", { farm: [{ member: "ann", runners: [], max_rows_day: null }] }, "max_rows_day must be a whole"],
		["PROJECT_MY_APP", { farm: [ann(1), ann(2)] }, "ann is there twice"],
		["PROJECT_MY_APP", { farm: [ann(1), { member: "bob", runners: [1] }] }, "runner 1 is there twice"],
		["PROJECT_MY_APP", { farm: [ann(1)], removed: ["ann"] }, "ann is in farm and in removed"],
		["PROJECT_MY_APP", { removed: [""] }, 'removed: \\"\\" cannot be a member'],
		["PROJECT_MY_APP", { removed: "ann" }, "removed must be a list"],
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
		Object.assign(config, { max_bytes: 50_000, max_puts: 30 });
		await store(large("1"));
		await store(large("2"));
		const third = large("3");
		expect((await put(`cas/${await sha256(third)}`, third)).status).toBe(507);
		config.max_bytes = 100_000;
		await store(third);
		await db.exec("UPDATE state SET puts = 30, puts_today = 0");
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

describe("/<project>/usage", () => {
	it("reads out everything beside its limit, and the price", async () => {
		Object.assign(config, { max_bytes: 100_000, max_puts: 50 });
		const file = await store(large("a"));
		await put(`ac/${ACTION}`, actionResult([file]));
		await ask(`one/ac/${ACTION}`, as("ann", ""), undefined, 0);
		await ask(`one/ac/${OTHER}`, as("ann", ""), undefined, 0);
		await db.exec("UPDATE state SET full = 1");
		await ask(`one/cas/${await sha256(small("b"))}`, as("bob"), small("b"), 0);
		await db.exec("UPDATE state SET rows = 2000000, puts = 40");
		const response = await ship("/one/usage", { headers: basic("ann's token") });
		expect([response.status, response.headers.get("Content-Type")]).toEqual([200, "application/json"]);
		const read = (await response.json()) as { d1_bytes: number; dollars: { d1_storage: number; total: number } };
		const d1_storage = read.d1_bytes * 0.75e-9;
		expect(read).toEqual({
			...{ r2_bytes: 20_000, max_bytes: 100_000, r2_objects: 1, d1_bytes: expect.any(Number), max_d1_bytes: 1.5e9 },
			month: {
				...{ requests: 3000, max_requests: 3_000_000, rows: 2_000_000, max_rows: 5_000_000, puts: 40, max_puts: 50 },
				...{ gets: 2000, hits: 1000, refused: 1000, agreed: 0 },
			},
			today: {
				...{ max_requests: 300_000, max_rows: 500_000, puts: 1, max_puts: 5 },
				who: [
					{ who: "*", requests: 3000, rows: 0 },
					{ who: "ann", requests: 2000, rows: 0 },
					{ who: "bob", requests: 1000, rows: 0 },
				],
			},
			disagreements: 0,
			dollars: {
				requests: expect.closeTo(0.0009, 9),
				rows: 2,
				puts: expect.closeTo(0.00018, 9),
				r2_reads: expect.closeTo(0.00036, 9),
				r2_storage: expect.closeTo(0.00000037, 12),
				d1_storage: expect.closeTo(d1_storage, 12),
				total: expect.closeTo(2.00144037 + d1_storage, 9),
				prices_read: "2026-12-24",
				note: expect.stringContaining("without the plan's allowances"),
			},
		});
		expect(read.d1_bytes).toBeGreaterThan(20_000);
	});

	it("answers only who may read that project, and names no other", async () => {
		expect((await ship("/one/usage")).status).toBe(401);
		expect((await ship("/one/usage", { headers: basic("bob's token") })).status).toBe(401);
		expect((await ship("/nine/usage", { headers: basic("ann's token") })).status).toBe(401);
		await ask("two/usage", as("bob"), undefined, 0);
		const mine = await (await ship("/one/usage", { headers: basic("ann's token") })).text();
		expect(mine).not.toMatch(/two|bob/);
	});

	it("still answers when every limit is reached, and is itself counted", async () => {
		await db.exec("UPDATE state SET requests = 9000000, rows = 9000000");
		expect((await ask("one/usage", as("ann"), undefined, 0)).status).toBe(200);
		expect(await state()).toMatchObject({ requests: 9_001_000, gets: 0, hits: 0 });
	});

	it("has a path of its own even for a project with that name", async () => {
		env = { PROJECT_USAGE: config, DB_USAGE: db, BUCKET_USAGE: bucket };
		const headers = basic("ann's token");
		expect((await ship("/usage/usage", { headers })).status).toBe(200);
		expect((await ship(`/usage/ac/${ACTION}`, { headers })).status).toBe(404);
		expect((await ship("/usage", { headers })).status).toBe(404);
	});
});

describe("a database of 0.1.0", () => {
	it("goes on with its rows after the migration alone", async () => {
		const old = stores.DB_OLD;
		await applyD1Migrations(old, stores.MIGRATIONS.slice(0, 1));
		const [a, b] = [small("a"), large("b")];
		const [hashA, hashB] = [await sha256(a), await sha256(b)];
		const key = `${hashB}/${crypto.randomUUID()}`;
		await bucket.put(key, b);
		const body = actionResult([hashA, hashB]);
		const insert = (table: string, columns: string, ...values: unknown[]) =>
			old
				.prepare(`INSERT INTO ${table} (${columns}, used) VALUES (${values.map(() => "?").join()}, ${DAYS} - 1)`)
				.bind(...values)
				.run();
		await insert("files", "hash, data, size, db", hashA, a, 0, 501);
		await insert("files", "hash, key, size, db", hashB, key, 20_000, 500);
		await insert("results", "hash, body, files, db", ACTION, body, JSON.stringify([hashA, hashB]), 900);
		await old.exec("UPDATE state SET bytes = 20000, puts = 7, requests = 5000, month = strftime('%Y-%m', 'now')");
		const all = async (table: string, columns: string) =>
			(await old.prepare(`SELECT ${columns} FROM ${table} ORDER BY hash`).all()).results;
		const before = [
			await all("files", "hash, key, data, size, db, used"),
			await all("results", "hash, body, files, db, used"),
		];

		await applyD1Migrations(old, stores.MIGRATIONS);
		expect([
			await all("files", "hash, key, data, size, db, used"),
			await all("results", "hash, body, files, db, used"),
		]).toEqual(before);
		expect(await old.prepare("SELECT * FROM state").first()).toMatchObject({
			...{ bytes: 20_000, puts: 7, requests: 5000 },
			...{ rows: 0, objects: 1, emptied: 0 },
		});

		env.DB_ONE = old;
		const served = await ask(`one/ac/${ACTION}`, as("ann"));
		expect(new Uint8Array(await served.arrayBuffer())).toEqual(body);
		for (const hash of [hashA, hashB]) expect((await get(`cas/${hash}`)).status).toBe(200);
		expect((await ask(`one/ac/${OTHER}`, as("ann"), body)).status).toBe(200);
		await tick(env);
		expect((await all("results", "hash, writer")).map(({ writer }) => writer)).toEqual(["", "ann"]);
		expect(errors).not.toHaveBeenCalled();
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
