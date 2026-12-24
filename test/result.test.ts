import { describe, expect, it } from "vitest";
import { Malformed, readResult, readTree } from "../src/result";

// Written by Google's protobuf library from the published Remote Execution API schema,
// with every kind of field set, a negative exit code and inline contents among them.
const RESULT =
	"ElAKBW91dC94EkUKQDExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTEQrAIgARJWCgVvdXQveRJFCkAyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyEKwCKgZpbmxpbmUaUgoHb3V0L2RpchpFCkAzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzEKwCIAEg////////////ASoDcmF3MkUKQDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQQrAJCRQpANTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NTU1NRCsAkoHCgF3EgIIAWIGCgFzEgF4";
const TREE =
	"CqQBCkwKAWESRQpAYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYRCsAiABEkwKA3N1YhJFCkAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwEKwCGgYKAWwSAWESnAEKTgoBYhJJCkBiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiEICAgICAIApKCgFjEkUKQGNjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2MQrAI=";

const bytes = (base64: string) => Uint8Array.fromBase64(base64);
const of = (...digits: string[]) => digits.map((digit) => digit.repeat(64));

describe("parser", () => {
	it("finds outputs, trees, stdout and stderr in an ActionResult", () => {
		expect(readResult(bytes(RESULT))).toEqual({ files: of("1", "2", "4", "5"), trees: of("3") });
	});

	it("finds the files of a Tree's root and children, and not the child directories", () => {
		expect(readTree(bytes(TREE))).toEqual(of("a", "b", "c"));
	});

	it("takes an action without outputs", () => {
		expect(readResult(new Uint8Array())).toEqual({ files: [], trees: [] });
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
		["an unknown wire type", [0x0b]],
		["field 0", [0x02, 0x00]],
		["a number without an end", new Array(11).fill(0xff)],
	])("refuses %s", (_, message) => {
		expect(() => readResult(new Uint8Array(message))).toThrow(Malformed);
	});
});
