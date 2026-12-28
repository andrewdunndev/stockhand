// Breaks one rule at a time in a copy of this repository, and runs the tests there: for each probe in
// mutations.ts those over HTTP or the scripted ones, and the breaker's own for each of its. A test must notice
// every time. `node test/probe.ts rust` does it to the Rust program, and with the race's mutations too, which for the
// Worker are in race.test.ts. RACE_SEEDS and RACE_STEPS are as there. `node test/probe.ts rust site` runs only the
// probes about a site in front of a cloud, `rust lookup` those about its lookups, each kind with its own tests, and
// `rust core` all others. One more word runs only the probes with that in their names.
import { spawn } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	apply,
	breakerProbes,
	type Edit,
	lookupProbes,
	mutations,
	otherProbes,
	probes,
	rustEdits,
	scripted,
	siteMutations,
	siteProbes,
} from "./mutations.ts";

/** So many copies are tested side by side, each with one simulator. */
const TOGETHER = 3;
const RUST = process.argv[2] === "rust";
const ONLY = RUST ? process.argv[3] : undefined;
const ROOT = join(import.meta.dirname, "..");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "probe-")));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));

function run(command: string, args: string[], cwd: string, env = {}): Promise<{ code: number | null; output: string }> {
	const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
	let output = "";
	for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (data) => (output += data));
	return new Promise((resolve, reject) => {
		child.on("error", reject).on("close", (code) => resolve({ code, output }));
	});
}

/** A copy of these parts of the repository. */
function copyTo(copy: string, names: string[]) {
	for (const name of names) cpSync(join(ROOT, name), join(copy, name), { recursive: true });
}

let copies = 0;
/** Runs one project of vitest.config.ts on a changed copy. Returns the names of the cases that failed. */
async function vitest(
	project: string,
	args: string[],
	change: (copy: string) => void = () => {},
	env = {},
): Promise<string[]> {
	const copy = join(tmp, `${++copies}`);
	mkdirSync(copy);
	copyTo(copy, ["src", "test", "migrations", "package.json", "wrangler.jsonc", "vitest.config.ts"]);
	symlinkSync(join(ROOT, "node_modules"), join(copy, "node_modules"));
	change(copy);
	const report = join(copy, "report.json");
	const { code, output } = await run(
		"node_modules/.bin/vitest",
		[
			"run",
			"--project",
			project,
			"--bail=1",
			"--maxWorkers=1",
			"--fsModuleCache=false",
			// Shows an error outside any case, which the JSON report leaves out.
			"--reporter=dot",
			"--reporter=json",
			`--outputFile.json=${report}`,
			...args,
		],
		copy,
		env,
	);
	const failed = (JSON.parse(readFileSync(report, "utf8")) as Report).testResults
		.flatMap((file) => file.assertionResults)
		.filter((one) => one.status === "failed")
		.map((one) => `${one.title}: ${one.failureMessages[0]?.split("\n")[0]}`);
	// Red without a case is a program that did not start, which says nothing about the rule.
	if (!code !== !failed.length)
		throw new Error(`exit ${code}, but ${failed.length} cases failed:\n${output.slice(-3000)}`);
	rmSync(copy, { recursive: true, maxRetries: 3 });
	return failed;
}
interface Report {
	testResults: { assertionResults: { status: string; title: string; failureMessages: string[] }[] }[];
}
// Not the comparison with Rust, which would notice every change of SQL, nor the shipped programs' own tests, which are
// about their settings, nor those of a site, which has probes of its own.
const files = readdirSync(import.meta.dirname).filter(
	(name) =>
		name.endsWith(".test.ts") && !["cloud", "local", "site", "sql", "worker"].includes(name.replace(".test.ts", "")),
);
const suite = files.map((name) => `test/${name}`);
const http = (change?: (copy: string) => void) => vitest("http", suite, change);
const inside = (change?: (copy: string) => void) => vitest("inside", ["test/scripted.test.ts"], change);

type Job = [name: string, run: (worker: number) => Promise<string[]>, green?: true];

/** What a site has beside the suite: a file of cases in Rust, and one over HTTP. */
const own = { site: ["upstream", "test/cloud.test.ts"], lookup: ["lookup", "test/site.test.ts"] };
type Test = "race" | "race site" | "scripted" | "http" | keyof typeof own;

/** Builds a changed program, and gives it to the race, to the scripted cases, to the suite or to the tests of a site. */
async function rust(worker: number, test: Test, name?: string, edits: Edit[] = []) {
	// One folder for each worker, so that what does not change is built once.
	const copy = join(tmp, `rust-${worker}`);
	rmSync(copy, { recursive: true, force: true });
	mkdirSync(copy);
	// Without their old times, or cargo would take the last probe's program for this one's.
	copyTo(copy, ["crates", "migrations", "Cargo.toml", "Cargo.lock", "rust-toolchain.toml"]);
	if (name) {
		const paths = ["core", "local"].flatMap((crate) => {
			const folder = join(copy, `crates/stockhand-${crate}/src`);
			return readdirSync(folder).map((name) => join(folder, name));
		});
		const mark = "\n// The next file.\n";
		const code = paths.map((path) => readFileSync(path, "utf8")).join(mark);
		const changed = apply(name, code, rustEdits[name] ?? edits).split(mark);
		for (const [i, path] of paths.entries()) writeFileSync(path, changed[i]);
	}
	const target = join(tmp, `target-${worker}`);
	const cargo = (...args: string[]) =>
		run("cargo", [...args, "--locked", "-p", "stockhand-test"], copy, { CARGO_TARGET_DIR: target });
	const { code, output } = await cargo(
		"build",
		...{
			race: ["--bin", "race", "--features", "small"],
			"race site": ["--bin", "race", "--features", "small"],
			scripted: ["--tests"],
			http: ["--bin", "stockhand-test"],
			site: ["--bin", "stockhand-test", "--test", "upstream"],
			lookup: ["--bin", "stockhand-test", "--test", "lookup"],
		}[test],
	);
	if (code) throw new Error(`it does not build:\n${output.slice(-3000)}`);
	const env = { TARGET: join(target, "debug/stockhand-test"), WITHOUT: "d1-bill" };
	if (test === "http") return vitest("http", suite, undefined, env);
	if (test !== "race" && test !== "race site") {
		const [cases, file] = test === "scripted" ? [test] : own[test];
		const { code, output } = await cargo("test", "--test", cases);
		const failed = [...output.matchAll(/^test (.*) \.\.\. FAILED$/gm)].map((one) => one[1]);
		if (!code !== !failed.length) throw new Error(`exit ${code}:\n${output.slice(-3000)}`);
		return file && !failed.length ? vitest("http", [file], undefined, env) : failed;
	}
	const { RACE_SEEDS = "40", RACE_STEPS = "1000" } = process.env;
	// It ends with the first seed that notices, as in race.test.ts.
	const size = name ? ["500", "2000"] : [RACE_SEEDS, RACE_STEPS];
	const raced = await run(join(target, "debug/race"), [...test.split(" ").slice(1), ...size], copy);
	const said = raced.output.trim();
	if (raced.code === 0) return [];
	// Anything else is a race that ended without a verdict.
	if (raced.code !== 1 || !said.startsWith("seed ")) throw new Error(`exit ${raced.code}:\n${said.slice(-3000)}`);
	return [said];
}

async function breaker(name: string): Promise<string[]> {
	const BREAKER = join(tmp, `breaker-${++copies}`);
	writeFileSync(
		BREAKER,
		apply(name, readFileSync(join(ROOT, "breaker/stockhand-breaker"), "utf8"), breakerProbes[name]),
	);
	const { code, output } = await run("node", ["--test", "--test-reporter=tap", "test/breaker.ts"], ROOT, { BREAKER });
	return code ? [...output.matchAll(/^ {4}not ok \d+ - (.*)$/gm)].map((one) => one[1]) : [];
}

const all = { ...otherProbes };
for (const [name, edits] of Object.entries(probes)) all[name] = { file: "cache.ts", edits };
const about = (test: Test, probes: Record<string, Edit[]>): Job[] => [
	[`the source as it is, ${test}`, (worker) => rust(worker, test), true],
	...Object.entries(probes).map(([name, edits]): Job => [name, (worker) => rust(worker, test, name, edits)]),
];
const sites: Record<string, Job[]> = {
	site: [
		...about("site", siteProbes),
		...about("race site", siteMutations).map(([name, ...rest]): Job => [`${name}, in the race`, ...rest]),
	],
	lookup: about("lookup", lookupProbes),
};
const core: Job[] = RUST
	? [
			["the source as it is, over HTTP", (worker) => rust(worker, "http"), true],
			["the source as it is, scripted", (worker) => rust(worker, "scripted"), true],
			["the source as it is, in the race", (worker) => rust(worker, "race"), true],
			...Object.entries(mutations).map(([name, edits]): Job => [name, (worker) => rust(worker, "race", name, edits)]),
			...Object.entries(all).map(
				([name, { edits }]): Job => [
					name,
					(worker) => rust(worker, scripted.has(name) ? "scripted" : "http", name, edits),
				],
			),
		]
	: [
			["the source as it is, over HTTP", () => http(), true],
			["the source as it is, scripted", () => inside(), true],
			...Object.entries(all).map(
				([name, { file, edits }]): Job => [
					name,
					() =>
						(scripted.has(name) ? inside : http)((copy) => {
							const path = join(copy, "src", file);
							writeFileSync(path, apply(name, readFileSync(path, "utf8"), edits));
						}),
				],
			),
			...Object.keys(breakerProbes).map((name): Job => [name, () => breaker(name)]),
		];

const wrong: string[] = [];
const some = process.argv[4] ?? "";
const kinds: Record<string, Job[]> = RUST ? { core, ...sites } : { core };
const jobs = (ONLY ? kinds[ONLY] : Object.values(kinds).flat()).filter(
	([name, , green]) => green || name.includes(some),
);
async function work(next: Iterable<Job>, worker: number) {
	for (const [name, run, green = false] of next) {
		const began = Date.now();
		const failed = await run(worker).catch((error: Error) => error);
		const good = Array.isArray(failed) && !failed.length === green;
		if (!good) wrong.push(name);
		const found = Array.isArray(failed) ? (failed.length ? `red in "${failed[0]}"` : "green") : failed.message;
		console.log(`${good ? "" : "WRONG: "}${name}: ${found} (${Math.round((Date.now() - began) / 1000)} s)`);
	}
}
// Alone, since some cases measure time and compilers beside them take it.
await work(
	jobs.filter(([, , green]) => green),
	0,
);
const next = jobs.filter(([, , green]) => !green).values();
await Promise.all(Array.from({ length: TOGETHER }, (_, worker) => work(next, worker)));
if (wrong.length) {
	console.error(`not as it must be: ${wrong.join(", ")}`);
	process.exit(1);
}
