import { describe, expect, it } from "vitest";
import { actionResult, tree } from "./messages.ts";
import {
	ACTION,
	age,
	bytes,
	cache,
	DAY,
	DAYS,
	errors,
	get,
	hashes,
	job,
	keys,
	large,
	lose,
	numbers,
	OTHER,
	put,
	ran,
	set,
	sha256,
	small,
	sql,
	state,
	store,
	tick,
} from "./suite.ts";

describe("files", () => {
	it.each([
		["small, in the row", small("hello"), 0],
		["large, in R2", large("hello"), 1],
	])("stores one once and serves it: %s", async (_, body, objects) => {
		const hash = await store(body);
		await store(body);
		expect(await keys()).toHaveLength(objects);
		const response = await get(`cas/${hash}`);
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		expect(await bytes(response)).toEqual(body);
	});

	it.each([
		["small", small("hello")],
		["large", large("hello")],
	])("refuses bytes with another hash: %s", async (_, body) => {
		expect((await put(`cas/${ACTION}`, body)).status).toBe(400);
		expect([await hashes("files"), await keys()]).toEqual([[], []]);
	});

	it("wants a Content-Length", async () => {
		// A stream has no length that fetch could send.
		const stream = {
			method: "PUT",
			body: new Blob(["x"]).stream(),
			duplex: "half",
			headers: { Authorization: await job() },
		};
		expect((await fetch(`${cache.base()}/one/cas/${ACTION}`, stream as RequestInit)).status).toBe(411);
	});

	it("keeps one object when a file is sent many times at once", async () => {
		const body = large("twins");
		const [hash] = await Promise.all([store(body), store(body), store(body), store(body)]);
		expect(await keys()).toHaveLength(1);
		expect((await get(`cas/${hash}`)).status).toBe(200);
	});

	it("drops an object someone deleted by hand, and the results that name it", async () => {
		const lost = await store(large("lost"));
		const kept = await store(small("kept"));
		await put(`ac/${ACTION}`, actionResult([lost, kept]));
		await put(`ac/${OTHER}`, actionResult([kept]));
		await lose(await keys());
		expect((await get(`cas/${lost}`)).status).toBe(404);
		expect(await errors()).toHaveLength(1);
		expect([await hashes("results"), await hashes("files")]).toEqual([[OTHER], [kept]]);
	});
});

describe("results", () => {
	it("serves a result back byte for byte", async () => {
		const body = actionResult([await store(small("a")), await store(large("b"))], [], "note");
		expect((await put(`ac/${ACTION}`, body)).status).toBe(200);
		expect(await bytes(await get(`ac/${ACTION}`))).toEqual(body);
		expect((await get(`ac/${OTHER}`)).status).toBe(404);
	});

	it.each([5, 20_000])("opens a tree, in a row or in R2 (name of %i)", async (length) => {
		const [a, b] = [small("a"), small("b")];
		const dir = await store(tree([sha256(a), sha256(b)], "n".repeat(length)));
		await store(a);
		expect((await put(`ac/${ACTION}`, actionResult([], [dir]))).status).toBe(409);
		expect(await hashes("results")).toEqual([]);
		await store(b);
		expect((await put(`ac/${ACTION}`, actionResult([], [dir]))).status).toBe(200);
	});

	it("refuses one that names a missing file or tree, and lets the empty file pass", async () => {
		expect((await put(`ac/${ACTION}`, actionResult([OTHER]))).status).toBe(409);
		expect((await put(`ac/${ACTION}`, actionResult([], [OTHER]))).status).toBe(409);
		expect((await put(`ac/${ACTION}`, actionResult([sha256(small(""))]))).status).toBe(200);
	});

	it("refuses what is not a result, or names a tree that is not one", async () => {
		expect((await put(`ac/${ACTION}`, small("\x0b"))).status).toBe(400);
		const notTree = await store(small("\x0b"));
		expect((await put(`ac/${ACTION}`, actionResult([], [notTree]))).status).toBe(400);
	});

	it("takes 10,000 files, and not one more", async () => {
		await sql(`${numbers(10_001)} INSERT INTO files (hash, data, size, db, used)
			SELECT printf('%064x', i), x'', 0, 500, 0 FROM n`);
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
			expect(await sql(days)).toEqual([{ result: after, file: after }]);
		}
	});
});

describe("caps", () => {
	it.each([
		["emptying = 1, full = 1, puts = 9", ["is being emptied", "is being emptied", "is being emptied"]],
		["full = 1, puts = 9", ["is full,", "is full,", "is full,"]],
		["puts = 9, bytes = 90000", ["stored", "higher max_puts", "stored"]],
		["bytes = 90000", ["stored", "does not fit under max_bytes, raise it", "stored"]],
	])("says what refused a small file, a large one and a result: %s", async (columns, reasons) => {
		await set({ max_bytes: 100_000, max_puts: 9 });
		await sql(`UPDATE state SET ${columns}`);
		const [a, b] = [small("a"), large("b")];
		const answers = [
			await put(`cas/${sha256(a)}`, a),
			await put(`cas/${sha256(b)}`, b),
			await put(`ac/${ACTION}`, actionResult([])),
		];
		expect(answers.map(({ status }) => status)).toEqual(reasons.map((reason) => (reason === "stored" ? 200 : 507)));
		const told = (await cache.lines()).map(({ outcome }) => outcome);
		expect(told).toEqual(reasons.map((reason) => expect.stringContaining(reason)));
	});

	it("says that an emptying began while a large file was on its way", async () => {
		const late = large("late");
		// The reservation comes before the object.
		await sql("CREATE TRIGGER t AFTER UPDATE OF puts ON state BEGIN UPDATE state SET emptying = 1; END");
		const response = await put(`cas/${sha256(late)}`, late);
		expect([response.status, await response.text()]).toEqual([507, expect.stringContaining("is being emptied")]);
		expect(await keys()).toEqual([]);
	});

	it("refuses a large file over max_bytes, and one over max_puts until the month ends", async () => {
		await set({ max_bytes: 50_000, max_puts: 30 });
		await store(large("1"));
		await store(large("2"));
		const third = large("3");
		expect((await put(`cas/${sha256(third)}`, third)).status).toBe(507);
		await set({ max_bytes: 100_000 });
		await store(third);
		await sql("UPDATE state SET puts = 30, puts_today = 0");
		const fourth = large("4");
		expect((await put(`cas/${sha256(fourth)}`, fourth)).status).toBe(507);
		await store(large("1"));
		await sql("UPDATE state SET month = '2020-01'");
		await tick();
		await store(fourth);
	});

	it("evicts to 80%, the longest unused first, results with their files", async () => {
		await set({ max_bytes: 100_000 });
		const files: string[] = [];
		for (let i = 0; i < 5; i++) files.push(await store(large(`${i}`)));
		await put(`ac/${ACTION}`, actionResult([files[0]]));
		await put(`ac/${OTHER}`, actionResult([files[1]]));
		for (const [i, days] of [9, 8, 7, 6, 0].entries()) await age("files", files[i], days);
		await age("results", ACTION, 9);
		await age("results", OTHER, 8);
		await tick();
		expect(await hashes("files")).toEqual(files.slice(1).sort());
		expect(await hashes("results")).toEqual([OTHER]);
		expect(await keys()).toHaveLength(4);
		expect((await state())?.bytes).toBe(80_000);
	});

	it("evicts more rows than one statement takes", async () => {
		await set({ max_bytes: 100_000 });
		for (let i = 0; i < 5; i++) await store(large(`${i}`));
		for (const [table, columns, values] of [
			["files", "data, size", "x'', 0"],
			["results", "body, files", "x'', '[]'"],
		]) {
			await sql(`${numbers(2500)} INSERT INTO ${table} (hash, ${columns}, db, used)
				SELECT printf('%064x', i), ${values}, 500, 1 FROM n`);
		}
		await tick();
		expect([(await hashes("files")).length, (await hashes("results")).length]).toEqual([5, 0]);
	});

	it("recovers by itself when three days of uploads fill it", async () => {
		await set({ max_bytes: 100_000 });
		const files: string[] = [];
		for (let i = 0; i < 5; i++) files.push(await store(large(`${i}`)));
		for (const [i, days] of [2, 2, 1, 1, 0].entries()) await age("files", files[i], days);
		const next = large("next");
		const path = `cas/${sha256(next)}`;
		expect((await put(path, next)).status).toBe(507);
		await tick();
		expect((await put(path, next)).status).toBe(200);
		expect(await hashes("files")).toEqual([...files.slice(2), sha256(next)].sort());
		expect((await state())?.full).toBe(0);
	});

	it("closes when all that is over the cap is younger than 2 days, serves on, and opens again", async () => {
		const file = await store(small("a"));
		await sql(`UPDATE files SET db = 1600000000, used = ${DAYS} - 1`);
		await tick();
		expect(await ran()).toMatchObject({ full: 1, r2_bytes: 0, d1_bytes: 1.6e9, max_d1_bytes: 1.5e9 });
		expect(await hashes("files")).toEqual([file]);
		expect((await put(`cas/${sha256(small("b"))}`, small("b"))).status).toBe(507);
		expect((await put(`ac/${ACTION}`, actionResult([file]))).status).toBe(507);
		expect((await get(`cas/${file}`)).status).toBe(200);
		await age("files", file, 2);
		await tick();
		expect(await ran()).toMatchObject({ full: 0, d1_bytes: 0, deleted: 1 });
		await store(small("b"));
		expect(await hashes("files")).toEqual([sha256(small("b"))]);
	});
});

describe("timer", () => {
	it("logs the state after its run with the caps, and D1's bytes only when it counted", async () => {
		await set({ max_bytes: 100_000, max_puts: 7 });
		await store(large("a"));
		const now = { full: 0, emptying: 0, r2_bytes: 20_000, max_bytes: 100_000, puts: 1, max_puts: 7 };
		await sql("UPDATE state SET month = strftime('%Y-%m', unixepoch(), 'unixepoch')");
		await tick();
		expect(await ran()).toMatchObject({ ...now, d1_bytes: 500 });
		await tick();
		expect(await ran()).toMatchObject(now);
		expect(await ran()).not.toHaveProperty("d1_bytes");
	});

	it("logs an emptying that it could not finish", async () => {
		await store(small("a"));
		await sql("UPDATE state SET emptying = 1");
		// Stands for a run that is stopped, or overtaken, before the last file is gone.
		await sql("CREATE TRIGGER t BEFORE DELETE ON files BEGIN SELECT RAISE(IGNORE); END");
		await tick();
		expect(await ran()).toMatchObject({ emptying: 1 });
	});

	it("empties a project: closed at once, open after the next run", async () => {
		const [a, b] = [await store(small("a")), await store(large("b"))];
		await put(`ac/${ACTION}`, actionResult([a, b]));
		await sql("UPDATE state SET emptying = 1");
		for (const path of [`ac/${ACTION}`, `cas/${a}`, `cas/${b}`]) expect((await get(path)).status).toBe(404);
		expect((await put(`cas/${a}`, small("a"))).status).toBe(507);
		expect((await put(`cas/${b}`, large("b"))).status).toBe(507);
		expect((await put(`ac/${ACTION}`, actionResult([]))).status).toBe(507);
		await tick();
		expect([await hashes("files"), await hashes("results"), await keys()]).toEqual([[], [], []]);
		expect(await state()).toMatchObject({ emptying: 0, bytes: 0 });
		await store(small("a"));
	});

	it("leaves a young object without a row alone", async () => {
		// Objects carry the real time.
		await cache.restart(0);
		await cache.ask({ objects: { [`${ACTION}/${crypto.randomUUID()}`]: "x" } });
		await tick();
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
		const all = [...kept, `${ACTION}/${uuid}`];
		await cache.ask({ objects: Object.fromEntries(all.map((key) => [key, "x"])) });
		await cache.ask({ ahead: (cache.plan().ahead ?? 0) + 2 * DAY });
		await tick();
		expect(await ran()).toMatchObject({ strays: 1 });
		expect(await keys()).toEqual(kept.sort());
	});
});
