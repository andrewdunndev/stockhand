// The Worker as it is shipped, for what test/worker.ts cannot show: how it reads its settings, and its timer.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { freePort, launch, type Program, until } from "./server.ts";
import { configure, dev, QUIET, WRANGLER } from "./start.ts";

const PATH = `cas/${"a".repeat(64)}`;
const SHIPPED = join(import.meta.dirname, "../src/index.ts");
const ANN = { readers: [{ name: "ann", sha256: createHash("sha256").update("ann's token").digest("hex") }] };
const headers = { Authorization: `Basic ${btoa("login:ann's token")}` };

let folder: string;
let program: Program | undefined;
beforeEach(() => {
	folder = mkdtempSync(join(tmpdir(), "stockhand-"));
});
afterEach(async () => {
	await stop();
	rmSync(folder, { recursive: true });
});
async function stop() {
	await program?.stop();
	program = undefined;
}

/** Starts it with these variables and stores. Each database gets its tables as the README says. */
async function run(vars: object, databases: string[], buckets = databases): Promise<Program> {
	const args = configure(folder, SHIPPED, vars, databases, buckets);
	for (const name of databases) {
		const migrate = ["d1", "migrations", "apply", name, "--local", ...args];
		const { status, stderr } = spawnSync(WRANGLER, migrate, { env: { ...process.env, ...QUIET }, encoding: "utf8" });
		expect(status, stderr).toBe(0);
	}
	const port = await freePort();
	program = await launch([WRANGLER, ...dev(`${port}`, args)], port, QUIET);
	return program;
}
const timer = async ({ base }: Program) => expect((await fetch(`${base}/cdn-cgi/local/scheduled`)).status).toBe(200);
/** The errors in the log, once there are as many as there must be. */
async function errors({ lines }: Program, count: number) {
	const found = () => lines.filter(({ error }) => error !== undefined).map(({ error }) => error);
	await until(`${count} errors in the log`, async () => found().length >= count, 10);
	return found();
}

describe("routes", () => {
	it("maps a dashed name to its own stores, and says which binding is missing", async () => {
		const vars = { PROJECT_MY_APP: ANN };
		const whole = await run(vars, ["my-app"]);
		expect((await fetch(`${whole.base}/my-app/${PATH}`, { headers })).status).toBe(404);
		await stop();
		const half = await run(vars, ["my-app"], []);
		const failed = await fetch(`${half.base}/my-app/${PATH}`, { headers });
		expect([failed.status, await failed.text()]).toEqual([
			503,
			"the cache failed on this request, the reason is in the Worker's log\n",
		]);
		// One is from /healthz, which was asked whether the program runs.
		const reason = expect.stringContaining("BUCKET_MY_APP");
		expect(await errors(half, 2)).toEqual([reason, reason]);
		expect(half.lines.filter(({ ms }) => ms !== undefined)).toHaveLength(2);
	});

	it.each<[string, unknown, string]>([
		["PROJECT_my_app", { readers: [] }, "must be named PROJECT_MY_APP"],
		["PROJECT_MY_APP", '{"readers": []}', "PROJECT_MY_APP must be a JSON variable, not text"],
		["PROJECT_MY_APP", "", "PROJECT_MY_APP must be a JSON variable, not text"],
	])("turns /healthz red and says why in the log for %s = %j", async (variable, value, reason) => {
		const shipped = await run({ [variable]: value }, ["my-app"]);
		await timer(shipped);
		expect((await fetch(`${shipped.base}/healthz`)).status).toBe(503);
		// The first is from the start, which asks /healthz too.
		const why = expect.stringContaining(reason);
		expect(await errors(shipped, 3)).toEqual([why, why, why]);
	});

	it("answers /healthz red and says why when there is no project", async () => {
		const { base } = await run({}, []);
		const bare = await fetch(`${base}/healthz`);
		expect([bare.status, await bare.text()]).toEqual([
			503,
			"no project is configured, set a JSON variable PROJECT_<NAME>\n",
		]);
	});

	it("does not know the path that the tests use", async () => {
		const { base } = await run({ PROJECT_ONE: ANN }, ["one"]);
		expect((await fetch(`${base}/test`, { method: "POST", body: "{}" })).status).toBe(404);
	});
});

describe("timer", () => {
	it("goes on to the next project after an error, and logs both", async () => {
		const shipped = await run({ PROJECT_ONE: ANN, PROJECT_TWO: ANN }, ["two"], ["one", "two"]);
		await timer(shipped);
		const ran = () => shipped.lines.filter(({ kind }) => kind === "timer");
		await until("both are logged", async () => ran().length >= 2, 10);
		expect(ran()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ project: "one", error: expect.stringContaining("DB_ONE") }),
				expect.objectContaining({ project: "two", emptying: 0 }),
			]),
		);
		expect(ran()).toHaveLength(2);
	});
});
