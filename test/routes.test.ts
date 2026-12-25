import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import type { Config } from "../src/config.ts";
import { actionResult } from "./messages.ts";
import { MIGRATIONS } from "./server.ts";
import {
	ACTION,
	basic,
	bytes,
	CI,
	CI_MAIN,
	cache,
	DAYS,
	DROP,
	errors,
	FARM,
	hashes,
	large,
	member,
	OTHER,
	person,
	put,
	reader,
	send,
	set,
	sha256,
	small,
	sql,
	state,
	store,
	tick,
} from "./suite.ts";

const PATH = `/one/cas/${ACTION}`;
const ANN = { readers: [reader("ann")] };

describe("who may do what", () => {
	it("lets a reader read, with netrc's base64 or a URL login's base64url", async () => {
		expect((await send(PATH, { as: person("ann") })).status).toBe(404);
		await set({ readers: [{ name: "odd", sha256: sha256("~~~???") }] });
		const encoded = btoa("x:~~~???").replaceAll("+", "-").replaceAll("/", "_");
		expect(encoded).toMatch(/[-_]/);
		expect((await send(PATH, { as: `Basic ${encoded}` })).status).toBe(404);
	});

	it("answers no token, a bad one, another project's and an unknown project alike", async () => {
		const answers = await Promise.all([
			send(PATH, { as: null }),
			send(PATH, { as: basic("wrong") }),
			send(PATH, { as: basic("") }),
			send(PATH, { as: "Basic !" }),
			send(PATH, { as: "Bearer ann's token" }),
			send(PATH, { as: person("bob") }),
			send(`/nine/cas/${ACTION}`, { as: person("ann") }),
		]);
		expect(answers.map(({ status }) => status)).toEqual(answers.map(() => 401));
		expect(new Set(await Promise.all(answers.map((answer) => answer.text()))).size).toBe(1);
	});

	it("lets no read token write, whatever the config says", async () => {
		const body = small("mine");
		const write = async (as: string | null) => (await put(`cas/${sha256(body)}`, body, { as })).status;
		expect(await write(person("ann"))).toBe(403);
		expect(await write(null)).toBe(401);
		await set({ ci_rules: [{ access: "write" }] } as object);
		expect(await write(person("ann"))).toBe(403);
		await set({ readers: [{ ...reader("ann"), access: "write" }] } as object);
		expect(await write(person("ann"))).toBe(503);
		expect(await hashes("files")).toEqual([]);
	});

	it("logs one line per request, with the name and without the token", async () => {
		await send(PATH, { as: person("ann") });
		const lines = await cache.lines();
		const told = { project: "one", who: "ann", kind: "cas", hash: ACTION, method: "GET", status: 404 };
		expect(lines).toEqual([expect.objectContaining(told)]);
		expect(JSON.stringify(lines)).not.toContain("token");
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
		expect((await send(path, { method, as: null })).status).toBe(status);
	});

	it("says stored, then known", async () => {
		const outcome = (response: Response) => [response.status, response.headers.get("X-Stockhand-Outcome")];
		const uploads: [string, Uint8Array<ArrayBuffer>][] = [
			[`cas/${sha256(small("a"))}`, small("a")],
			[`cas/${sha256(large("b"))}`, large("b")],
			[`ac/${ACTION}`, actionResult([sha256(small("a"))])],
		];
		for (const [path, body] of uploads) {
			expect(outcome(await put(path, body))).toEqual([200, "stored"]);
			expect(outcome(await put(path, body))).toEqual([200, "known"]);
			expect(outcome(await send(`/one/${path}`, { as: person("ann") }))).toEqual([200, null]);
		}
		expect(outcome(await put(`cas/${OTHER}`, small("wrong")))).toEqual([400, null]);
	});

	it.each<[string, unknown, string]>([
		["PROJECT_MY_APP", { max_byte: 1 }, "removed, not max_byte"],
		["PROJECT_MY_APP", { max_rows: "5" }, "max_rows must be a whole number"],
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
		["PROJECT_MY_APP", { farm: [{ member: "ci", runners: [1] }] }, 'farm: "ci" cannot be a member'],
		["PROJECT_MY_APP", { farm: [{ member: "ann", runners: [], max_rows_day: null }] }, "max_rows_day must be a whole"],
		["PROJECT_MY_APP", { farm: [ann(1), ann(2)] }, "ann is there twice"],
		["PROJECT_MY_APP", { farm: [ann(1), { member: "bob", runners: [1] }] }, "runner 1 is there twice"],
		["PROJECT_MY_APP", { farm: [ann(1)], removed: ["ann"] }, "ann is in farm and in removed"],
		["PROJECT_MY_APP", { removed: [""] }, 'removed: "" cannot be a member'],
		["PROJECT_MY_APP", { removed: "ann" }, "removed must be a list"],
	])("turns /healthz red and says why in the log for %s = %j", async (_, value, reason) => {
		await cache.ask({ projects: { ...cache.plan().projects, "my-app": value as Config } });
		await tick();
		expect((await send("/healthz", { as: null })).status).toBe(503);
		const why = expect.stringContaining(reason);
		expect((await errors()).map(({ error }) => error)).toEqual([why, why]);
	});

	it("keeps /healthz green when a project is added, and red if its timer does not run for 3 hours", async () => {
		await cache.ask({ projects: { "my-app": ANN } });
		expect((await send("/healthz", { as: null })).status).toBe(200);
		await cache.ask({ project: "my-app", sql: ["UPDATE state SET last_run = last_run - 10900"] });
		expect((await send("/healthz", { as: null })).status).toBe(503);
	});

	it("says how to repair a state table without its row", async () => {
		await sql("DELETE FROM state");
		await tick();
		expect((await send("/healthz", { as: null })).status).toBe(503);
		expect((await put(`cas/${sha256(small("a"))}`, small("a"))).status).toBe(503);
		expect((await put(`ac/${ACTION}`, actionResult([]))).status).toBe(503);
		const repair = expect.stringContaining("run INSERT INTO state DEFAULT VALUES");
		expect((await errors()).map(({ error }) => error)).toEqual([repair, repair, repair, repair]);
	});

	it("answers /healthz with the version, and red until every timer has run", async () => {
		const both = async (sql: string) => {
			for (const project of ["one", "two"]) await cache.ask({ project, sql: [sql] });
		};
		await both("UPDATE state SET last_run = 0");
		expect((await send("/healthz", { as: null })).status).toBe(503);
		await tick();
		const green = await send("/healthz", { as: null });
		expect([green.status, await green.json()]).toEqual([
			200,
			{ version: pkg.version, seconds_since_last_run: expect.any(Number), projects_over_budget: 0 },
		]);
		await cache.ask({ project: "two", sql: ["UPDATE state SET last_run = last_run - 10900"] });
		const red = await send("/healthz", { as: null });
		expect([red.status, await red.json()]).toEqual([503, expect.objectContaining({ version: pkg.version })]);
	});
});

describe("/<project>/usage", () => {
	it("reads out everything beside its limit, and the price", async () => {
		await set({ max_bytes: 100_000, max_puts: 50 });
		const file = await store(large("a"));
		await put(`ac/${ACTION}`, actionResult([file]));
		await send(`/one/ac/${ACTION}`, { as: person("ann"), chance: 0 });
		await send(`/one/ac/${OTHER}`, { as: person("ann"), chance: 0 });
		await sql("UPDATE state SET full = 1");
		await set({ farm: FARM });
		await put(`cas/${sha256(small("b"))}`, small("b"), { as: member("bob"), chance: 0 });
		await sql("UPDATE state SET rows = 2000000, puts = 40");
		const response = await send("/one/usage", { as: person("ann") });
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
		expect((await send("/one/usage", { as: null })).status).toBe(401);
		expect((await send("/one/usage", { as: person("bob") })).status).toBe(401);
		expect((await send("/nine/usage", { as: person("ann") })).status).toBe(401);
		expect((await send("/two/usage", { as: person("bob"), chance: 0 })).status).toBe(200);
		const mine = await (await send("/one/usage", { as: person("ann") })).text();
		expect(mine).not.toMatch(/two|bob/);
	});

	it("still answers when every limit is reached, and is itself counted", async () => {
		await sql("UPDATE state SET requests = 9000000, rows = 9000000");
		expect((await send("/one/usage", { as: person("ann"), chance: 0 })).status).toBe(200);
		expect(await state()).toMatchObject({ requests: 9_001_000, gets: 0, hits: 0 });
	});

	it("has a path of its own even for a project with that name", async () => {
		await cache.ask({ projects: { usage: ANN } });
		const as = person("ann");
		expect((await send("/usage/usage", { as })).status).toBe(200);
		expect((await send(`/usage/ac/${ACTION}`, { as })).status).toBe(404);
		expect((await send("/usage", { as })).status).toBe(404);
	});
});

describe("a database of 0.1.0", () => {
	it("goes on with its rows after the migration alone", async () => {
		const old = async (...statements: string[]) => (await cache.ask({ project: "old", sql: statements })).rows;
		const [first, ...later] = MIGRATIONS;
		await old(...DROP, first);
		const [a, b] = [small("a"), large("b")];
		const [hashA, hashB] = [sha256(a), sha256(b)];
		const key = `${hashB}/${crypto.randomUUID()}`;
		const body = actionResult([hashA, hashB]);
		const hex = (data: Uint8Array) => `x'${Buffer.from(data).toString("hex")}'`;
		await cache.ask({ project: "old", objects: { [key]: new TextDecoder().decode(b) } });
		await old(
			`INSERT INTO files (hash, data, size, db, used) VALUES ('${hashA}', ${hex(a)}, 0, 501, ${DAYS} - 1)`,
			`INSERT INTO files (hash, key, size, db, used) VALUES ('${hashB}', '${key}', 20000, 500, ${DAYS} - 1)`,
			`INSERT INTO results (hash, body, files, db, used)
				VALUES ('${ACTION}', ${hex(body)}, '${JSON.stringify([hashA, hashB])}', 900, ${DAYS} - 1)`,
			"UPDATE state SET bytes = 20000, puts = 7, requests = 5000, month = strftime('%Y-%m', unixepoch(), 'unixepoch')",
		);
		const all = async () => [
			await old("SELECT hash, key, data, size, db, used FROM files ORDER BY hash"),
			await old("SELECT hash, body, files, db, used FROM results ORDER BY hash"),
		];
		const before = await all();
		expect(before.map((rows) => rows.length)).toEqual([2, 1]);

		await old(...later);
		expect(await all()).toEqual(before);
		expect(await state("old")).toMatchObject({
			...{ bytes: 20_000, puts: 7, requests: 5000 },
			...{ rows: 0, objects: 1, emptied: 0 },
		});

		await cache.ask({ projects: { old: { ci_rules: [CI, CI_MAIN], farm: FARM } } });
		const as = await member("ann", "old");
		expect(await bytes(await send(`/old/ac/${ACTION}`, { as }))).toEqual(body);
		for (const hash of [hashA, hashB]) expect((await send(`/old/cas/${hash}`, { as })).status).toBe(200);
		expect((await send(`/old/ac/${OTHER}`, { as, body })).status).toBe(200);
		await tick();
		expect(await old("SELECT writer FROM results ORDER BY hash")).toEqual([{ writer: "" }, { writer: "ann" }]);
		expect(await errors()).toEqual([]);
	});
});
