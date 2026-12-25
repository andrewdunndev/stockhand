// Breaks one rule at a time in a copy of this repository, and runs the tests there: for each probe in
// mutations.ts those over HTTP or the scripted ones, and the breaker's own for each of its. A test must notice
// every time.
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
import { apply, breakerProbes, otherProbes, probes, scripted } from "./mutations.ts";

/** So many copies are tested side by side, each with one simulator. */
const TOGETHER = 3;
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

let copies = 0;
/** Runs one project of vitest.config.ts on a changed copy. Returns the names of the cases that failed. */
async function vitest(project: string, change: (copy: string) => void, ...args: string[]): Promise<string[]> {
	const copy = join(tmp, `${++copies}`);
	mkdirSync(copy);
	for (const name of ["src", "test", "migrations", "package.json", "wrangler.jsonc", "vitest.config.ts"]) {
		cpSync(join(ROOT, name), join(copy, name), { recursive: true });
	}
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
			"--reporter=json",
			`--outputFile=${report}`,
			...args,
		],
		copy,
	);
	const failed = (JSON.parse(readFileSync(report, "utf8")) as Report).testResults
		.flatMap((file) => file.assertionResults)
		.filter((one) => one.status === "failed")
		.map((one) => one.title);
	// Red without a case is a program that did not start, which says nothing about the rule.
	if (!code !== !failed.length)
		throw new Error(`exit ${code}, but ${failed.length} cases failed:\n${output.slice(-3000)}`);
	rmSync(copy, { recursive: true, maxRetries: 3 });
	return failed;
}
interface Report {
	testResults: { assertionResults: { status: string; title: string }[] }[];
}
// Not the comparison with Rust, which would notice every change of SQL, nor the shipped programs' own tests, which are
// about their settings.
const files = readdirSync(import.meta.dirname).filter(
	(name) => name.endsWith(".test.ts") && !["local.test.ts", "sql.test.ts", "worker.test.ts"].includes(name),
);
const http = (change: (copy: string) => void) => vitest("http", change, ...files.map((name) => `test/${name}`));
const inside = (change: (copy: string) => void) => vitest("inside", change, "test/scripted.test.ts");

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
const jobs: [name: string, run: () => Promise<string[]>, green?: true][] = [
	["the source as it is, over HTTP", () => http(() => {}), true],
	["the source as it is, scripted", () => inside(() => {}), true],
	...Object.entries(all).map(([name, { file, edits }]): [string, () => Promise<string[]>] => [
		name,
		() =>
			(scripted.has(name) ? inside : http)((copy) => {
				const path = join(copy, "src", file);
				writeFileSync(path, apply(name, readFileSync(path, "utf8"), edits));
			}),
	]),
	...Object.keys(breakerProbes).map((name): [string, () => Promise<string[]>] => [name, () => breaker(name)]),
];

const wrong: string[] = [];
const next = jobs.values();
async function work() {
	for (const [name, run, green = false] of next) {
		const began = Date.now();
		const failed = await run().catch((error: Error) => error);
		const good = Array.isArray(failed) && !failed.length === green;
		if (!good) wrong.push(name);
		const found = Array.isArray(failed) ? (failed.length ? `red in "${failed[0]}"` : "green") : failed.message;
		console.log(`${good ? "" : "WRONG: "}${name}: ${found} (${Math.round((Date.now() - began) / 1000)} s)`);
	}
}
await Promise.all(Array.from({ length: TOGETHER }, work));
if (wrong.length) {
	console.error(`not as it must be: ${wrong.join(", ")}`);
	process.exit(1);
}
