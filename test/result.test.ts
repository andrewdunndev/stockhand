import { describe, expect, it } from "vitest";
import { difference, Malformed, readResult, readTree } from "../src/result";
import { actionResult, field, join } from "./messages";

// Written by Google's protobuf library from the published Remote Execution API schema,
// with every kind of field set, a negative exit code and inline contents among them.
const RESULT =
	"ElAKBW91dC94EkUKQDExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTEQrAIgARJWCgVvdXQveRJFCkAyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyEKwCKgZpbmxpbmUaUgoHb3V0L2RpchpFCkAzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzEKwCIAEg////////////ASoDcmF3MkUKQDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQQrAJCRQpANTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NRCsAkoHCgF3EgIIAWIGCgFzEgF4";
const TREE =
	"CqQBCkwKAWESRQpAYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYRCsAiABEkwKA3N1YhJFCkAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwEKwCGgYKAWwSAWESnAEKTgoBYhJJCkBiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiEICAgICAIApKCgFjEkUKQGNjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2MQrAI=";

const bytes = (base64: string) => Uint8Array.fromBase64(base64);
const of = (...digits: string[]) => digits.map((digit) => digit.repeat(64));

const PATHS = ["out/dir", "out/x", "out/y", "s"];
const OUTPUTS = [
	"exit code -1",
	`out/x: executable ${of("1")}, 300 bytes`,
	`out/y: file ${of("2")}, 300 bytes, inline aW5saW5l`,
	`out/dir: directory ${of("3")}, 300 bytes`,
	"s: symlink to x",
];

describe("parser", () => {
	it("finds outputs, trees, stdout and stderr in an ActionResult", () => {
		expect(readResult(bytes(RESULT))).toEqual({
			files: of("1", "2", "4", "5"),
			trees: of("3"),
			paths: PATHS,
			outputs: OUTPUTS,
		});
	});

	it("finds the files of a Tree's root and children, and not the child directories", () => {
		expect(readTree(bytes(TREE))).toEqual(of("a", "b", "c"));
	});

	it("takes an action without outputs", () => {
		expect(readResult(new Uint8Array())).toEqual({ files: [], trees: [], paths: [], outputs: ["exit code 0"] });
	});

	it("refuses a message cut anywhere but between two fields", () => {
		const whole = bytes(RESULT);
		let refused = 0;
		for (let end = 1; end < whole.length; end++) {
			try {
				readResult(whole.subarray(0, end));
			} catch (error) {
				expect(error).toBeInstanceOf(Malformed);
				refused++;
			}
		}
		// The message has 9 fields, so 8 places between two.
		expect(whole.length - 1 - refused).toBe(8);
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
	])("refuses %s", (_, message) => {
		expect(() => readResult(new Uint8Array(message))).toThrow(Malformed);
	});
});

describe("the difference between two results", () => {
	const text = (value: string) => new TextEncoder().encode(value);
	const between = (first: Uint8Array, later: Uint8Array) => {
		const json = difference(readResult(first), readResult(later));
		return json && JSON.parse(json);
	};
	const [a, b] = of("a", "b");
	const plain = actionResult([a], [b]);
	const link = (number: number, target: string) => field(number, field(1, text("ln")), field(2, text(target)));

	it("is none for another time, worker, stdout, stderr or place of a symlink", () => {
		const other = join(actionResult([a], [b], "stdout"), field(7, text("stderr")), field(9, field(1, text("worker"))));
		expect(between(plain, other)).toBeNull();
		expect(between(plain, join(plain, field(6, field(1, text(a))), field(8, field(1, text(b)))))).toBeNull();
		expect(between(link(10, "x"), join(link(10, "x"), link(12, "x")))).toBeNull();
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
		["the exit code", new Uint8Array(), new Uint8Array([0x20, 1]), ["exit code 0", "exit code 1"]],
	])("names %s", (_, first, later, [was, is]) => {
		expect(between(first, later)).toEqual([
			[was, "first"],
			[is, "later"],
		]);
	});

	it("names the executable bit, and a file that only one has", () => {
		const file = (...more: Uint8Array[]) => field(2, field(1, text("out")), field(2, field(1, text(a))), ...more);
		const told = [
			[`out: executable ${a}, 0 bytes`, "later"],
			[`out: file ${a}, 0 bytes`, "first"],
		];
		expect(between(file(), file(new Uint8Array([0x20, 1])))).toEqual(told);
		// 2^35 is true for Bazel too.
		expect(between(file(), file(new Uint8Array([0x20, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01])))).toEqual(told);
		expect(between(new Uint8Array(), file())).toEqual([[`out: file ${a}, 0 bytes`, "later"]]);
		// The same path twice must not hide one of them.
		expect(between(file(), join(actionResult([b]), file()))).toEqual([[`out: file ${b}, 0 bytes`, "later"]]);
	});

	it.each([
		["file", 2, 2],
		["directory", 3, 3],
	])("names the size of a %s", (what, output, digest) => {
		const of4 = field(output, field(1, text("out")), field(digest, field(1, text(a)), new Uint8Array([0x10, 4])));
		const of0 = field(output, field(1, text("out")), field(digest, field(1, text(a))));
		expect(between(of0, of4)).toEqual([
			[`out: ${what} ${a}, 0 bytes`, "first"],
			[`out: ${what} ${a}, 4 bytes`, "later"],
		]);
	});

	it("names a path or target that differs only in a byte order mark, and inline contents", () => {
		const file = (path: string, ...more: Uint8Array[]) =>
			field(2, field(1, text(path)), field(2, field(1, text(a))), ...more);
		expect(between(file("out"), file("\ufeffout"))).toHaveLength(2);
		expect(between(link(12, "x"), link(12, "\ufeffx"))).toHaveLength(2);
		expect(between(file("out"), file("out", field(5, text("evil"))))).toEqual([
			[`out: file ${a}, 0 bytes, inline ZXZpbA==`, "later"],
			[`out: file ${a}, 0 bytes`, "first"],
		]);
		expect(between(file("out"), file("out", field(5)))).toBeNull();
	});

	it("is at most 4 KB, and never empty", () => {
		const long = field(12, field(1, text("\u0001".repeat(9000))), field(2, text("x")));
		const many = Array.from({ length: 200 }, (_, i) => field(12, field(1, text(`path/${i}`)), field(2, text("x"))));
		for (const later of [long, join(...many)]) {
			const json = difference(readResult(new Uint8Array()), readResult(later)) ?? "";
			expect(new TextEncoder().encode(json).length).toBeLessThanOrEqual(4096);
			expect(JSON.parse(json).length).toBeGreaterThan(0);
		}
	});
});
