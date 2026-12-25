import { beforeEach, describe, expect, it } from "vitest";
import { actionResult, tree } from "./messages.ts";
import {
	ACTION,
	age,
	breaksTheStores,
	cache,
	DAYS,
	dump,
	errors,
	FARM,
	get,
	hashes,
	keys,
	large,
	lose,
	member,
	numbers,
	OTHER,
	put,
	send,
	set,
	sha256,
	small,
	sql,
	state,
	store,
	tick,
	told,
} from "./suite.ts";

const { WITHOUT } = process.env;
if (WITHOUT && WITHOUT !== "d1-bill") throw new Error(`WITHOUT can only be d1-bill, not ${WITHOUT}`);

describe("the month's requests", () => {
	const LIMIT = 10_000;
	const spend = (requests: number) => sql("DELETE FROM usage", `UPDATE state SET requests = ${requests}`);
	const requests = async (project?: string) => (await state(project)).requests;
	const said = async (status: number) => (await cache.lines()).filter((line) => line.status === status);
	/** Sends with the chance fixed: 0 always counts and logs, 1 never. */
	const roll = (chance: number, path: string, as?: string | null, body?: Uint8Array<ArrayBuffer>) =>
		send(`/${path}`, { as, body, chance });
	beforeEach(() => set({ max_requests: LIMIT }));

	it("serves below the limit, and at it refuses result reads and every upload, and changes nothing", async () => {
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
		const all = async () => [await dump("files"), await dump("results"), await keys()];
		const before = await all();
		const [small2, large2] = [small("new"), large("new")];
		const refused = [
			await get(`ac/${ACTION}`),
			await get(`ac/${OTHER}`),
			await put(`cas/${a}`, small("a")),
			await put(`cas/${b}`, large("b")),
			await put(`cas/${sha256(small2)}`, small2),
			await put(`cas/${sha256(large2)}`, large2),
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
		expect(await all()).toEqual(before);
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
		await roll(0, `one/cas/${ACTION}`, undefined, small("wrong bytes"));
		expect(await requests()).toBe(2000);
		await roll(1, `one/cas/${ACTION}`);
		expect((await roll(0, `one/cas/${ACTION}`, null)).status).toBe(401);
		expect([await requests(), await requests("two")]).toEqual([2000, 0]);
	});

	it("serves a chosen request though its count cannot be written, and logs that", async () => {
		const file = await store(small("a"));
		await sql("CREATE TRIGGER t BEFORE UPDATE OF requests ON state BEGIN SELECT RAISE(ABORT, 'no count'); END");
		expect((await roll(0, `one/cas/${file}`)).status).toBe(200);
		expect(await requests()).toBe(0);
		expect((await errors()).map(({ error }) => error)).toEqual([expect.stringContaining("no count")]);
	});

	it("chooses below 1 in 1,000, and not at it", async () => {
		await roll(0.00099, `one/cas/${ACTION}`);
		expect(await requests()).toBe(1000);
		await roll(0.001, `one/cas/${ACTION}`);
		expect(await requests()).toBe(1000);
	});

	it("leaves other projects alone, and opens with a higher limit or a new month", async () => {
		await spend(LIMIT);
		expect((await get(`ac/${ACTION}`)).status).toBe(507);
		expect((await roll(1, `two/ac/${ACTION}`)).status).toBe(404);
		await set({ max_requests: LIMIT + 1 });
		expect((await get(`ac/${ACTION}`)).status).toBe(404);
		await set({ max_requests: LIMIT });
		await tick();
		expect((await get(`ac/${ACTION}`)).status).toBe(404); // the first run began this month
		await spend(LIMIT);
		await tick();
		expect((await get(`ac/${ACTION}`)).status).toBe(507);
		await sql("UPDATE state SET month = '2020-01'");
		await tick();
		expect((await get(`ac/${ACTION}`)).status).toBe(404);
	});

	it("allows 3 million without a number of its own, and wants a whole one", async () => {
		await set({ max_requests: undefined });
		await spend(2_999_999);
		expect((await get(`ac/${ACTION}`)).status).toBe(404);
		await spend(3_000_000);
		expect((await get(`ac/${ACTION}`)).status).toBe(507);
		await set({ max_requests: 1.5 });
		expect((await get(`ac/${ACTION}`)).status).toBe(503);
	});

	it("logs a refusal only for a chosen request, and all else always", async () => {
		await spend(LIMIT * 1.1);
		for (const chance of [1, 0]) {
			await roll(chance, `one/ac/${ACTION}`);
			await roll(chance, `one/cas/${ACTION}`);
			await roll(chance, `one/cas/${ACTION}`, null);
			await roll(chance, "elsewhere");
			await roll(chance, `two/ac/${ACTION}`);
			const lines = [(await said(507)).length, (await said(401)).length, (await said(404)).length];
			expect(lines).toEqual(chance ? [0, 0, 1] : [2, 1, 3]);
		}
		expect((await said(507))[0]).toMatchObject({ project: "one", sampled: 1000 });
		expect((await said(401))[0]).toMatchObject({ sampled: 1000 });
		// A full cache is news, not a flood.
		await spend(0);
		await sql("UPDATE state SET full = 1");
		await cache.forget();
		await roll(1, `one/cas/${sha256(small("x"))}`, undefined, small("x"));
		expect(await said(507)).toHaveLength(1);
	});

	it("shows in the timer's line and in /healthz, which stays green", async () => {
		const over = async () => (await cache.lines()).filter((line) => line.over_budget === true);
		await tick();
		expect(await cache.lines()).toContainEqual(expect.objectContaining({ requests: 0, max_requests: LIMIT }));
		expect([await errors(), await over()]).toEqual([[], []]);
		await spend(LIMIT);
		await tick();
		const line = { project: "one", requests: LIMIT, max_requests: LIMIT };
		expect(await over()).toEqual([expect.objectContaining(line)]);
		const health = await send("/healthz", { as: null });
		expect([health.status, await health.json()]).toEqual([200, expect.objectContaining({ projects_over_budget: 1 })]);
	});
});

describe("the limits of a month and of a day", () => {
	const MONTH = "UPDATE state SET";
	const day = (who: string, column: string, number: number) =>
		sql(`INSERT INTO usage (who, day, ${column}) VALUES ('${who}', ${DAYS}, ${number})
			ON CONFLICT DO UPDATE SET ${column} = excluded.${column}`);
	/** Bob has less of a day than the project. */
	const farm = FARM.map((one) => (one.member === "bob" ? { ...one, max_requests_day: 50, max_rows_day: 60 } : one));
	beforeEach(() => set({ max_requests: 1000, max_rows: 2000 }));

	it.each([
		["this month's writes", () => sql(`${MONTH} rows = 2000`), "writes for this month .* higher max_rows"],
		["today's writes", () => day("*", "rows", 200), "writes for today .* higher max_rows"],
		["their own writes of today", () => day("bob", "rows", 60), "your .* writes for today .* higher max_rows_day"],
	])("stops everything that writes when %s are used up", async (_, use, reason) => {
		const [old, now] = [await store(small("old")), await store(large("now"))];
		await put(`ac/${ACTION}`, actionResult([old]));
		const alone = await store(large("alone"));
		await set({ farm });
		const bob = await member("bob");
		expect((await put(`ac/${OTHER}`, actionResult([now]), { as: member("ann") })).status).toBe(200);
		await age("files", old, 5);
		await age("results", ACTION, 5);
		await use();
		const all = async () => [await dump("files"), await dump("results"), await dump("disagreements"), await state()];
		const before = await all();
		const [small2, large2] = [small("new"), large("new")];
		const refused = [
			await put(`cas/${old}`, small("old"), { as: bob }),
			await put(`cas/${sha256(small2)}`, small2, { as: bob }),
			await put(`cas/${sha256(large2)}`, large2, { as: bob }),
			await put(`ac/${"c".repeat(64)}`, actionResult([now]), { as: bob }),
			await put(`ac/${ACTION}`, actionResult([old]), { as: bob }),
			await get(`ac/${ACTION}`, { as: bob }),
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
			expect((await get(path, { as: bob })).status).toBe(200);
		}
		expect((await put(`cas/${now}`, large("now"), { as: bob })).status).toBe(200);
		for (const files of [[now], [old]]) {
			expect((await put(`ac/${OTHER}`, actionResult(files), { as: bob })).status).toBe(200);
		}
		// A lost object's row stays, and that ends too.
		breaksTheStores();
		await lose(await keys());
		for (const lost of [now, alone]) expect((await get(`cas/${lost}`, { as: bob })).status).toBe(404);
		expect(await all()).toEqual(before);
	});

	it("opens for writes in a new month", async () => {
		await sql(`${MONTH} rows = 2000`);
		const path = `cas/${sha256(small("a"))}`;
		expect((await put(path, small("a"))).status).toBe(507);
		await sql(`${MONTH} month = '2020-01'`);
		await tick();
		expect((await put(path, small("a"))).status).toBe(200);
	});

	it("still lets the hourly run delete, and opens on another day", async () => {
		const old = await store(small("old"));
		await day("*", "rows", 200);
		await sql("UPDATE state SET emptying = 1");
		await tick();
		expect(await hashes("files")).toEqual([]);
		expect((await put(`cas/${old}`, small("old"))).status).toBe(507);
		await sql("UPDATE usage SET day = day - 1");
		expect((await put(`cas/${old}`, small("old"))).status).toBe(200);
	});

	it.each([
		["today's requests", "*", 100, "the project's requests for today .* higher max_requests"],
		["their own requests of today", "bob", 50, "your requests for today .* higher max_requests_day"],
	])("stops at %s, but serves files for a tenth more", async (_, who, number, reason) => {
		const file = await store(small("a"));
		await put(`ac/${ACTION}`, actionResult([file]));
		await set({ farm });
		const bob = await member("bob");
		await day(who, "requests", number - 1);
		expect((await get(`ac/${ACTION}`, { as: bob })).status).toBe(200);
		await day(who, "requests", number);
		const text = expect.stringMatching(new RegExp(`^${reason}`));
		expect(await told(await get(`ac/${ACTION}`, { as: bob }))).toEqual([507, text]);
		expect(await told(await put(`cas/${file}`, small("a"), { as: bob }))).toEqual([507, text]);
		expect((await get(`cas/${file}`, { as: bob })).status).toBe(200);
		await day(who, "requests", number * 1.1);
		expect(await told(await get(`cas/${file}`, { as: bob }))).toEqual([507, text]);
		// Another caller has a day of their own, and only that.
		expect((await get(`cas/${file}`)).status).toBe(who === "*" ? 507 : 200);
	});

	it("allows a tenth of max_puts a day, counted exactly, and all of max_bytes", async () => {
		await set({ max_puts: 20, max_bytes: 40_000 });
		await store(large("1"));
		await store(large("1"));
		await store(large("2"));
		const third = large("3");
		const path = `cas/${sha256(third)}`;
		await set({ max_bytes: 100_000 });
		expect(await told(await put(path, third))).toEqual([507, expect.stringContaining("large uploads for today")]);
		await sql("UPDATE state SET day = day - 1");
		await store(third);
		expect(await state()).toMatchObject({ puts: 3, puts_today: 1, objects: 3 });
	});

	it("deletes a member's day and the disagreements when they are 90 days old", async () => {
		for (const days of [89, 91]) {
			await sql(`INSERT INTO usage (who, day) VALUES ('*', ${DAYS} - ${days})`);
			await sql(`INSERT INTO disagreements VALUES ('${days}', 'bob', 'ann', '', '[]', ${DAYS} - ${days})`);
		}
		await tick();
		expect([(await dump("usage")).length, (await dump("disagreements")).map(({ hash }) => hash)]).toEqual([1, ["89"]]);
	});
});

describe("counting written rows", () => {
	const rows = async () => (await state())?.rows;
	/** Asks with the chance just below and just at `billed` in 1,000. */
	async function counts(billed: number, deed: (chance: number) => Promise<Response>) {
		await sql("UPDATE state SET rows = 0");
		expect((await deed(billed / 1000)).status).toBe(200);
		expect(await rows()).toBe(0);
		expect((await deed((billed - 0.5) / 1000)).status).toBe(200);
		expect(await rows()).toBe(1000);
	}
	const ask = async (path: string, chance: number, body?: Uint8Array<ArrayBuffer>) =>
		send(`/one/${path}`, { as: await member("bob"), body, chance });
	beforeEach(() => set({ farm: FARM }));

	it.skipIf(WITHOUT)(
		"takes a batch by the rows that D1 bills: 2 for a small file or a result, 3 for a large file",
		async () => {
			await counts(2, async (chance) => ask(`cas/${sha256(small(`${chance}`))}`, chance, small(`${chance}`)));
			await counts(2, (chance) => ask(`ac/${(chance * 1e4).toFixed().padStart(64, "0")}`, chance, actionResult([])));
			await counts(2, async (chance) => {
				// The reservation, 1 row, and the file's row, 2, are two batches.
				const body = large(`${chance}`);
				return ask(`cas/${sha256(body)}`, chance, body);
			});
		},
	);

	it("takes a touch by its size, and one of over 1,000 rows as it is", async () => {
		await sql(`${numbers(1100)} INSERT INTO files (hash, data, size, db, used)
			SELECT printf('%064x', i), x'', 0, 500, 0 FROM n`);
		await put(`ac/${ACTION}`, actionResult(await hashes("files")), { as: member("bob") });
		await sql("DELETE FROM usage");
		await sql("UPDATE state SET rows = 0");
		await age("results", ACTION, 1);
		await sql("UPDATE files SET used = used - 1");
		expect((await ask(`ac/${ACTION}`, 0.9999)).status).toBe(200);
		// D1 bills the index too.
		const touched = WITHOUT ? 1101 : 2202;
		expect(await rows()).toBe(touched);
		const [{ today }] = await sql(`SELECT ${DAYS} AS today`);
		expect(await dump("usage")).toEqual(["*", "bob"].map((who) => ({ who, day: today, requests: 0, rows: touched })));
		// Nothing written, nothing counted.
		expect((await ask(`ac/${ACTION}`, 0.001)).status).toBe(200);
		expect(await rows()).toBe(touched);
	});
});
