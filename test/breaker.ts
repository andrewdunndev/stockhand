// Runs breaker/stockhand-breaker against a small copy of the two Cloudflare APIs that it uses.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, type TestContext, test } from "node:test";

const SCRIPT = process.env.BREAKER ?? "breaker/stockhand-breaker";
const TOKEN = "s3cret-Token_of-the-breaker";
const NOW = "2026-03-30T12:00:00Z";
const MINUTE = 60;
const DAY = 86400;
const EVERYONE = 735;

type Item = { ip: string };
/** Answers instead of the API, and returns true if it did. */
type Override = (path: string, response: ServerResponse) => boolean;

const seconds = (date: string) => Date.parse(date) / 1000;

function send(response: ServerResponse, status: number, body: unknown) {
	response.writeHead(status, { "content-type": "application/json" });
	response.end(typeof body === "string" ? body : JSON.stringify(body));
}

async function setup(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "breaker-"));
	const state = join(dir, "state");
	const bin = join(dir, "bin");
	const args = join(dir, "args");
	for (const each of [state, bin]) mkdirSync(each);
	writeFileSync(args, "");
	const program = (name: string, code: string) =>
		writeFileSync(join(bin, name), `#!/bin/bash\n${code}\n`, { mode: 0o755 });
	program("date", 'echo "$FAKE_NOW"');
	program("sleep", "exec /bin/sleep 0.05");
	for (const name of ["curl", "jq"]) {
		const real = process.env.PATH?.split(delimiter)
			.map((each) => join(each, name))
			.find((each) => existsSync(each));
		assert.ok(real, `the tests need ${name}`);
		program(name, `printf '%s\\n' "$@" >>'${args}'\nexec '${real}' "$@"`);
	}

	const mark = join(state, "tripped");
	const cloud = {
		now: NOW,
		/** Requests that reached the Worker, by time. */
		traffic: [] as { at: number; requests: number }[],
		items: [] as Item[],
		/** One entry for each accepted or refused write to the list. */
		writes: [] as { items: Item[]; marked: boolean }[],
		/** What happens to the next writes, by default "completed". */
		outcomes: [] as ("refused" | "failed" | "half" | "stuck")[],
		override: (() => false) as Override,
	};
	let operation = { status: "completed", polls: 0, apply: () => {} };

	function graphql(query: string, response: ServerResponse) {
		const parts = query.matchAll(
			/(\w+): workersInvocationsAdaptive\(limit: \d+, filter: \{scriptName: "my-cache", datetime_geq: "([^"]+)", datetime_lt: "([^"]+)"\}\) \{sum \{requests\}\}/g,
		);
		assert.match(query, /accounts\(filter: \{accountTag: "account"\}\)/);
		const account: Record<string, unknown> = {};
		for (const [, name, from, to] of parts) {
			// Cloudflare may limit the time that one query spans.
			assert.ok(seconds(from) < seconds(to) && seconds(to) - seconds(from) <= 8 * DAY, `${from} to ${to}`);
			const seen = cloud.traffic.filter(({ at }) => at >= seconds(from) && at < seconds(to));
			account[name] = seen.length ? [{ sum: { requests: seen.reduce((sum, one) => sum + one.requests, 0) } }] : [];
		}
		send(response, 200, { data: { viewer: { accounts: [account] } }, errors: null });
	}

	function lists(method: string, url: URL, body: string, response: ServerResponse) {
		if (url.pathname === "/accounts/account/rules/lists/bulk_operations/op") {
			if (operation.status !== "pending" || --operation.polls > 0) {
				return send(response, 200, { success: true, errors: [], result: { status: operation.status } });
			}
			operation.apply();
			return send(response, 200, { success: true, errors: [], result: { status: "running" } });
		}
		assert.equal(url.pathname, "/accounts/account/rules/lists/list/items");
		if (method === "GET") {
			const from = Number(url.searchParams.get("cursor")?.replace("at+", "") ?? 0);
			const to = from + Number(url.searchParams.get("per_page"));
			const cursors = to < cloud.items.length ? { after: `at+${to}` } : {};
			return send(response, 200, {
				success: true,
				errors: [],
				result: cloud.items.slice(from, to),
				result_info: { cursors },
			});
		}
		assert.equal(method, "PUT");
		const items = JSON.parse(body) as Item[];
		cloud.writes.push({ items, marked: existsSync(mark) });
		const outcome = cloud.outcomes.shift();
		if (outcome === "refused") {
			return send(response, 429, { success: false, errors: [{ message: "an operation is pending" }], result: null });
		}
		operation = {
			status: "pending",
			polls: outcome === "stuck" ? Number.POSITIVE_INFINITY : 2,
			apply() {
				if (outcome !== "failed") cloud.items = outcome === "half" ? items.slice(0, 300) : items;
				operation.status = outcome ? "failed" : "completed";
			},
		};
		send(response, 201, { success: true, errors: [], result: { operation_id: "op" } });
	}

	const problems: unknown[] = [];
	const server = createServer(async (request: IncomingMessage, response) => {
		try {
			let body = "";
			for await (const chunk of request) body += chunk;
			assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
			const url = new URL(request.url ?? "", "http://api");
			if (cloud.override(url.pathname, response)) return;
			if (url.pathname === "/graphql") graphql((JSON.parse(body) as { query: string }).query, response);
			else lists(request.method ?? "", url, body, response);
		} catch (error) {
			problems.push(error);
			response.destroy();
		}
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	writeFileSync(
		join(dir, "env"),
		`ACCOUNT_ID=account\nLIST_ID=list\nSCRIPT_NAME=my-cache\nMAX_5_MINUTES=1000\nMAX_MONTH=100000\n` +
			`API=http://127.0.0.1:${(server.address() as AddressInfo).port}\n`,
	);
	writeFileSync(join(dir, "token"), `${TOKEN}\n`);
	t.after(() => {
		server.closeAllConnections();
		server.close();
		rmSync(dir, { recursive: true });
	});

	async function breaker(command: string, runSeconds = 20) {
		// A run that waits longer than it may gets its connections cut, or it would hold the tests for ever.
		const cut = setTimeout(() => server.closeAllConnections(), 10_000);
		const child = spawn("bash", [SCRIPT, command], {
			env: {
				PATH: `${bin}${delimiter}${process.env.PATH}`,
				CONFIG: join(dir, "env"),
				STATE_DIRECTORY: state,
				FAKE_NOW: String(seconds(cloud.now)),
				RUN_SECONDS: String(runSeconds),
			},
		});
		let output = "";
		for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
		const code = await new Promise<number | null>((done) => child.on("close", done));
		clearTimeout(cut);
		assert.deepEqual(problems, []);
		assert.ok(!output.includes(TOKEN), "the output has the token");
		assert.ok(!readFileSync(args, "utf8").includes(TOKEN), "an argument has the token");
		return { code, output };
	}
	return {
		cloud,
		breaker,
		config: join(dir, "env"),
		program,
		marked: () => existsSync(mark),
		args: () => readFileSync(args, "utf8"),
		reach(requests: number, at = seconds(cloud.now) - MINUTE) {
			cloud.traffic.push({ at, requests });
		},
	};
}

const failGraphql =
	(status: number, body: unknown): Override =>
	(path, response) => {
		if (path !== "/graphql") return false;
		send(response, status, body);
		return true;
	};
const answered = (account: unknown) => ({ data: { viewer: { accounts: [account] } }, errors: null });
const weeks = (rows: unknown) => ({ week0: rows, week1: rows, week2: rows, week3: rows, week4: rows });

describe("breaker", { concurrency: 8 }, () => {
	test("under both bounds it changes nothing", async (t) => {
		const { cloud, breaker, marked, reach } = await setup(t);
		reach(1000);
		reach(99_000, seconds(NOW) - DAY);
		const { code, output } = await breaker("run");
		assert.equal(code, 0, output);
		assert.match(output, /^1000 requests in 5 minutes .* 100000 this month/);
		assert.equal(marked(), false);
		assert.deepEqual(cloud.writes, []);
	});

	test("a name that it does not know is refused, and named", async (t) => {
		const { cloud, breaker, config } = await setup(t);
		appendFileSync(config, "export MAX_MONHT=5\n");
		const { code, output } = await breaker("run");
		assert.equal(code, 1, output);
		assert.match(output, /MAX_MONHT is no setting/);
		assert.deepEqual(cloud.writes, []);
	});

	test("the env of a user unit may name its folder", async (t) => {
		const { breaker, config } = await setup(t);
		appendFileSync(config, "STATE_DIRECTORY=$STATE_DIRECTORY\n");
		const { code, output } = await breaker("run");
		assert.equal(code, 0, output);
	});

	test("the bound for 5 minutes trips, and the mark is there before the list is filled", async (t) => {
		const { cloud, breaker, marked, reach } = await setup(t);
		reach(1001);
		const { code, output } = await breaker("run");
		assert.equal(code, 1);
		assert.match(output, /TRIPPED: 1001 requests in 5 minutes/);
		assert.equal(marked(), true);
		assert.deepEqual(
			cloud.writes.map((write) => write.marked),
			[true],
		);
		assert.equal(cloud.items.length, EVERYONE);
	});

	test("the bound for the month trips, with every week counted once", async (t) => {
		const { cloud, breaker, marked, reach } = await setup(t);
		const start = seconds("2026-03-01T00:00:00Z");
		reach(500_000, start - 1);
		for (const day of [0, 7, 14, 21, 28]) reach(20_000, start + day * DAY);
		const under = await breaker("run");
		assert.equal(under.code, 0, under.output);
		assert.match(under.output, /^0 requests in 5 minutes .* 100000 this month/);
		reach(1, start + 10 * DAY);
		assert.equal((await breaker("run")).code, 1);
		assert.equal(marked(), true);
		assert.equal(cloud.items.length, EVERYONE);
	});

	test("in the first minutes of a month only the 5 minutes reach back", async (t) => {
		const { cloud, breaker, marked, reach } = await setup(t);
		reach(900_000, seconds("2026-04-30T20:00:00Z"));
		reach(600, seconds("2026-04-30T23:59:00Z"));
		for (const now of ["2026-05-01T00:00:00Z", "2026-05-01T00:02:00Z"]) {
			cloud.now = now;
			const { code, output } = await breaker("run");
			assert.equal(code, 0, output);
			assert.match(output, /^600 requests in 5 minutes .* 0 this month/);
		}
		reach(401, seconds("2026-05-01T00:01:00Z"));
		assert.match((await breaker("run")).output, /TRIPPED: 1001 requests in 5 minutes .* 401 this month/);
		assert.equal(marked(), true);
	});

	test("the list covers every address without a gap", async (t) => {
		const { cloud, breaker, reach } = await setup(t);
		reach(1001);
		await breaker("run");
		const four: number[] = [];
		const six: number[] = [];
		for (const { ip } of cloud.items) {
			const v4 = ip.match(/^(\d+)\.0\.0\.0\/8$/);
			const v6 = ip.match(/^([0-9a-f]{3}0)::\/12$/);
			assert.ok(v4 || v6, ip);
			if (v4) four.push(Number(v4[1]));
			if (v6) six.push(Number.parseInt(v6[1], 16) / 16);
		}
		const from = (first: number, count: number) => Array.from({ length: count }, (_, i) => first + i);
		const sorted = (list: number[]) => list.sort((a, b) => a - b);
		assert.deepEqual(sorted(four), from(1, 223));
		assert.deepEqual(sorted(six), from(0x200, 0x200));
	});

	for (const outcome of ["refused", "failed", "half"] as const) {
		test(`a fill that is ${outcome} is repeated with the next run`, async (t) => {
			const { cloud, breaker, marked, reach } = await setup(t);
			reach(1001);
			cloud.outcomes = [outcome];
			const { code, output } = await breaker("run");
			assert.equal(code, 1);
			assert.match(output, /NOT blocked yet/);
			assert.equal(marked(), true);
			assert.notEqual(cloud.items.length, EVERYONE);
			cloud.traffic = [];
			const next = await breaker("run");
			assert.equal(next.code, 1);
			assert.match(next.output, /now blocked/);
			assert.equal(cloud.items.length, EVERYONE);
			assert.equal(cloud.writes.length, 2);
		});
	}

	test("a fill that never ends does not hold the run", async (t) => {
		const { cloud, breaker, reach } = await setup(t);
		reach(1001);
		cloud.outcomes = ["stuck"];
		const { code, output } = await breaker("run", 2);
		assert.equal(code, 1);
		assert.match(output, /no time left/);
		assert.match(output, /NOT blocked yet/);
	});

	test("it stays tripped without traffic, and does not write a filled list again", async (t) => {
		const { cloud, breaker, marked, reach } = await setup(t);
		reach(1001);
		await breaker("run");
		cloud.traffic = [];
		for (let i = 0; i < 2; i++) assert.equal((await breaker("run")).code, 1);
		assert.equal(marked(), true);
		assert.equal(cloud.items.length, EVERYONE);
		assert.equal(cloud.writes.length, 1);
	});

	test("it blocks although the list cannot be read", async (t) => {
		const { cloud, breaker, reach } = await setup(t);
		reach(1001);
		let reads = 0;
		cloud.override = (path, response) => {
			if (!path.endsWith("/items") || reads++) return false;
			send(response, 500, "");
			return true;
		};
		assert.equal((await breaker("run")).code, 1);
		assert.equal(cloud.items.length, EVERYONE);
	});

	test("4 failed reads and a good one do not trip, and the count starts again", async (t) => {
		const { cloud, breaker, marked } = await setup(t);
		for (let round = 0; round < 2; round++) {
			cloud.override = failGraphql(500, "");
			for (let i = 1; i <= 4; i++) {
				const { code, output } = await breaker("run");
				assert.equal(code, 0, output);
				assert.match(output, new RegExp(`failed read ${i} of 5`));
			}
			cloud.override = () => false;
			assert.equal((await breaker("run")).code, 0);
		}
		assert.equal(marked(), false);
		assert.deepEqual(cloud.writes, []);
	});

	test("5 failed reads in a row trip", async (t) => {
		const { cloud, breaker, marked } = await setup(t);
		cloud.override = failGraphql(500, "");
		for (let i = 1; i <= 4; i++) assert.equal((await breaker("run")).code, 0);
		const { code, output } = await breaker("run");
		assert.equal(code, 1);
		assert.match(output, /TRIPPED: 5 failed reads in a row/);
		assert.equal(marked(), true);
		assert.equal(cloud.items.length, EVERYONE);
	});

	test("a run that dies while it counts does not lose the count", async (t) => {
		const { cloud, breaker, marked, program } = await setup(t);
		cloud.override = failGraphql(500, "");
		for (let i = 1; i <= 4; i++) assert.equal((await breaker("run")).code, 0);
		program("mv", "kill -9 $PPID");
		assert.equal((await breaker("run")).code, null);
		assert.equal(marked(), false);
		program("mv", 'exec /bin/mv "$@"');
		assert.match((await breaker("run")).output, /TRIPPED: 5 failed reads in a row/);
	});

	const one = [{ sum: { requests: 1 } }];
	const bad: Record<string, unknown> = {
		"errors beside good counts": { ...answered({ recent: one, ...weeks(one) }), errors: [{ message: "too large" }] },
		"errors and no data": { data: null, errors: [{ message: "limit reached" }] },
		"an empty body": "",
		"a body that is not JSON": "<html>",
		"no account": { data: { viewer: { accounts: [] } }, errors: null },
		"no field for the 5 minutes": answered(weeks(one)),
		"no field for one week": answered({ recent: one, ...weeks(one), week3: undefined }),
		"an empty count": answered({ recent: [{ sum: { requests: null } }], ...weeks(one) }),
		"a count that is text": answered({ recent: one, ...weeks([{ sum: { requests: "7" } }]) }),
		"a row without a count": answered({ recent: [{}], ...weeks(one) }),
	};
	test("an answer without usable counts is a failed read, not 0", async (t) => {
		const { cloud, breaker } = await setup(t);
		cloud.override = failGraphql(200, answered({ recent: one, ...weeks(one) }));
		assert.match((await breaker("run")).output, /^1 requests in 5 minutes .* 5 this month/);
		for (const [name, body] of Object.entries(bad)) {
			cloud.override = failGraphql(200, body);
			const { output } = await breaker("run");
			assert.match(output, /failed read 1 of 5/, name);
			cloud.override = () => false;
			assert.equal((await breaker("run")).code, 0);
		}
	});

	test("an answer that does not come is a failed read", async (t) => {
		const { cloud, breaker } = await setup(t);
		cloud.override = (path) => path === "/graphql";
		const begin = Date.now();
		const { code, output } = await breaker("run", 2);
		assert.equal(code, 0, output);
		assert.match(output, /failed read 1 of 5/);
		assert.ok(Date.now() - begin < 8_000);
	});

	test("no traffic counts as 0", async (t) => {
		const { breaker, marked } = await setup(t);
		const { code, output } = await breaker("run");
		assert.equal(code, 0, output);
		assert.match(output, /^0 requests in 5 minutes .* 0 this month/);
		assert.equal(marked(), false);
	});

	test("a list that is not empty without a mark fails the run", async (t) => {
		const { cloud, breaker, marked } = await setup(t);
		cloud.items = [{ ip: "1.0.0.0/8" }];
		const { code, output } = await breaker("run");
		assert.equal(code, 1);
		assert.match(output, /the list has 1 entries/);
		assert.equal(marked(), false);
		assert.deepEqual(cloud.writes, []);
	});

	test("open empties the list and removes the mark", async (t) => {
		const { cloud, breaker, marked, reach } = await setup(t);
		reach(1001);
		await breaker("run");
		cloud.traffic = [];
		const { code, output } = await breaker("open");
		assert.equal(code, 0, output);
		assert.match(output, /still passed trips again/);
		assert.deepEqual(cloud.items, []);
		assert.equal(marked(), false);
		assert.equal((await breaker("run")).code, 0);
	});

	test("open says when a bound is still passed", async (t) => {
		const { breaker, reach } = await setup(t);
		reach(1001);
		await breaker("run");
		const { code, output } = await breaker("open");
		assert.equal(code, 1);
		assert.match(output, /a bound is still passed: raise it/);
		assert.equal((await breaker("run")).code, 1);
	});

	for (const outcome of ["refused", "failed", "stuck"] as const) {
		test(`open keeps the mark when emptying is ${outcome}`, async (t) => {
			const { cloud, breaker, marked, reach } = await setup(t);
			reach(1001);
			await breaker("run");
			cloud.outcomes = [outcome];
			const { code, output } = await breaker("open", 2);
			assert.equal(code, 1);
			assert.match(output, /the mark stays/);
			assert.equal(marked(), true);
			assert.equal(cloud.items.length, EVERYONE);
		});
	}

	test("check writes nothing, also past a bound", async (t) => {
		const { cloud, breaker, marked, reach } = await setup(t);
		reach(1001);
		const { code, output } = await breaker("check");
		assert.equal(code, 0, output);
		assert.match(output, /1001 requests in 5 minutes \(bound 1000\), 1001 this month \(bound 100000\)/);
		assert.match(output, /the list has 0 entries/);
		assert.equal(marked(), false);
		assert.deepEqual(cloud.writes, []);
		await breaker("run");
		assert.match((await breaker("check")).output, /^tripped: [\s\S]*the list has 735 entries/);
		assert.equal(cloud.writes.length, 1);
	});

	test("the token is in no output, even if Cloudflare repeats it, and in no argument", async (t) => {
		const { cloud, breaker, args } = await setup(t);
		cloud.override = failGraphql(403, { data: null, errors: [{ message: `Bearer ${TOKEN} may not do this` }] });
		// breaker() looks for the token after every run.
		assert.match((await breaker("run")).output, /Bearer \(token\) may not do this/);
		assert.match(args(), /\/graphql/);
	});
});
