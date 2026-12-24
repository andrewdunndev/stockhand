import type { Plugin } from "vite";

/** Text to find in src/cache.ts, what to put there, and how often it occurs. */
type Edit = [find: string | RegExp, replace: string, times?: number];

const CLOCK_TOUCH = `UPDATE files SET used = \${TODAY} WHERE used < \${TODAY} AND hash IN`;

/** Each breaks one rule of the cache. The race test must notice every one. */
export const mutations: Record<string, Edit[]> = {
	"the minimum age is 0": [["const GRACE = 2;", "const GRACE = 0;"]],
	"a result PUT does not count its files": [
		["AND (SELECT count(*) FROM files WHERE hash IN (SELECT value FROM json_each(?3))) = json_array_length(?3)", ""],
	],
	"files are evicted before results": [
		[/(\tfor \(;;\) \{\n\t\tconst \{ meta \}.*?\n\t\}\n)(\tfor \(;;\) \{\n\t\tconst \{ results.*?\n\t\}\n)/s, "$2$1"],
		[" AND NOT EXISTS (SELECT 1 FROM results WHERE used <= ?1)", ""],
	],
	"keys are stable": [["crypto.randomUUID()", '"00000000-0000-4000-8000-000000000000"']],
	"a result GET does not touch the files": [
		["p.db.prepare(TOUCH_FILES).bind(hash),\n\t\t\tread,", 'p.db.prepare("SELECT 1"),\n\t\t\tread,'],
	],
	"a result PUT does not touch the files": [
		["p.db.prepare(TOUCH_FILES).bind(hash),\n\t\tp.db", 'p.db.prepare("SELECT 1"),\n\t\tp.db'],
	],
	"the row is written before the object": [
		[/(\ttry \{\n\t\tawait p\.bucket\.put.*?\n\t\}\n)(\t\/\/ If this batch.*?\n\t\]\);\n)/s, "$2$1"],
	],
	"the sweep ignores age": [[".filter((object) => object.uploaded.getTime() / 1000 < now - 86400)", ""]],
	"the sweep takes what is not ours": [[".filter((object) => OUR_KEY.test(object.key))", ""]],
	// The next two go red only when midnight falls between two statements of a batch.
	"a result PUT touches the files first, by the clock": [
		["const [stored, , after]", "const [, stored, after]"],
		[
			/(const \[, stored, after\] = await p\.db\.batch<.*?>\(\[\n)(.*?)\t\tp\.db\.prepare\(TOUCH_FILES\)\.bind\(hash\),\n/s,
			`$1p.db.prepare(\`${CLOCK_TOUCH} (SELECT value FROM json_each(?1))\`).bind(files),\n$2`,
		],
	],
	"a result GET touches the files first, by the clock": [
		[
			/(\t\t\tp\.db\.prepare\(`UPDATE results.*?\n)\t\t\tp\.db\.prepare\(TOUCH_FILES\)\.bind\(hash\),\n/,
			`p.db.prepare(\`${CLOCK_TOUCH} (SELECT value FROM results, json_each(results.files) WHERE results.hash = ?1)\`).bind(hash),\n$1`,
		],
	],
	// And this one only when the clock is also set back.
	"files are touched by the clock, not to their result's day": [
		[
			/const TOUCH_FILES = `.*?`;/s,
			`const TOUCH_FILES = \`${CLOCK_TOUCH} (SELECT value FROM results, json_each(results.files) WHERE results.hash = ?1)\`;`,
		],
	],
	"a missing object drops a row by hash alone": [["AND key = ?2", "AND ?2 = ?2", 2]],
	"a result PUT does not check emptying": [
		[/(INSERT INTO results .*?FROM state WHERE) NOT emptying AND/s, "$1"],
		["AS spent, emptying, full FROM state", "AS spent, 0 AS emptying, full FROM state"],
	],
	"a file PUT does not check emptying": [
		["FROM state WHERE NOT emptying AND NOT full AND requests < ?4", "FROM state WHERE NOT full AND requests < ?4"],
		["FROM state WHERE NOT emptying ON CONFLICT", "FROM state WHERE true ON CONFLICT"],
	],
	// Goes red only if the race crosses the limit.
	"a file GET stops at the limit, not a tenth above": [["Math.floor(p.maxRequests * 1.1)", "p.maxRequests"]],
	"a run goes on after the emptying it served has ended": [[`AND \${EMPTYING} = ?2`, "AND ?2 = ?2", 2]],
};

/** Small limits, so that pages end and caps bite with a few dozen files. */
const scale: Edit[] = [
	["const PAGE = 1000;", "const PAGE = 3;"],
	["const D1_CAP = 1.5e9;", "const D1_CAP = 24_000;"],
];

/** Serves `src/*.ts?mutate=<name>` as a second copy of the source, scaled down and with that mutation. */
export function mutate(): Plugin {
	return {
		name: "mutate",
		enforce: "pre",
		transform(code, id) {
			const [path, query] = id.split("?");
			const name = new URLSearchParams(query).get("mutate");
			if (name === null) return;
			if (!path.endsWith("/src/cache.ts")) {
				return code.replace(/(from "\.\/\w+)"/g, `$1.ts?mutate=${encodeURIComponent(name)}"`);
			}
			let mutated = code.replace('from "./result"', `from "./result.ts?mutate=${encodeURIComponent(name)}"`);
			for (const [find, replace, times = 1] of [...scale, ...(mutations[name] ?? [])]) {
				const parts = typeof find === "string" ? mutated.split(find) : null;
				const found = parts
					? parts.length - 1
					: (mutated.match(new RegExp(find, `${(find as RegExp).flags}g`))?.length ?? 0);
				if (found !== times) throw new Error(`mutation "${name}" finds its text ${found} times, not ${times}: ${find}`);
				mutated = parts ? parts.join(replace) : mutated.replace(find, replace);
			}
			return mutated;
		},
	};
}
