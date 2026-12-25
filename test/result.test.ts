import { beforeEach, describe, expect, it } from "vitest";
import { actionResult, field, join } from "./messages.ts";
import { ACTION, FARM, hashes, invent, job, member, put, set, sha256, sql, text, told } from "./suite.ts";

// Written by Google's protobuf library from the published Remote Execution API schema,
// with every kind of field set, a negative exit code and inline contents among them.
const RESULT =
	"ElAKBW91dC94EkUKQDExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTEQrAIgARJWCgVvdXQveRJFCkAyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyEKwCKgZpbmxpbmUaUgoHb3V0L2RpchpFCkAzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzEKwCIAEg////////////ASoDcmF3MkUKQDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQQrAJCRQpANTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NRCsAkoHCgF3EgIIAWIGCgFzEgF4";
const TREE =
	"CqQBCkwKAWESRQpAYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYRCsAiABEkwKA3N1YhJFCkAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwEKwCGgYKAWwSAWESnAEKTgoBYhJJCkBiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiEICAgICAIApKCgFjEkUKQGNjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2MQrAI=";

const decode = (base64: string) => new Uint8Array(Buffer.from(base64, "base64"));
const of = (...digits: string[]) => digits.map((digit) => digit.repeat(64));
const key = (number: number) => `ac/${number.toString(16).padStart(64, "0")}`;
const NOTHING = new Uint8Array();

const PATHS = ["out/dir", "out/x", "out/y", "s"];
const OUTPUTS = [
	"exit code -1",
	`out/x: executable ${of("1")}, 300 bytes`,
	`out/y: file ${of("2")}, 300 bytes, inline aW5saW5l`,
	`out/dir: directory ${of("3")}, 300 bytes`,
	"s: symlink to x",
];

let last = 0;
/** Ann's result is stored, bob's is compared with it. Returns what the cache writes down, or null. */
async function between(first: Uint8Array<ArrayBuffer>, later: Uint8Array<ArrayBuffer>): Promise<string[][] | null> {
	const path = key(++last);
	expect((await put(path, first, { as: member("ann") })).status).toBe(200);
	const compared = await put(path, later, { as: member("bob") });
	const [row] = await sql(`SELECT differs FROM disagreements WHERE hash = '${path.slice(3)}'`);
	expect([compared.status, compared.headers.get("X-Stockhand-Confirmed")]).toEqual([200, row ? "!" : "bob"]);
	if (!row) return null;
	expect(text(String(row.differs)).length).toBeLessThanOrEqual(4096);
	return JSON.parse(String(row.differs));
}
/** What the cache keeps of the one result: the files it names, and a hash of its output paths. */
async function kept() {
	const [{ files, shape }] = await sql("SELECT files, shape FROM results");
	return { files: JSON.parse(String(files)), shape };
}
const shape = (...paths: string[]) => sha256(JSON.stringify(paths));

describe("parser", () => {
	it("finds outputs, trees, stdout and stderr in an ActionResult", async () => {
		await invent(of("1", "2", "4", "5", "6"));
		// Only a tree is opened, so the 6 shows which of them is one.
		await invent(of("3"), field(1, field(1, field(2, field(1, text(of("6")[0]))))));
		expect((await put(`ac/${ACTION}`, decode(RESULT))).status).toBe(200);
		expect(await kept()).toEqual({ files: of("1", "2", "4", "5", "3", "6"), shape: shape(...PATHS) });
		await set({ farm: FARM });
		expect(await between(NOTHING, decode(RESULT))).toEqual(
			[["exit code 0", "first"], ...OUTPUTS.map((line) => [line, "later"])].sort(),
		);
	});

	it("finds the files of a Tree's root and children, and not the child directories", async () => {
		await invent(of("a", "b", "c"));
		await invent(of("d"), decode(TREE));
		expect((await put(`ac/${ACTION}`, actionResult([], of("d")))).status).toBe(200);
		expect((await kept()).files).toEqual(of("d", "a", "b", "c"));
	});

	it("takes an action without outputs", async () => {
		expect((await put(`ac/${ACTION}`, NOTHING)).status).toBe(200);
		expect(await kept()).toEqual({ files: [], shape: shape() });
		await set({ farm: FARM });
		expect(await between(NOTHING, new Uint8Array([0x20, 1]))).toEqual([
			["exit code 0", "first"],
			["exit code 1", "later"],
		]);
	});

	it("refuses a message cut anywhere but between two fields", async () => {
		await invent(of("1", "2", "3", "4", "5"));
		const whole = decode(RESULT);
		const as = await job();
		const answers: Record<number, number> = {};
		for (let end = 1; end < whole.length; end++) {
			const { status } = await put(key(end), whole.slice(0, end), { as });
			answers[status] = (answers[status] ?? 0) + 1;
		}
		// The message has 9 fields, so 8 places between two.
		expect(answers).toEqual({ 200: 8, 400: whole.length - 1 - 8 });
	});

	it.each([
		["an output without a digest", [0x12, 0x03, 0x0a, 0x01, 0x61]],
		["a digest without a hash", [0x32, 0x02, 0x10, 0x01]],
		["a hash that is not SHA-256", [0x32, 0x03, 0x0a, 0x01, 0x61]],
		["a path that is not UTF-8", [0x62, 0x03, 0x0a, 0x01, 0xff]],
		["an unknown wire type", [0x0b]],
		["field 0", [0x02, 0x00]],
		["a number without an end", new Array(11).fill(0xff)],
		// Java cuts these: the first to exit_code's tag, the second to 0 or 2^63.
		["a tag of more than 32 bits", [0xa0, 0x80, 0x80, 0x80, 0x10, 0x01]],
		["a number of more than 64 bits", [0x20, ...new Array(9).fill(0x80), 0x02]],
	])("refuses %s", async (_, message) => {
		const refused = await put(`ac/${ACTION}`, new Uint8Array(message));
		expect(await told(refused)).toEqual([400, expect.stringMatching(/^not an ActionResult: /)]);
		expect(await hashes("results")).toEqual([]);
	});
});

describe("the difference between two results", () => {
	beforeEach(async () => {
		await set({ farm: FARM });
		await invent(of("a", "b"));
	});
	const [a, b] = of("a", "b");
	const plain = actionResult([a], [b]);
	const link = (number: number, target: string) => field(number, field(1, text("ln")), field(2, text(target)));

	it("is none for another time, worker, stdout, stderr or place of a symlink", async () => {
		const other = join(actionResult([a], [b], "stdout"), field(7, text("stderr")), field(9, field(1, text("worker"))));
		expect(await between(plain, other)).toBeNull();
		expect(await between(plain, join(plain, field(6, field(1, text(a))), field(8, field(1, text(b)))))).toBeNull();
		expect(await between(link(10, "x"), join(link(10, "x"), link(12, "x")))).toBeNull();
	});

	it.each([
		["a file's bytes", actionResult([a]), actionResult([b]), [`out: file ${a}, 0 bytes`, `out: file ${b}, 0 bytes`]],
		[
			"a directory",
			actionResult([], [a]),
			actionResult([], [b]),
			[`dir: directory ${a}, 0 bytes`, `dir: directory ${b}, 0 bytes`],
		],
		["a symlink", link(12, "x"), link(12, "y"), ["ln: symlink to x", "ln: symlink to y"]],
		["the exit code", NOTHING, new Uint8Array([0x20, 1]), ["exit code 0", "exit code 1"]],
	])("names %s", async (_, first, later, [was, is]) => {
		expect(await between(first, later)).toEqual([
			[was, "first"],
			[is, "later"],
		]);
	});

	it("names the executable bit, and a file that only one has", async () => {
		const file = (...more: Uint8Array[]) => field(2, field(1, text("out")), field(2, field(1, text(a))), ...more);
		const told = [
			[`out: executable ${a}, 0 bytes`, "later"],
			[`out: file ${a}, 0 bytes`, "first"],
		];
		expect(await between(file(), file(new Uint8Array([0x20, 1])))).toEqual(told);
		// 2^35 is true for Bazel too.
		expect(await between(file(), file(new Uint8Array([0x20, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01])))).toEqual(told);
		expect(await between(new Uint8Array(), file())).toEqual([[`out: file ${a}, 0 bytes`, "later"]]);
		// The same path twice must not hide one of them.
		expect(await between(file(), join(actionResult([b]), file()))).toEqual([[`out: file ${b}, 0 bytes`, "later"]]);
	});

	it.each([
		["file", 2, 2],
		["directory", 3, 3],
	])("names the size of a %s", async (what, output, digest) => {
		const of4 = field(output, field(1, text("out")), field(digest, field(1, text(a)), new Uint8Array([0x10, 4])));
		const of0 = field(output, field(1, text("out")), field(digest, field(1, text(a))));
		expect(await between(of0, of4)).toEqual([
			[`out: ${what} ${a}, 0 bytes`, "first"],
			[`out: ${what} ${a}, 4 bytes`, "later"],
		]);
	});

	it("names a path or target that differs only in a byte order mark, and inline contents", async () => {
		const file = (path: string, ...more: Uint8Array[]) =>
			field(2, field(1, text(path)), field(2, field(1, text(a))), ...more);
		expect(await between(file("out"), file("\ufeffout"))).toHaveLength(2);
		expect(await between(link(12, "x"), link(12, "\ufeffx"))).toHaveLength(2);
		expect(await between(file("out"), file("out", field(5, text("evil"))))).toEqual([
			[`out: file ${a}, 0 bytes, inline ZXZpbA==`, "later"],
			[`out: file ${a}, 0 bytes`, "first"],
		]);
		expect(await between(file("out"), file("out", field(5)))).toBeNull();
	});

	it("is at most 4 KB, and never empty", async () => {
		const long = field(12, field(1, text("\u0001".repeat(9000))), field(2, text("x")));
		const many = Array.from({ length: 200 }, (_, i) => field(12, field(1, text(`path/${i}`)), field(2, text("x"))));
		for (const later of [long, join(...many)]) {
			expect((await between(NOTHING, later))?.length).toBeGreaterThan(0);
		}
	});
});
