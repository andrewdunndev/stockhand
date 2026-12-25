import { beforeEach, describe, expect, it } from "vitest";
import { actionResult } from "./messages.ts";
import {
	ACTION,
	age,
	bytes,
	DAYS,
	dump,
	errors,
	FARM,
	get,
	hashes,
	job,
	member,
	OTHER,
	person,
	put,
	set,
	sha256,
	small,
	sql,
	state,
	store,
	text,
	tick,
} from "./suite.ts";

describe("a farm", () => {
	const result = (name: string, note = "") =>
		store(small(name), { as: member("ann") }).then((file) => actionResult([file], [], note));
	const by = (response: Response) => ["Writer", "Confirmed"].map((name) => response.headers.get(`X-Stockhand-${name}`));
	const path = `ac/${ACTION}`;
	beforeEach(() => set({ farm: FARM }));

	it("keeps the first result, and touches it and its files when another comes", async () => {
		const [first, later] = [await result("a", "first"), await result("a", "later")];
		for (const farm of [undefined, FARM]) {
			await set({ farm });
			const as = await (farm ? member("ann") : job());
			await sql("DELETE FROM results");
			expect((await put(path, first, { as })).status).toBe(200);
			await age("results", ACTION, 5);
			await sql("UPDATE files SET used = used - 5");
			expect((await put(path, later, { as })).status).toBe(200);
			expect(await bytes(await get(path))).toEqual(first);
			const used = `SELECT ${DAYS} - r.used AS result, ${DAYS} - f.used AS file FROM results r, files f`;
			expect(await sql(used)).toEqual([{ result: 0, file: 0 }]);
		}
	});

	it("notes the first member who agrees, once, and compares no more", async () => {
		const same = await result("a", "first");
		expect(by(await put(path, same, { as: member("ann") }))).toEqual(["ann", null]);
		expect(by(await put(path, same, { as: member("ann") }))).toEqual(["ann", null]);
		await set({ farm: undefined });
		expect(by(await put(path, same))).toEqual(["ann", null]);
		await set({ farm: FARM });
		expect(by(await put(path, await result("a", "later"), { as: member("bob"), chance: 0 }))).toEqual(["ann", "bob"]);
		expect(by(await put(path, await result("b"), { as: member("cid"), chance: 0 }))).toEqual(["ann", "bob"]);
		expect(by(await get(path))).toEqual(["ann", "bob"]);
		expect([(await state()).agreed, await dump("disagreements")]).toEqual([1000, []]);
		expect(await errors()).toEqual([]);
	});

	it("writes a difference down, says so in the log, answers 200 and keeps the first", async () => {
		const first = await result("a");
		await put(path, first, { as: member("ann") });
		expect(by(await put(path, await result("b"), { as: member("bob") }))).toEqual(["ann", "!"]);
		expect(by(await put(path, first, { as: member("cid") }))).toEqual(["ann", "!"]);
		expect(await bytes(await get(path))).toEqual(first);
		const [a, b] = [sha256(small("a")), sha256(small("b"))];
		const differs = [
			[`out: file ${a}, 0 bytes`, "first"],
			[`out: file ${b}, 0 bytes`, "later"],
		].sort();
		const shape = sha256(text('["out"]'));
		expect(await dump("disagreements")).toEqual([
			{
				...{ hash: ACTION, writer: "bob", first_writer: "ann", shape, day: expect.any(Number) },
				differs: JSON.stringify(differs),
			},
		]);
		expect(await errors()).toEqual([
			expect.objectContaining({
				...{ status: 200, hash: ACTION, who: "job of bob" },
				error: expect.stringContaining("bob sent another result than ann stored"),
			}),
		]);
	});

	it("says known when another member's result differs", async () => {
		const outcome = (response: Response) => [response.status, response.headers.get("X-Stockhand-Outcome")];
		expect(outcome(await put(path, await result("a"), { as: member("ann") }))).toEqual([200, "stored"]);
		expect(outcome(await put(path, await result("b"), { as: member("bob") }))).toEqual([200, "known"]);
	});

	it("does not compare with a result from before the farm", async () => {
		const [first, later] = [await result("a"), await result("b")];
		await set({ farm: undefined });
		expect((await put(path, first)).status).toBe(200);
		await set({ farm: FARM });
		expect(by(await put(path, later, { as: member("bob") }))).toEqual([null, null]);
		expect(await dump("disagreements")).toEqual([]);
	});

	it("treats a removed member's results as absent, replaces and deletes them, and keeps the files", async () => {
		const [first, later] = [await result("a", "poison"), await result("a", "good")];
		await put(path, first, { as: member("bob") });
		await put(`ac/${OTHER}`, first, { as: member("bob") });
		await put(path, first, { as: member("ann") });
		const epoch = async () => (await get(`cas/${OTHER}`)).headers.get("X-Stockhand-Epoch");
		const before = await epoch();
		await set({ farm: FARM.filter(({ member }) => member !== "bob"), removed: ["bob"] });
		expect(await epoch()).not.toBe(before);
		expect((await get(path)).status).toBe(404);
		expect(by(await put(path, later, { as: member("ann") }))).toEqual(["ann", null]);
		expect(await bytes(await get(path))).toEqual(later);
		expect(by(await get(path))).toEqual(["ann", null]);
		await tick();
		expect([await hashes("results"), (await hashes("files")).length]).toEqual([[ACTION], 1]);
	});

	it("does not count a removed member's confirmation, and takes another's", async () => {
		const same = await result("a");
		await put(path, same, { as: member("ann") });
		expect(by(await put(path, same, { as: member("bob") }))).toEqual(["ann", "bob"]);
		await set({ farm: FARM.filter(({ member }) => member !== "bob"), removed: ["bob"] });
		expect(by(await get(path))).toEqual(["ann", null]);
		expect(by(await put(path, same, { as: member("cid") }))).toEqual(["ann", "cid"]);
		expect(by(await get(path))).toEqual(["ann", "cid"]);
	});

	it("puts the epoch on every answer to a valid identity, and changes it at both ends of an emptying", async () => {
		const epochs = async () => {
			const answers = [
				await get(path),
				await get(`cas/${ACTION}`),
				await put(`cas/${ACTION}`, small("wrong")),
				await put(`cas/${ACTION}`, small("x"), { as: person("ann") }),
				await get("usage", { as: person("ann") }),
			];
			const all = new Set(answers.map(({ headers }) => headers.get("X-Stockhand-Epoch")));
			expect(all.size).toBe(1);
			return [...all][0];
		};
		await set({ farm: undefined });
		const seen = [await epochs()];
		expect(seen[0]).toMatch(/^[0-9a-f]{16}$/);
		await sql("UPDATE state SET emptying = 1");
		seen.push(await epochs());
		await tick();
		seen.push(await epochs());
		expect(new Set(seen).size).toBe(3);
		expect((await get(path, { as: null })).headers.get("X-Stockhand-Epoch")).toBeNull();
	});
});
