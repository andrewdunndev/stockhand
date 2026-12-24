import { applyD1Migrations, createExecutionContext, type D1Migration, waitOnExecutionContext } from "cloudflare:test";
import { exports, env as testEnv } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pkg from "../package.json";
import { type Env, serve, tick } from "../src/app";
import { sha256 } from "../src/cache";
import type { Config, Identify } from "../src/identity";
import worker from "../src/index";
import { actionResult, tree } from "./messages";

const stores = testEnv as unknown as {
	MIGRATIONS: D1Migration[];
	DB_ONE: D1Database;
	DB_TWO: D1Database;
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
		expect(JSON.parse(line)).toMatchObject({ project: "one", who: "ann", kind: "cas", method: "GET", status: 404 });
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
		expect((await ship(`/my-app/cas/${ACTION}`, { headers: basic("ann's token") })).status).toBe(503);
		expect(log.mock.lastCall?.[0]).toContain("BUCKET_MY_APP");
	});

	it("answers /healthz with the version, and red until every timer has run", async () => {
		const bare = await exports.default.fetch("https://cache.test/healthz");
		expect([bare.status, await bare.json()]).toEqual([200, { version: pkg.version, seconds_since_last_run: 0 }]);
		expect((await ship("/healthz")).status).toBe(503);
		await tick(env);
		expect((await ship("/healthz")).status).toBe(200);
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
		expect((await put(`ac/${ACTION}`, actionResult(files))).status).toBe(413);
		expect((await put(`ac/${ACTION}`, new Uint8Array(1024 * 1024 + 1))).status).toBe(413);
	});

	it("writes a use down only after 3 days, and then for the files too", async () => {
		const file = await store(small("a"));
		await put(`ac/${ACTION}`, actionResult([file]));
		const days = `SELECT ${DAYS} - r.used AS result, ${DAYS} - f.used AS file FROM results r, files f`;
		for (const [before, after] of [
			[2, 2],
			[3, 0],
		]) {
			await age("results", ACTION, before);
			await age("files", file, before);
			expect((await get(`ac/${ACTION}`)).status).toBe(200);
			expect(await db.prepare(days).first()).toEqual({ result: after, file: after });
		}
	});
});

describe("caps", () => {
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

	it("closes when all that is over the cap is younger than 4 days, serves on, and opens again", async () => {
		const file = await store(small("a"));
		await db.prepare(`UPDATE files SET db = 1600000000, used = ${DAYS} - 3`).run();
		await tick(env);
		expect(await hashes("files")).toEqual([file]);
		expect((await put(`cas/${await sha256(small("b"))}`, small("b"))).status).toBe(507);
		expect((await put(`ac/${ACTION}`, actionResult([file]))).status).toBe(507);
		expect((await get(`cas/${file}`)).status).toBe(200);
		await age("files", file, 4);
		await tick(env);
		await store(small("b"));
		expect(await hashes("files")).toEqual([await sha256(small("b"))]);
	});
});

describe("timer", () => {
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
		await bucket.put(`${ACTION}/young`, "x");
		await tick(env);
		expect(await keys()).toHaveLength(1);
	});
});
