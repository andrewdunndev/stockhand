import { request } from "node:http";
import { exportPKCS8, exportSPKI, generateKeyPair, importPKCS8, type JWTHeaderParameters, UnsecuredJWT } from "jose";
import { beforeEach, describe, expect, it } from "vitest";
import type { CiRule } from "../src/config.ts";
import { actionResult } from "./messages.ts";
import { jwk, keySet, MAIN, privateKey, publicKey, sign, until } from "./server.ts";
import {
	ACTION,
	audience,
	basic,
	cache,
	counted,
	DAYS,
	errors,
	job,
	person,
	CI as read,
	send,
	set,
	sha256,
	small,
	sql,
	told,
	CI_MAIN as write,
} from "./suite.ts";

const BODY = small("built on main");
const FILE = `cas/${sha256(BODY)}`;
const stranger = await generateKeyPair("RS256");

const put = async (as: string, project = "one") => (await send(`/${project}/${FILE}`, { as, body: BODY })).status;
const get = async (as: string, project = "one") => (await send(`/${project}/${FILE}`, { as })).status;
const files = async (project: string) => (await cache.ask({ project, sql: ["SELECT 1 FROM files"] })).rows.length;
const stored = async () => (await files("one")) + (await files("two"));
/** What this caller has used up today. */
const spend = (who: string, column: "requests" | "rows", number: number) =>
	sql(`INSERT INTO usage (who, day, ${column}) VALUES ('${who}', ${DAYS}, ${number})
		ON CONFLICT DO UPDATE SET ${column} = excluded.${column}`);

/** As `job`, but with another header or key. */
const signed = async (header: Partial<JWTHeaderParameters>, key: CryptoKey | Uint8Array = privateKey) =>
	basic(await sign(cache.now(), { aud: audience(), job_id: "7", ...MAIN }, header, key));

it("refuses an empty token, also when the settings have its hash", async () => {
	await set({ readers: [{ name: "ann", sha256: sha256("") }] });
	expect(await get(basic(""))).toBe(401);
});

describe("a CI job's ID token", () => {
	it("lets a push to protected main write and read, and logs the job", async () => {
		const main = await job();
		expect(await put(main)).toBe(200);
		expect(await get(main)).toBe(200);
		expect(await stored()).toBe(1);
		expect((await cache.lines()).at(-1)).toMatchObject({ who: "job 7" });
		expect(cache.output()).not.toContain(atob(main.slice("Basic ".length)).slice("login:".length));
	});

	it.each<[string, object]>([
		["another protected branch", { ref_path: "refs/heads/stable" }],
		["a tag", { ref_type: "tag" }],
		["a branch that is not protected", { ref_protected: "false" }],
		["a pipeline started by hand", { pipeline_source: "web" }],
		["a merge request", { pipeline_source: "merge_request_event" }],
	])("lets %s read and not write", async (_, claims) => {
		const login = await job(claims);
		expect(await put(login)).toBe(403);
		expect(await stored()).toBe(0);
		expect(await get(login)).toBe(404);
		await set({ ci_rules: [write] });
		expect(await get(login)).toBe(401);
	});

	it("lets nobody but a writer send a result", async () => {
		const count = async () => (await sql("SELECT 1 FROM results")).length;
		const put = async (as: string | null) => (await send(`/one/ac/${ACTION}`, { as, body: actionResult([]) })).status;
		const main = await job();
		expect(await put(person("ann"))).toBe(403);
		expect(await put(await job({ ref_path: "refs/heads/topic" }))).toBe(403);
		expect(await put(null)).toBe(401);
		await set({ ci_rules: [read] });
		expect(await put(main)).toBe(403);
		expect(await count()).toBe(0);
		// The result itself is fine.
		await set({ ci_rules: [read, write] });
		expect(await put(main)).toBe(200);
		expect(await count()).toBe(1);
	});

	it("gives a reader's own limit on requests a day", async () => {
		await set({ readers: [{ name: "ann", sha256: sha256("ann's token"), max_requests_day: 5 }] });
		await send("/one/usage", { as: person("ann"), chance: 0 });
		expect(await counted()).toEqual(["ann"]);
		const ask = () => send(`/one/ac/${ACTION}`, { as: person("ann") });
		await spend("ann", "requests", 4);
		expect((await ask()).status).toBe(404);
		await spend("ann", "requests", 5);
		expect(await told(await ask())).toEqual([507, expect.stringMatching(/^your requests for today/)]);
	});

	describe("with a farm", () => {
		/** As GitLab sends it: the runner's ID is a number, all other IDs are strings. */
		const ON = { runner_id: 201, runner_environment: "self-hosted" };
		beforeEach(() =>
			set({
				farm: [
					{ member: "ann", runners: [200, 201], max_requests_day: 5, max_rows_day: 6 },
					{ member: "bob", runners: [300] },
				],
			}),
		);

		it("lets main write on a member's runner, and counts for that member", async () => {
			const login = await job(ON);
			expect(await put(login)).toBe(200);
			expect((await cache.lines()).at(-1)).toMatchObject({ who: "job 7" });
			expect(await sql("SELECT writer FROM files")).toEqual([{ writer: "ann" }]);
			await send("/one/usage", { as: login, chance: 0 });
			expect(await counted()).toEqual(["ann"]);
			const write = (name: string) => send(`/one/cas/${sha256(name)}`, { as: login, body: small(name) });
			await spend("ann", "requests", 4);
			await spend("ann", "rows", 5);
			expect((await write("below")).status).toBe(200);
			await spend("ann", "rows", 6);
			expect(await told(await write("above"))).toEqual([507, expect.stringMatching(/^your database writes for today/)]);
			await spend("ann", "requests", 5);
			expect(await told(await write("above"))).toEqual([507, expect.stringMatching(/^your requests for today/)]);
		});

		it.each<[string, object, string]>([
			["another runner", { ...ON, runner_id: 202 }, "ci"],
			["GitLab's own runner", { ...ON, runner_environment: "gitlab-hosted" }, "ci"],
			["a runner_id that is text", { ...ON, runner_id: "201" }, "ci"],
			["no runner_id", { runner_environment: "self-hosted" }, "ci"],
			["no write rule that matches", { ...ON, pipeline_source: "merge_request_event" }, "ann"],
		])("lets a job only read with %s", async (_, claims, who) => {
			const login = await job(claims);
			expect(await put(login)).toBe(403);
			expect(await stored()).toBe(0);
			expect(await get(login)).toBe(404);
			await send("/one/usage", { as: login, chance: 0 });
			expect(await counted()).toEqual([who]);
		});

		it("lets nobody write while it is empty, and refuses a runner without any rule", async () => {
			await set({ farm: [] });
			expect(await put(await job(ON))).toBe(403);
			await set({ farm: [{ member: "ann", runners: [201] }] });
			expect(await put(await job({ ...ON, project_id: "43" }))).toBe(401);
		});
	});

	const unsigned = () =>
		basic(
			new UnsecuredJWT({
				...{ iss: "https://gitlab.com", aud: audience(), exp: Math.floor(cache.now()) + 600 },
				...{ job_id: "7", ...MAIN },
			}).encode(),
		);
	const hmac = async () => signed({ alg: "HS256" }, new TextEncoder().encode(await exportSPKI(publicKey)));
	const rs512 = async () => signed({ alg: "RS512" }, await importPKCS8(await exportPKCS8(privateKey), "RS512"));
	it.each<[string, () => string | Promise<string>]>([
		["another project", () => job({ project_id: "43" })],
		["a project_id that is a number", () => job({ project_id: 42 })],
		["a project_id that is a list", () => job({ project_id: ["42"] })],
		["a fork's merge request from its main", () => job({ project_id: "43", pipeline_source: "merge_request_event" })],
		["another cache project's audience", () => job({ aud: audience("two") })],
		["a second audience", () => job({ aud: [audience(), "https://other.test"] })],
		["another issuer", () => job({ iss: "https://gitlab.example.com" })],
		["an expired one", () => job({ exp: Math.floor(cache.now()) - 1 })],
		["one that never expires", () => job({ exp: undefined })],
		["an unsigned one", unsigned],
		["one signed with the public key as HS256", hmac],
		["another algorithm with GitLab's key", rs512],
		["a stranger's signature", () => signed({}, stranger.privateKey)],
		["an unknown kid", () => signed({ kid: "k2" })],
	])("refuses %s", async (_, make) => {
		const login = await make();
		expect(await put(login)).toBe(401);
		expect(await get(login)).toBe(401);
		expect(await stored()).toBe(0);
		// Only what is wrong with it was refused.
		expect(await put(await job())).toBe(200);
	});

	it("takes the host from the config, never from the request", async () => {
		const other = await job({ aud: "https://other.test/one" });
		const headers = { Host: "other.test", Authorization: other, "Content-Length": BODY.length };
		// fetch sends no other Host.
		const status = await new Promise((resolve, reject) =>
			request(`${cache.base()}/one/${FILE}`, { method: "PUT", headers }, (response) => {
				response.resume();
				resolve(response.statusCode);
			})
				.on("error", reject)
				.end(BODY),
		);
		expect(status).toBe(401);
		const main = await job();
		await cache.ask({ host: null });
		expect(await put(main)).toBe(401);
		for (const host of ["undefined", "null"]) expect(await put(await job({ aud: `https://${host}/one` }))).toBe(401);
		expect((await errors()).map(({ error }) => error)).toEqual([expect.stringContaining("HOST")]);
	});

	it("does not serve one project's token to another", async () => {
		const one = await job();
		expect(await put(one)).toBe(200);
		expect(await put(one, "two")).toBe(401);
	});

	it("follows the rules as they are now, whatever it accepted before", async () => {
		const main = await job();
		expect(await put(main)).toBe(200);
		await set({ ci_rules: [read] });
		expect(await put(main)).toBe(403);
		await set({ ci_rules: undefined });
		expect(await get(main)).toBe(401);
	});
});

describe("ci_rules", () => {
	const without = (name: string) => Object.fromEntries(Object.entries(MAIN).filter(([key]) => key !== name));
	it.each<[string, unknown]>([
		...Object.keys(MAIN).map((name): [string, unknown] => [
			`a write rule without ${name}`,
			{ ...write, claims: without(name) },
		]),
		["a read rule without project_id", { ...read, claims: { ref_protected: "true" } }],
		["a key it does not know", { ...read, ref_path: "refs/heads/main" }],
		["a write rule for unprotected refs", { ...write, claims: { ...MAIN, ref_protected: "false" } }],
		["a write rule for tags", { ...write, claims: { ...MAIN, ref_type: "tag" } }],
		["a claim that is not a string", { ...read, claims: { project_id: 42 } }],
		["no claims", { ...read, claims: {} }],
		["another issuer", { ...read, issuer: "https://gitlab.example.com" }],
		["an unknown access", { ...read, access: "admin" }],
	])("refuses all CI, not people, on %s", async (_, rule) => {
		await set({ ci_rules: [read, write, rule as CiRule] });
		expect(await put(await job())).toBe(401);
		expect((await errors()).at(-1)).toMatchObject({ kind: "config", error: expect.stringContaining("ci_rules") });
		expect(await get(person("ann"))).toBe(404);
		expect(await put(person("ann"))).toBe(403);
	});
});

describe("GitLab's keys", () => {
	const { gitlab } = cache;
	const later = (seconds: number) => cache.ask({ ahead: (cache.plan().ahead ?? 0) + seconds });
	const other = keySet({ ...jwk, kid: "k2" });

	// A new process has no keys in memory.
	beforeEach(() => cache.restart());

	it("logs a mistake in the config once, not for every request", async () => {
		await set({ ci_rules: [{ ...write, issuer: "https://gitlab.example.com" }] });
		for (let i = 0; i < 3; i++) expect(await put(await job())).toBe(401);
		expect((await errors()).map(({ error }) => error)).toEqual([expect.stringContaining(audience())]);
	});

	it("fetches them once, whatever wrong tokens come", async () => {
		expect(await put(await job())).toBe(200);
		for (let i = 0; i < 5; i++) expect(await put(await signed({ kid: `x${i}` }))).toBe(401);
		expect(await put(basic("not a token"))).toBe(401);
		expect(gitlab.asked).toBe(1);
	});

	it("finds a new key after the pause", async () => {
		expect(await put(await job())).toBe(200);
		gitlab.answer = (response) => response.end(other);
		await later(11);
		expect(await put(await signed({ kid: "k2" }))).toBe(200);
		expect(await put(await job())).toBe(401);
	});

	it("drops a withdrawn key within the hour", async () => {
		expect(await put(await job())).toBe(200);
		gitlab.answer = (response) => response.end(other);
		await later(3601);
		expect(await put(await job())).toBe(401);
	});

	it.each<[string, typeof gitlab.answer]>([
		["no answer", (response) => response.destroy()],
		["an error", (response) => response.writeHead(502).end("down")],
		["no key set", (response) => response.end("{}")],
	])("answers CI 503 without keys, asks again only after the pause, and serves people: %s", async (_, down) => {
		gitlab.answer = down;
		for (let i = 0; i < 3; i++) expect(await put(await job())).toBe(503);
		expect(gitlab.asked).toBe(1);
		expect(await get(person("ann"))).toBe(404);
		expect(await get(basic("wrong"))).toBe(401);
		gitlab.answer = gitlab.good;
		await later(11);
		expect(await put(await job())).toBe(200);
	});

	it("asks at most 4 times at once, however many forged tokens come, and then lets a job in", async () => {
		const waiting: (() => void)[] = [];
		gitlab.answer = (response) => waiting.push(() => response.destroy());
		const forged = await signed({}, stranger.privateKey);
		const answers = Array.from({ length: 50 }, () => put(forged));
		await until("4 fetches", async () => gitlab.asked >= 4);
		// Long enough for all 50 to have got as far as the first.
		await new Promise((resolve) => setTimeout(resolve, 200));
		for (const fail of waiting) fail();
		expect(new Set(await Promise.all(answers))).toEqual(new Set([503]));
		expect(gitlab.asked).toBe(4);
		gitlab.answer = gitlab.good;
		await later(11);
		expect(await put(forged)).toBe(401);
		expect(await put(await job())).toBe(200);
	});

	it("lets a burst of 100 in on a slow first fetch, with at most 4 fetches", async () => {
		gitlab.answer = (response) => setTimeout(() => gitlab.good(response), 1000);
		const main = await job();
		const answers = await Promise.all(Array.from({ length: 100 }, () => get(main)));
		expect(new Set(answers)).toEqual(new Set([404]));
		expect(gitlab.asked).toBeLessThanOrEqual(4);
	});

	it("ends the wait at once when a fetch fails", async () => {
		gitlab.answer = (response) => setTimeout(() => response.destroy(), 300);
		const [main, start] = [await job(), Date.now()];
		const answers = await Promise.all(Array.from({ length: 20 }, () => get(main)));
		expect(new Set(answers)).toEqual(new Set([503]));
		expect(Date.now() - start).toBeLessThan(2000);
	});

	it("asks again when 4 fetches were cut off and never ended", async () => {
		gitlab.answer = () => {};
		const main = await job();
		// They end with the program, if not before.
		for (let i = 0; i < 4; i++) put(main).catch(() => {});
		await until("4 fetches", async () => gitlab.asked === 4);
		gitlab.answer = gitlab.good;
		await later(6);
		expect(await put(await job())).toBe(200);
	});

	it("goes on with old keys while GitLab is down", async () => {
		expect(await put(await job())).toBe(200);
		gitlab.answer = (response) => response.destroy();
		await later(3601);
		expect(await put(await job())).toBe(200);
		expect(gitlab.asked).toBe(2);
	});
});
