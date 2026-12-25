// Lookups of a site: what it asks its cloud, what it serves meanwhile, and that it never serves a result without its
// files. The clock of the site goes on by leaps, and the cloud's does not.
import { renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EPOCH, type Fault, sha256, startCloud, startSite } from "./cloud.ts";
import { actionResult, type Named, tree } from "./messages.ts";
import { MAIN, MIGRATIONS, memory, sign, until } from "./server.ts";

const DOOR = "the-door-value-0123456789";
const HOST = "cache.test";
const DAY = 86_400;
/** Without a name, as a site sends it on. */
const basic = (password: string, name = "") => `Basic ${btoa(`${name}:${password}`)}`;
const ANN = basic("ann's token");
const BOB = basic("bob's token");
/** Only the site knows her. */
const EVE = basic("eve's token");
const REALM = { "WWW-Authenticate": 'Basic realm="stockhand"' };
const RUNNERS = { ann: 200, bob: 300 };
const FARM = Object.entries(RUNNERS).map(([member, runner]) => ({ member, runners: [runner] }));

const large = (name: string) => name.padEnd(20_000, ".");
const file = (body: string): Named & object => ({ hash: sha256(body), size: body.length });

describe.skipIf(!process.env.TARGET)("a lookup of a site", () => {
	let cloud: Awaited<ReturnType<typeof startCloud>>;
	let site: Awaited<ReturnType<typeof startSite>>;
	const readers = (...names: string[]) => names.map((name) => ({ name, sha256: sha256(`${name}'s token`) }));
	const ci_rules = [{ issuer: "https://gitlab.com", claims: MAIN, access: "write" } as const];

	beforeAll(async () => {
		cloud = await startCloud();
		site = await startSite(cloud.url, DOOR);
		await cloud.worker.ask({ host: HOST, sql: MIGRATIONS });
	});
	afterAll(async () => {
		await Promise.all([site?.stop(), cloud?.stop()]);
	});
	beforeEach(async () => {
		cloud.fail();
		const empty = ["DELETE FROM results", "DELETE FROM files"];
		await cloud.worker.ask({
			projects: { one: { readers: readers("ann", "bob"), ci_rules } },
			sql: [...empty, "UPDATE state SET requests = 0"],
		});
		// It forgets what it knew of the cloud, and its clock is right again.
		await site.restart(0);
		await site.ask({
			host: HOST,
			projects: { one: { readers: readers("ann", "bob", "eve"), ci_rules } },
			sql: [...empty, "UPDATE cloud SET epoch = '', changes = 0", "UPDATE state SET full = 0, bytes = 0"],
		});
		await site.forget();
		cloud.seen.length = 0;
	});
	afterEach(async () => {
		const objects = (await site.ask({ sql: ["SELECT key FROM files WHERE key IS NOT NULL"] })).rows;
		expect(await site.broken(), `of ${objects.length} files`).toEqual([]);
		for (const secret of [DOOR, ANN, BOB, EVE]) expect(site.output()).not.toContain(secret.replace("Basic ", ""));
	});

	// --- The cloud's side.

	const job = async (now: number, claims = {}) =>
		basic(await sign(now, { aud: `https://${HOST}/one`, job_id: "7", ...MAIN, ...claims }));
	async function send(path: string, body: string | Uint8Array<ArrayBuffer>, claims = {}) {
		const headers = { Authorization: await job(Date.now() / 1000, claims) };
		const sent = await fetch(`${cloud.worker.base()}/one/${path}`, { method: "PUT", body, headers });
		expect([sent.status, await sent.text()]).toEqual([200, ""]);
		return sent;
	}
	/** Stores a result there with these files, all under names of their own. Returns its key. */
	async function share(name: string, files: string[] = [`a file of ${name}`], claims = {}) {
		for (const body of files) await send(`cas/${sha256(body)}`, body, claims);
		await send(`ac/${sha256(name)}`, actionResult(files.map(file), [], name), claims);
		return sha256(name);
	}
	const forget = (...sql: string[]) => cloud.worker.ask({ sql: ["DELETE FROM results", "DELETE FROM files", ...sql] });
	const EMPTIED = "UPDATE state SET emptied = emptied + 1";
	/** What the site has asked since the last time, by the first characters of the hash. */
	const asked = () => cloud.seen.splice(0).map(({ method, path }) => `${method} ${path.slice(5, 16)}`);
	const ac = (key: string) => `GET ac/${key}`.slice(0, 15);
	const cas = (body: string) => `GET cas/${sha256(body)}`.slice(0, 15);
	const arrived = (count: number) => until("it has arrived", async () => cloud.seen.length >= count, 10);

	// --- The site's side.

	const get = (path: string, login = ANN, more: RequestInit = {}) =>
		fetch(`${site.base()}/one/${path}`, { headers: { Authorization: login }, ...more });
	async function look(key: string, login = ANN) {
		const response = await get(`ac/${key}`, login);
		await response.arrayBuffer();
		return response.status;
	}
	/** Beside the status, how many seconds it took. */
	async function timed(key: string, login = ANN) {
		const start = Date.now();
		return [await look(key, login), (Date.now() - start) / 1000];
	}
	const later = (seconds: number) => site.ask({ ahead: (site.plan().ahead ?? 0) + seconds });
	const held = async (table: string) =>
		(await site.ask({ sql: [`SELECT hash FROM ${table}`] })).rows.map(({ hash }) => hash);
	const errors = async () => (await site.lines()).flatMap(({ kind, error }) => (error ? [`${kind}: ${error}`] : []));
	async function upload(key: string, body = actionResult([])) {
		const headers = { Authorization: await job(site.now()) };
		expect((await fetch(`${site.base()}/one/ac/${key}`, { method: "PUT", body, headers })).status).toBe(200);
	}

	it("sends login and door, and nothing else of the client's", async () => {
		const key = await share("x");
		const headers = { Authorization: ANN, "x-door": "mine", "X-Other": "1", Cookie: "a=b", "User-Agent": "bazel" };
		expect((await get(`ac/${key}`, ANN, { headers })).status).toBe(200);
		const sent = {
			authorization: ANN,
			host: new URL(cloud.url).host,
			"user-agent": expect.stringMatching(/^stockhand\//),
			"x-door": DOOR,
		};
		expect(cloud.seen.map(({ headers }) => headers)).toEqual([sent, sent]);
	});

	it("sends on the token alone, and refuses one that is too long", async () => {
		const [short, long] = ["t".repeat(8192), "t".repeat(8193)];
		const more = [short, long].map((token, i) => ({ name: `carl${i}`, sha256: sha256(token) }));
		const plan = { readers: [...readers("ann"), ...more], ci_rules };
		await cloud.worker.ask({ projects: { one: plan } });
		await site.ask({ projects: { one: plan } });
		const keys = [];
		for (const name of ["x", "y", "z"]) keys.push(await share(name));
		// The proxy takes heads of 16 KB, and answers others as Cloudflare might: without an epoch.
		for (const key of keys) expect(await look(key, basic("ann's token", "n".repeat(60_000)))).toBe(200);
		expect(new Set(cloud.seen.map(({ headers }) => headers.authorization))).toEqual(new Set([ANN]));

		asked();
		const refused = await get(`ac/${sha256("unknown")}`, basic(long, "login"));
		expect([refused.status, await refused.text(), refused.headers.get("WWW-Authenticate")]).toEqual([
			401,
			"no valid token for this project, check the netrc entry for this host\n",
			REALM["WWW-Authenticate"],
		]);
		expect(asked()).toEqual([]);
		expect(await look(sha256("unknown"), basic(short, "login"))).toBe(404);
		// GitLab's own tokens have some 30 claims, and are a third as long.
		const claims = { ...MAIN, aud: `https://${HOST}/one`, job_id: "7", user_identities: "i".repeat(3500) };
		const token = await sign(site.now(), claims);
		expect(token.length).toBeGreaterThan(5000);
		expect(await look(sha256("another"), basic(token, "gitlab"))).toBe(404);
		expect(asked()).toHaveLength(2);
	});

	it("serves a second one without a request, and asks again the next day", async () => {
		const files = ["small", large("large"), ""];
		const key = await share("x", files);
		const first = await get(`ac/${key}`);
		expect(first.status).toBe(200);
		expect(new Uint8Array(await first.arrayBuffer())).toEqual(actionResult(files.map(file), [], "x"));
		expect(asked().sort()).toEqual([ac(key), cas("small"), cas(large("large"))].sort());

		expect(await look(key, BOB)).toBe(200);
		for (const body of files.slice(0, 2)) expect(await (await get(`cas/${sha256(body)}`)).text()).toBe(body);
		expect(asked()).toEqual([]);

		await later(DAY);
		expect([await look(key), await look(key)]).toEqual([200, 200]);
		expect(asked(), "nothing is fetched twice").toEqual([ac(key)]);
	});

	it("counts a confirmation for the day of the question", async () => {
		const key = await share("x");
		await look(key);
		// Five seconds before midnight.
		await later(2 * DAY - 5 - Math.floor(site.now() % DAY));
		asked();
		cloud.fail({ wait: 1000 });
		const found = look(key);
		await arrived(1);
		await later(10);
		expect(await found, "midnight takes nothing away from who has asked").toBe(200);
		expect(asked()).toEqual([ac(key)]);
		cloud.fail();
		expect(await look(key)).toBe(200);
		expect(asked()).toEqual([ac(key)]);
	});

	it("asks nothing when nobody asks it", async () => {
		await look(await share("x"));
		asked();
		for (let i = 0; i < 3; i++) {
			await later(DAY);
			await site.ask({ tick: true });
		}
		expect(asked()).toEqual([]);
	});

	describe("the epoch", () => {
		it("hears of an emptied cloud within 5 minutes, and before it serves", async () => {
			const keys = [await share("x"), await share("y"), await share("z")];
			for (const key of keys) expect(await look(key)).toBe(200);
			await forget(EMPTIED);
			asked();
			await later(290);
			expect(await look(keys[0]), "it has heard it a moment ago").toBe(200);
			expect(asked()).toEqual([]);
			await later(10);
			cloud.fail({ wait: 300 });
			expect(await Promise.all(keys.map((key) => look(key)))).toEqual([404, 404, 404]);
			expect(await held("results")).toEqual([]);
		});

		it("is asked for by one, and the others wait", async () => {
			const keys = [];
			for (const name of "abcdef") keys.push(await share(name));
			for (const key of keys) await look(key);
			asked();
			await later(300);
			cloud.fail({ wait: 500 });
			expect(await Promise.all(keys.map((key) => look(key)))).toEqual(Array(6).fill(200));
			expect(asked()).toHaveLength(1);
		});

		it("makes others ask when who should hear it was refused", async () => {
			const [x, y] = [await share("x"), await share("y")];
			await look(x);
			await look(y);
			asked();
			await later(300);
			cloud.fail({ wait: 500 });
			const eve = look(x, EVE);
			await arrived(1);
			expect(await Promise.all([eve, look(y)])).toEqual([401, 200]);
			expect(asked()).toEqual([ac(x), ac(y)]);
		});

		it("takes away what a removed member wrote", async () => {
			const member = (name: keyof typeof RUNNERS) => ({ runner_id: RUNNERS[name], runner_environment: "self-hosted" });
			const plan = { readers: readers("ann"), ci_rules, farm: FARM };
			await cloud.worker.ask({ projects: { one: plan } });
			const [x, y] = [await share("x", [], member("ann")), await share("y", [], member("bob"))];
			// Bob's own upload agrees.
			await send(`ac/${x}`, actionResult([], [], "x"), member("bob"));
			const words = (response: Response) =>
				["X-Stockhand-Writer", "X-Stockhand-Confirmed"].map((name) => response.headers.get(name));
			expect(words(await get(`ac/${x}`))).toEqual(["ann", "bob"]);
			expect(words(await get(`ac/${y}`))).toEqual(["bob", null]);

			await cloud.worker.ask({ projects: { one: { ...plan, farm: FARM.slice(0, 1), removed: ["bob"] } } });
			await later(300);
			const all = await Promise.all([get(`ac/${x}`), get(`ac/${y}`)]);
			expect(all.map(({ status }) => status)).toEqual([200, 404]);
			expect(words(all[0])).toEqual(["ann", null]);
		});

		it("does not serve a member whom only the site has removed", async () => {
			await cloud.worker.ask({ projects: { one: { readers: readers("ann"), ci_rules, farm: FARM } } });
			const key = await share("x", ["a"], { runner_id: RUNNERS.bob, runner_environment: "self-hosted" });
			await site.ask({ projects: { one: { readers: readers("ann"), ci_rules, removed: ["bob"] } } });
			expect([await look(key), await look(key)]).toEqual([404, 404]);
			expect(asked()).toEqual([ac(key)]);
		});
	});

	describe("the cloud's word", () => {
		it("replaces a changed result, and deletes one that is gone", async () => {
			const key = await share("x", ["old"]);
			await look(key);
			await forget();
			await share("x", ["new"]);
			await later(DAY);
			asked();
			const found = await get(`ac/${key}`);
			expect(new Uint8Array(await found.arrayBuffer())).toEqual(actionResult([file("new")], [], "x"));
			expect(asked()).toEqual([ac(key), cas("new")]);
			expect(await (await get(`cas/${sha256("new")}`)).text()).toBe("new");

			await forget();
			await later(DAY);
			expect(await look(key)).toBe(404);
			expect(await held("results")).toEqual([]);
		});

		it("does not serve the old result when the new one cannot be fetched", async () => {
			const key = await share("x", ["old"]);
			await look(key);
			await forget();
			await share("x", ["new"]);
			await later(DAY);
			cloud.fail({ path: sha256("new"), answer: { status: 503 } });
			expect(await look(key)).toBe(404);
		});

		it("counts only with an epoch", async () => {
			const key = await share("x");
			await look(key);
			await later(DAY);
			const other = sha256("other");
			for (const answer of [{ status: 404 }, { status: 200, body: actionResult([], [], "a portal") }]) {
				cloud.fail({ answer });
				expect([await look(key), await look(other)]).toEqual([200, 404]);
			}
			expect(await held("results")).toEqual([key]);
			cloud.fail();
			await later(60);
			expect(await look(key)).toBe(200);
		});

		it("is no result if it is not one, or too long", async () => {
			const key = sha256("x");
			for (const body of ["\u0007 no result", actionResult([], [], "x".repeat(1024 * 1024))]) {
				cloud.fail({ answer: { status: 200, headers: EPOCH, body } });
				expect(await look(key)).toBe(404);
				expect(await errors()).toEqual([expect.stringMatching(/^fill: the cloud did not give the result as/)]);
				await site.forget();
			}
			expect(await held("results")).toEqual([]);
		});

		it("is handed on if it is a 401, and is a miss if it is a 507", async () => {
			const [key, other] = [await share("x"), await share("y")];
			await look(key);
			await later(DAY);
			asked();
			const stranger = await get(`ac/${key}`, EVE);
			expect([stranger.status, await stranger.text(), stranger.headers.get("WWW-Authenticate")]).toEqual([
				401,
				"no valid token for this project, check the netrc entry for this host\n",
				REALM["WWW-Authenticate"],
			]);
			expect(await look(other, EVE)).toBe(401);
			expect(asked()).toEqual([ac(key)]);

			await cloud.worker.ask({ sql: ["UPDATE state SET requests = 3000000"] });
			expect([await look(key), await look(other)], "what it holds will do").toEqual([200, 404]);
			expect(asked()).toEqual([ac(key)]);
		});
	});

	describe("a fill", () => {
		it("stores nothing when a file is not as it must be, and then fetches only that one", async () => {
			const faults: [string, Omit<Fault, "path">][] = [
				["missing", { answer: { status: 404, headers: EPOCH } }],
				["short", { change: (body) => body.subarray(1) }],
				["long", { change: (body) => Buffer.concat([body, body]) }],
				["wrong", { change: (body) => Buffer.from(body).fill("x", 0, 1) }],
				["broken off", { close: "body" }],
			];
			for (const body of ["small", large("large")]) {
				for (const [name, fault] of faults) {
					const what = `${name} ${body.length}`;
					const bad = `${what} ${body}`;
					const files = [`${what} a`, bad, `${what} b`];
					const key = await share(what, files);
					cloud.fail({ path: sha256(bad), ...fault });
					expect(await look(key), what).toBe(404);
					expect(await held("results"), what).toEqual([]);
					expect(await errors(), what).toEqual([expect.stringMatching(`^fill: the cloud .*${sha256(bad)}`)]);
					// The others may still have been on their way.
					await until("they are there", async () => (await held("files")).length >= 2);
					cloud.fail();
					asked();
					expect(await look(key), what).toBe(200);
					expect(asked(), what).toEqual([ac(key), cas(bad)]);
					await site.ask({ sql: ["DELETE FROM results", "DELETE FROM files"] });
					await site.forget();
				}
			}
		});

		it("does not take a size on trust", async () => {
			for (const [i, body] of ["small", large("large")].entries()) {
				await send(`cas/${sha256(body)}`, body);
				for (const size of [0, body.length - 1, body.length + 1]) {
					const key = sha256(`${i} ${size}`);
					await send(`ac/${key}`, actionResult([{ hash: sha256(body), size }]));
					expect(await look(key), `${size} of ${body.length}`).toBe(404);
				}
				const key = sha256(`${i} below 0`);
				await send(`ac/${key}`, actionResult([{ hash: sha256(body), size: -1 }]));
				asked();
				expect(await look(key)).toBe(404);
				expect(asked()).toEqual([ac(key)]);
			}
			expect([await held("results"), await held("files")]).toEqual([[], []]);
		});

		it("opens trees and fetches what they name", async () => {
			const files = ["one", large("two"), "three"];
			const listing = Buffer.from(tree(files.map(file)));
			for (const body of [...files, "out"]) await send(`cas/${sha256(body)}`, body);
			await send(`cas/${sha256(listing)}`, listing);
			const key = sha256("with a tree");
			const named = { hash: sha256(listing), size: listing.length };
			await send(`ac/${key}`, actionResult([file("out")], [named]));
			expect(await look(key)).toBe(200);
			expect(asked()).toHaveLength(6);
			for (const body of files) expect(await (await get(`cas/${sha256(body)}`)).text()).toBe(body);
			expect(asked()).toEqual([]);
		});

		it("fetches nothing of a result that names too many files", async () => {
			const names = Array.from({ length: 10_001 }, (_, i) => file(`${i}`));
			const listing = Buffer.from(tree(names));
			const named = { hash: sha256(listing), size: listing.length };
			const tooLarge = { hash: sha256("a listing"), size: 17 * 1024 * 1024 };
			const give = (path: string, body: Uint8Array) => ({ path, answer: { status: 200, headers: EPOCH, body } });
			const [many, inside, huge] = ["many", "inside", "huge"].map((name) => sha256(name));
			cloud.fail(
				give(many, actionResult(names)),
				give(inside, actionResult([], [named])),
				give(huge, actionResult([], [tooLarge])),
				give(named.hash, listing),
			);
			for (const [key, count] of [
				[many, 1],
				[inside, 2],
				[huge, 1],
			] as const) {
				expect([await look(key), await look(key)]).toEqual([404, 404]);
				expect(asked()).toHaveLength(count);
				expect(await errors()).toEqual([expect.stringMatching(/^fill: the cloud's result cannot be stored/)]);
				await site.forget();
			}
			expect(await held("results")).toEqual([]);
		});

		it("is finished by the next job when a token ends midway", async () => {
			const files = ["one", large("two"), "three"];
			const key = await share("x", files);
			await cloud.worker.ask({ projects: { one: { readers: readers("ann", "bob", "eve"), ci_rules } } });
			const ended = { path: sha256(files[1]), login: EVE, answer: { status: 401, headers: REALM, body: "ended" } };
			cloud.fail(ended);
			expect(await look(key, EVE)).toBe(404);
			await until("the others are there", async () => (await held("files")).length === 2);
			asked();
			expect(await look(key)).toBe(200);
			expect(asked()).toEqual([ac(key), cas(files[1])]);

			// And at once by one who waits for the same.
			await site.ask({ sql: ["DELETE FROM results", "DELETE FROM files"] });
			await later(60);
			cloud.fail({ ...ended, wait: 1000 });
			const eve = look(key, EVE);
			await arrived(2);
			expect(await Promise.all([eve, look(key)])).toEqual([404, 200]);

			// Also by another result that waits for the same file.
			const [x, y] = [await share("with it", ["shared"]), await share("with it too", ["shared"])];
			await later(60);
			asked();
			cloud.fail({ ...ended, path: sha256("shared"), wait: 1000 });
			const first = look(x, EVE);
			await arrived(2);
			expect(await Promise.all([first, look(y)])).toEqual([404, 200]);
			expect(asked()).toEqual([ac(x), cas("shared"), ac(y), cas("shared")]);
		});

		it("gets again what the disk has lost", async () => {
			const body = large("lost");
			const key = await share("x", [body]);
			await look(key);
			const { objects } = await site.ask({});
			await site.ask({ objects: Object.fromEntries(objects.map((name) => [name, null])) });
			asked();
			expect((await get(`cas/${sha256(body)}`)).status).toBe(404);
			expect(asked(), "a file is never asked for alone").toEqual([]);
			expect(await look(key)).toBe(200);
			expect(await (await get(`cas/${sha256(body)}`)).text()).toBe(body);
			expect(asked()).toEqual([ac(key), cas(body)]);
		});
	});

	it("does not pass on a lookup of a file", async () => {
		await share("x", ["a file"]);
		expect((await get(`cas/${sha256("a file")}`)).status).toBe(404);
		expect(asked()).toEqual([]);
	});

	describe("a miss", () => {
		it("is remembered for a minute", async () => {
			const key = sha256("x");
			expect([await look(key), await look(key)]).toEqual([404, 404]);
			await share("x");
			await later(59);
			expect(await look(key)).toBe(404);
			expect(asked()).toEqual([ac(key)]);
			await later(1);
			expect(await look(key)).toBe(200);
		});

		it("is forgotten at an upload", async () => {
			const key = sha256("x");
			expect(await look(key)).toBe(404);
			await share("x");
			await upload(key);
			expect(await look(key)).toBe(200);
		});

		it("is not remembered when an upload came since the question", async () => {
			const key = sha256("x");
			const { headers } = await send(`cas/${sha256("a")}`, "a");
			const epoch = { "X-Stockhand-Epoch": headers.get("X-Stockhand-Epoch") ?? "" };
			cloud.fail({ method: "GET", wait: 1000, answer: { status: 404, headers: epoch } });
			const found = look(key);
			await arrived(1);
			await share("x");
			await upload(key);
			cloud.fail();
			expect(await found).toBe(200);
			expect(await look(key)).toBe(200);
		});
	});

	describe("many at once", () => {
		it("make one request for each result and each file", async () => {
			const [x, y] = [await share("x", ["shared", "x"]), await share("y", ["shared", "y"])];
			cloud.fail({ wait: 300 });
			expect(await Promise.all(Array.from({ length: 20 }, () => look(x)))).toEqual(Array(20).fill(200));
			expect(asked().sort()).toEqual([ac(x), cas("shared"), cas("x")].sort());

			await site.ask({ sql: ["DELETE FROM results", "DELETE FROM files"] });
			cloud.fail({ path: sha256("shared"), wait: 1000 });
			expect(await Promise.all([look(x), look(y)])).toEqual([200, 200]);
			expect(asked().sort()).toEqual([ac(x), ac(y), cas("shared"), cas("x"), cas("y")].sort());
		});

		it("goes on when the client leaves", async () => {
			const key = await share("x");
			cloud.fail({ wait: 500 });
			const client = new AbortController();
			const left = get(`ac/${key}`, ANN, { signal: client.signal }).catch(() => "left");
			await arrived(1);
			client.abort();
			expect(await left).toBe("left");
			await until("it is there", async () => (await held("results")).length);
			asked();
			expect(await look(key)).toBe(200);
			expect(asked()).toEqual([]);
		});

		it("are 64 questions and 32 files, and none waits longer for its place", async () => {
			const body = (i: number) => `file ${i}`;
			const results = [0, 1].map((n) => ({
				path: sha256(`result ${n}`),
				answer: {
					status: 200,
					headers: EPOCH,
					body: actionResult(Array.from({ length: 24 }, (_, i) => file(body(100 * n + i)))),
				},
			}));
			cloud.fail(...results, { wait: 3000, answer: { status: 404, headers: EPOCH } });
			const fills = results.map(({ path }) => look(path));
			await arrived(2 + 32);
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(cloud.seen.filter(({ path }) => path.includes("/cas/"))).toHaveLength(32);
			await Promise.all(fills);

			const all = Array.from({ length: 200 }, (_, i) => timed(sha256(`unknown ${i}`)));
			// Files of the results above may still be asked for.
			const questions = () => cloud.seen.filter(({ path }) => path.includes("/ac/")).length - results.length;
			await until("they have arrived", async () => questions() >= 64, 10);
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(questions()).toBe(64);
			for (const [status, seconds] of await Promise.all(all)) {
				expect(status).toBe(404);
				expect(seconds).toBeLessThan(9);
			}
		});
	});

	describe("results that wait for their files", () => {
		/** The cloud has so many, all with these files, and `slow` is how it gives a file. Returns their keys. */
		function many(count: number, files: Named[], slow: Fault) {
			const keys = Array.from({ length: count }, (_, i) => sha256(`result ${i}`));
			const body = (i: number) => actionResult(files, [], `${i}`);
			cloud.fail(...keys.map((path, i) => ({ path, answer: { status: 200, headers: EPOCH, body: body(i) } })), slow);
			return keys;
		}

		it("are 128 at once, more than a build looks up, and one more is a miss at once", async () => {
			const answer = { status: 200, headers: EPOCH, body: "shared" };
			const keys = many(140, [file("shared")], { wait: 4000, answer });
			const all = await Promise.all(keys.map((key) => timed(key)));
			const missed = all.filter(([status]) => status === 404);
			expect(missed).toHaveLength(12);
			for (const [, seconds] of missed) expect(seconds).toBeLessThan(3.5);
			expect(await held("results")).toHaveLength(128);
			expect(await errors()).toEqual(Array(12).fill("fill: too many other results wait for their files"));
			expect(await Promise.all(keys.map((key) => look(key)))).toEqual(Array(140).fill(200));
		});

		it("hold no more than about 8 MB each in memory", async () => {
			await look(await share("x"));
			const files = Array.from({ length: 10_000 }, (_, i) => ({ hash: sha256(`${i}`), size: 100_000_000 }));
			const answer = { status: 200, headers: EPOCH, body: "x".repeat(1000) };
			const keys = many(60, files, { trickle: 1000, answer });
			const before = memory(site.pid());
			expect(await Promise.all(keys.map((key) => look(key)))).toEqual(Array(60).fill(404));
			expect(memory(site.pid()) - before).toBeLessThan(60 * 10_000_000);
		});
	});

	describe("a slow or blocked cloud", () => {
		it("costs no lookup more than 9 s, and what came meanwhile hits later", async () => {
			const body = "x".repeat(110);
			const key = await share("x", [body]);
			cloud.fail({ path: sha256(body), trickle: 100 });
			const [status, seconds] = await timed(key);
			expect(status).toBe(404);
			expect(seconds).toBeGreaterThan(7.5);
			expect(seconds).toBeLessThan(9);
			await until("it is there", async () => (await held("results")).length, 15);
			asked();
			expect(await look(key)).toBe(200);
			expect(asked()).toEqual([]);

			cloud.fail({ stall: "head" });
			const [missed, waited] = await timed(sha256("y"));
			expect(missed).toBe(404);
			expect(waited).toBeLessThan(6);
		});

		it("is away after 3 lookups that ran out of time", async () => {
			const keys = [];
			for (const name of "abcd") keys.push(await share(name, [name.repeat(100)]));
			await look(keys[3]);
			await later(DAY);
			cloud.fail({ trickle: 200 });
			const all = await Promise.all(keys.slice(0, 3).map((key) => timed(key)));
			for (const [status, seconds] of all) {
				expect(status).toBe(404);
				expect(seconds).toBeLessThan(9);
			}
			asked();
			expect([await look(keys[3]), await look(sha256("e"))]).toEqual([200, 404]);
			expect(asked()).toEqual([]);
		});

		it("is not away while a large file comes over a slow line", async () => {
			const [body, other] = ["x".repeat(1_000_000), await share("y")];
			const key = await share("x", [body]);
			cloud.fail({ path: sha256(body), trickle: 1000, piece: 100_000 });
			for (const [status, seconds] of await Promise.all(Array.from({ length: 4 }, () => timed(key)))) {
				expect(status).toBe(404);
				expect(seconds).toBeGreaterThan(7.5);
			}
			expect(await look(other)).toBe(200);
			await until("it is there", async () => (await held("results")).includes(key), 15);
			asked();
			expect(await look(key)).toBe(200);
			expect(asked()).toEqual([]);
		});

		it("is not to blame for a time-out while much comes over a slow line", async () => {
			const [body, other] = ["x".repeat(1_400_000), await share("y")];
			const key = await share("x", [body]);
			const heads = ["a", "b", "c"].map(sha256);
			const texts = ["d", "e", "f"].map(sha256);
			const pieces = [];
			for (const name of ["g", "h", "i"]) pieces.push(await share(name));
			const slow = { path: sha256(body), trickle: 1000, piece: 100_000 };
			const stalled = heads.map((path): Fault => ({ path, stall: "head" }));
			cloud.fail(
				slow,
				...stalled,
				...texts.map((path): Fault => ({ path, answer: { status: 507, headers: EPOCH, body: "full" }, trickle: 4000 })),
				...["g", "h", "i"].map((name): Fault => ({ path: sha256(`a file of ${name}`), stall: "body" })),
			);
			const large = look(key);
			await arrived(2);
			const all = await Promise.all([...heads, ...texts, ...pieces].map((key) => look(key)));
			expect(all).toEqual(Array(9).fill(404));
			const fills = async () => (await errors()).filter((error) => /broke off: timed out$/.test(error));
			await until("the pieces are given up", async () => (await fills()).length === 3, 10);
			expect(await look(other)).toBe(200);
			await large;

			// With nothing else on the line, 3 such heads are enough.
			await until("it is there", async () => (await held("results")).includes(key), 15);
			await later(60);
			cloud.fail(...stalled);
			await Promise.all(heads.map((key) => look(key)));
			expect(await errors()).toContainEqual(expect.stringMatching(/^cloud: the cloud is away, .* in time$/));
		}, 60_000);

		describe("during uploads", () => {
			const names = [1, 2, 3, 4].map((i) => `result ${i}`);
			let client: AbortController;
			let send: (body: string) => Promise<unknown>;
			beforeEach(async () => {
				for (const name of names) await share(name, [name.repeat(20)]);
				await look(sha256("not there"));
				client = new AbortController();
				const { signal } = client;
				const headers = { Authorization: await job(site.now()) };
				send = (body) =>
					fetch(`${site.base()}/one/cas/${sha256(body)}`, { method: "PUT", body, headers, signal }).catch(() => {});
			});
			afterEach(() => client.abort());
			/** Three lookups run out of time while uploads meet this fault. Returns whether the site then asks on. */
			async function asksOn(fault: Fault, uploads: () => Promise<unknown>) {
				cloud.fail({ method: "GET", trickle: 200 }, { method: "PUT", ...fault });
				void uploads();
				// The buffers of the system are full by then.
				await new Promise((resolve) => setTimeout(resolve, 2000));
				const [other = "", ...late] = names.map(sha256).reverse();
				expect((await Promise.all(late.map((key) => timed(key)))).map(([status]) => status)).toEqual([404, 404, 404]);
				cloud.fail();
				return (await look(other)) === 200;
			}

			it("is not away while a large one goes over a slow line", async () => {
				expect(await asksOn({ slow: 100 }, () => send("x".repeat(40_000_000)))).toBe(true);
			});

			it("is not away while it takes one small one after the other", async () => {
				const all = async () => {
					for (let i = 0; !client.signal.aborted; i++) await send(`${i}`.padEnd(100_000, "."));
				};
				expect(await asksOn({ wait: 300 }, all)).toBe(true);
			});

			it("is away when it takes nothing of them either", async () => {
				// They begin while the lookups wait, so all that this machine holds of them has just been sent.
				const all = async () => {
					await new Promise((resolve) => setTimeout(resolve, 4000));
					await Promise.all(["a", "b", "c", "d"].map((body) => send(body.repeat(300_000))));
				};
				expect(await asksOn({ within: "stall" }, all)).toBe(false);
			});
		});

		it("leaves what is held for 7 days", async () => {
			const key = await share("x");
			await look(key);
			cloud.fail({ answer: { status: 403, body: "blocked" } });
			await later(DAY);
			for (let i = 0; i < 5; i++) expect(await look(key), "also after the first bad answer").toBe(200);
			await later(6 * DAY);
			expect([await look(key), await look(sha256("y"))]).toEqual([200, 404]);
			await later(DAY);
			expect(await look(key)).toBe(404);
			cloud.fail();
			await later(60);
			expect(await look(key)).toBe(200);
		});

		it("leaves nothing of an older epoch", async () => {
			const [x, y] = [await share("x"), await share("y")];
			await look(x);
			await look(y);
			await cloud.worker.ask({ sql: [EMPTIED] });
			await later(300);
			expect(await look(x), "it hears the new one").toBe(200);
			cloud.fail({ answer: { status: 403 } });
			for (let i = 0; i < 4; i++) expect([await look(x), await look(y)]).toEqual([200, 404]);
		});
	});

	describe("a site whose own store stands still", () => {
		/** Nobody else gets at its database meanwhile. */
		async function stalled<T>(what: () => Promise<T>) {
			const db = new DatabaseSync(join(site.state, "one/db.sqlite"));
			db.exec("BEGIN IMMEDIATE");
			try {
				return await what();
			} finally {
				db.exec("ROLLBACK");
				db.close();
			}
		}
		// Each request is counted too.
		beforeEach(() => site.ask({ chance: 0 }));
		afterEach(() => site.ask({ chance: 1 }));

		it("ends each lookup within 9 s", async () => {
			const key = await share("x");
			cloud.fail({ path: sha256("a file of x"), wait: 500 });
			const filling = timed(key);
			await arrived(2);
			const all = await stalled(async () => {
				const first = timed(key, BOB);
				await new Promise((resolve) => setTimeout(resolve, 1000));
				return Promise.all([filling, first, timed(sha256("y"))]);
			});
			for (const [status, seconds] of all) {
				expect([404, 503]).toContain(status);
				expect(seconds).toBeLessThan(9.5);
			}
		});

		it("does not read on for a lookup whose time is over", async () => {
			const [first, second] = await stalled(async () => {
				const first = timed(sha256("x"));
				await new Promise((resolve) => setTimeout(resolve, 1000));
				return Promise.all([first, timed(sha256("y"))]);
			});
			// The second had to wait for the first, and has never seen the store.
			expect(first[0]).toBe(503);
			expect(second[0]).toBe(404);
			expect(second[1]).toBeLessThan(9.5);
		});

		it("hands on the cloud's 200 to an upload", async () => {
			const headers = { Authorization: await job(site.now()) };
			const send = async (path: string, body: string | Uint8Array<ArrayBuffer>) => {
				const start = Date.now();
				const sent = await fetch(`${site.base()}/one/${path}`, { method: "PUT", body, headers });
				return [sent.status, sent.headers.get("X-Stockhand-Outcome"), (Date.now() - start) / 1000];
			};
			const soon = expect.toSatisfy((seconds: number) => seconds < 8.5, "within 8.5 s");
			for (const [path, body] of [
				[`ac/${sha256("x")}`, actionResult([])],
				[`cas/${sha256("a file")}`, "a file"],
			] as const) {
				await stalled(async () => {
					const sent = send(path, body);
					await until("the cloud has it", async () => cloud.seen.length, 3);
					expect(await sent).toEqual([200, "stored", soon]);
				});
				cloud.seen.length = 0;
			}

			// Also when it stands still only after the question, and another request is before this one.
			cloud.fail({ method: "PUT", wait: 1000 });
			const sent = send(`ac/${sha256("y")}`, actionResult([]));
			await arrived(1);
			await stalled(async () => {
				const other = look(sha256("z"));
				expect(await sent).toEqual([200, "stored", soon]);
				await other;
			});
			await later(60);
			expect([await look(sha256("x")), await look(sha256("y"))]).toEqual([200, 200]);
		});
	});

	describe("a site that is full", () => {
		it("asks nothing for what it lacks, and again after the timer", async () => {
			const [x, y] = [await share("x"), await share("y")];
			await look(x);
			await site.ask({ sql: ["UPDATE state SET full = 1"] });
			asked();
			const missed = await get(`ac/${y}`);
			expect([missed.status, await missed.text()]).toEqual([
				404,
				"not stored, and there is no room to get it from the cloud\n",
			]);
			expect(await look(x)).toBe(200);
			expect(asked()).toEqual([]);
			await later(DAY);
			expect(await look(x), "what it holds is still confirmed").toBe(200);
			expect(asked()).toEqual([ac(x)]);
			await site.ask({ tick: true });
			expect(await look(y)).toBe(200);
		});

		it("asks nothing for a minute when a file did not fit", async () => {
			const bodies = [large("a"), large("b")];
			const [x, y, z] = [await share("x", [bodies[0]]), await share("y", [bodies[1]]), await share("z")];
			const { projects } = site.plan();
			const most = (max_bytes: number) => site.ask({ projects: { one: { ...projects?.one, max_bytes } } });
			await most(30_000);
			expect([await look(x), await look(y)]).toEqual([200, 404]);
			asked();
			await most(50_000);
			expect([await look(y), await look(z), await look(x)]).toEqual([404, 404, 200]);
			expect(asked()).toEqual([]);
			await later(60);
			expect([await look(y), await look(z)]).toEqual([200, 200]);
		});

		it("does the same when the disk takes nothing, and does not blame the cloud", async () => {
			const [x, y] = [await share("x", [large("x")]), await share("y")];
			const folder = join(site.state, "one/tmp");
			renameSync(folder, `${folder}.away`);
			try {
				expect(await look(x)).toBe(404);
				expect(await errors()).toEqual([expect.stringMatching(/^fill: .*blobs.*No such file/)]);
				asked();
				expect(await look(y)).toBe(404);
				expect(asked()).toEqual([]);
			} finally {
				renameSync(`${folder}.away`, folder);
			}
			await later(60);
			expect([await look(x), await look(y)]).toEqual([200, 200]);
		});

		it("answers in time though its own store is slow", async () => {
			const key = await share("x");
			cloud.fail({ path: sha256("a file of x"), wait: 500 });
			const found = timed(key);
			await arrived(2);
			// It keeps the database for some seconds.
			const count = "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 30000000)";
			const busy = site.ask({ sql: [`${count} SELECT max(i) FROM n`] });
			const [status, seconds] = await found;
			expect([200, 404]).toContain(status);
			expect(seconds).toBeLessThan(9.5);
			await busy;
			await later(60);
			expect(await look(key)).toBe(200);
		});
	});
});
