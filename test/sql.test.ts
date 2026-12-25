// The Rust core has a copy of every statement. Both must say the same.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const STATEMENT = /(["`])(\(?(?:SELECT|INSERT|UPDATE|DELETE|CASE|EXISTS|unixepoch|strftime|day <)[^"`]*)\1/g;
/** Every SQL text in these files, each once, whatever its white space. */
function statements(folder: string, ...files: string[]): string[] {
	const code = files.map((file) => readFileSync(join(import.meta.dirname, "..", folder, file), "utf8")).join("\n");
	return [...new Set([...code.matchAll(STATEMENT)].map(([, , text]) => text.replace(/\s+/g, " ")))].sort();
}

it("is the same SQL in Rust as in TypeScript", () => {
	const typescript = statements("src", "cache.ts", "usage.ts");
	expect(typescript.length).toBeGreaterThan(40);
	expect(statements("crates/stockhand-core/src", "cache.rs", "usage.rs", "sql.rs")).toEqual(typescript);
});
