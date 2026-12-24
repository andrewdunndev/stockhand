import { applyD1Migrations, createExecutionContext, type D1Migration, waitOnExecutionContext } from "cloudflare:test";
import { env as testEnv } from "cloudflare:workers";
import {
	exportJWK,
	exportPKCS8,
	exportSPKI,
	generateKeyPair,
	importPKCS8,
	type JWTHeaderParameters,
	SignJWT,
	UnsecuredJWT,
} from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Env, serve } from "../src/app";
import { sha256 } from "../src/cache";
import type { CiRule, Config } from "../src/config";
import type { Identify } from "../src/identity";
import { actionResult } from "./messages";

const stores = testEnv as unknown as {
	MIGRATIONS: D1Migration[];
	DB_ONE: D1Database;
	DB_TWO: D1Database;
	BUCKET_ONE: R2Bucket;
	BUCKET_TWO: R2Bucket;
};
const ISSUER = "https://gitlab.com";
const BODY = new TextEncoder().encode("built on main");
const RESULT = actionResult([]);
/** What GitLab says about a push to protected main. */
const MAIN = {
	project_id: "42",
	ref_path: "refs/heads/main",
	ref_type: "branch",
	ref_protected: "true",
	pipeline_source: "push",
};
const write: CiRule = { issuer: ISSUER, claims: MAIN, access: "write" };
const read: CiRule = { issuer: ISSUER, claims: { project_id: "42" }, access: "read" };

const pair = await generateKeyPair("RS256", { extractable: true });
const stranger = await generateKeyPair("RS256");
// No `alg`, so that only our own list of algorithms can refuse another one.
const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", use: "sig" };

let identify: Identify;
let config: Config;
let env: Env;
let keys: ReturnType<typeof vi.fn<typeof fetch>>;
let log: ReturnType<typeof vi.spyOn>;
let errors: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
	for (const db of [stores.DB_ONE, stores.DB_TWO]) await applyD1Migrations(db, stores.MIGRATIONS);
});

beforeEach(async () => {
	for (const db of [stores.DB_ONE, stores.DB_TWO]) await db.exec("DELETE FROM files");
	config = {
		ci_rules: [read, write],
		readers: [{ name: "ann", sha256: await sha256(new TextEncoder().encode("ann")) }],
	};
	env = { ...stores, HOST: "cache.test", PROJECT_ONE: config, PROJECT_TWO: config };
	keys = vi.fn<typeof fetch>(async () => Response.json({ keys: [jwk] }));
	vi.stubGlobal("fetch", keys);
	// Nothing is counted by chance, only what a test asks for.
	vi.spyOn(Math, "random").mockReturnValue(0.9999);
	log = vi.spyOn(console, "log").mockImplementation(() => {});
	errors = vi.spyOn(console, "error").mockImplementation(() => {});
	// A new copy has no keys in memory.
	vi.resetModules();
	({ identify } = await import("../src/identity"));
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const payload = (claims: object = {}) => {
	const now = Math.floor(Date.now() / 1000);
	return { iss: ISSUER, aud: "https://cache.test/one", iat: now, exp: now + 600, job_id: "7", ...MAIN, ...claims };
};
const token = (
	claims: object = {},
	header: Partial<JWTHeaderParameters> = {},
	key: CryptoKey | Uint8Array = pair.privateKey,
) => new SignJWT(payload(claims)).setProtectedHeader({ alg: "RS256", kid: "k1", ...header }).sign(key);

async function send(method: "GET" | "PUT", password: string, base = "https://cache.test/one"): Promise<number> {
	const headers = { Authorization: `Basic ${btoa(`ci:${password}`)}`, "Content-Length": String(BODY.length) };
	const request = new Request(`${base}/cas/${await sha256(BODY)}`, {
		method,
		headers,
		body: method === "PUT" ? BODY : undefined,
	});
	const ctx = createExecutionContext();
	const { status } = await serve(request, env, ctx, identify);
	await waitOnExecutionContext(ctx);
	return status;
}
const put = (password: string, base?: string) => send("PUT", password, base);
const get = (password: string, base?: string) => send("GET", password, base);
async function stored(): Promise<number> {
	const counts = [stores.DB_ONE, stores.DB_TWO].map((db) => db.prepare("SELECT count(*) AS n FROM files").first("n"));
	return (await Promise.all(counts)).reduce<number>((sum, n) => sum + Number(n), 0);
}

describe("a CI job's ID token", () => {
	it("lets a push to protected main write and read, and logs the job", async () => {
		const main = await token();
		expect(await put(main)).toBe(200);
		expect(await get(main)).toBe(200);
		expect(await stored()).toBe(1);
		const line = log.mock.lastCall?.[0];
		expect(line).toContain('"who":"job 7"');
		expect(line).not.toContain(main);
	});

	it.each<[string, object]>([
		["another protected branch", { ref_path: "refs/heads/stable" }],
		["a tag", { ref_type: "tag" }],
		["a branch that is not protected", { ref_protected: "false" }],
		["a pipeline started by hand", { pipeline_source: "web" }],
		["a merge request", { pipeline_source: "merge_request_event" }],
	])("lets %s read and not write", async (_, claims) => {
		const password = await token(claims);
		expect(await put(password)).toBe(403);
		expect(await stored()).toBe(0);
		expect(await get(password)).toBe(404);
		config.ci_rules = [write];
		expect(await get(password)).toBe(401);
	});

	it("lets nobody but a writer send a result", async () => {
		const count = () => stores.DB_ONE.prepare("SELECT count(*) AS n FROM results").first("n");
		await stores.DB_ONE.exec("DELETE FROM results");
		const send = async (password?: string) => {
			const request = new Request(`https://cache.test/one/ac/${"a".repeat(64)}`, {
				method: "PUT",
				body: RESULT,
				headers: {
					"Content-Length": String(RESULT.length),
					...(password && { Authorization: `Basic ${btoa(`ci:${password}`)}` }),
				},
			});
			const ctx = createExecutionContext();
			const { status } = await serve(request, env, ctx, identify);
			await waitOnExecutionContext(ctx);
			return status;
		};
		const main = await token();
		expect(await send("ann")).toBe(403);
		expect(await send(await token({ ref_path: "refs/heads/topic" }))).toBe(403);
		expect(await send()).toBe(401);
		config.ci_rules = [read];
		expect(await send(main)).toBe(403);
		expect(await count()).toBe(0);
		// The result itself is fine.
		config.ci_rules = [read, write];
		expect(await send(main)).toBe(200);
		expect(await count()).toBe(1);
	});

	it("gives a reader's own limit on requests a day", async () => {
		const hash = await sha256(new TextEncoder().encode("ann's token"));
		config.readers = [{ name: "ann", sha256: hash, max_requests_day: 5 }];
		const headers = { Authorization: `Basic ${btoa("ann:ann's token")}` };
		const request = new Request("https://cache.test/one/usage", { headers });
		expect(await identify(request, config, null)).toMatchObject({ who: "ann", maxRequestsDay: 5 });
	});

	describe("with a farm", () => {
		/** As GitLab sends it: the runner's ID is a number, all other IDs are strings. */
		const ON = { runner_id: 201, runner_environment: "self-hosted" };
		const who = async (password: string) => {
			const request = new Request("https://cache.test/one/usage", {
				headers: { Authorization: `Basic ${btoa(`ci:${password}`)}` },
			});
			return identify(request, config, "https://cache.test/one");
		};
		beforeEach(() => {
			config.farm = [
				{ member: "ann", runners: [200, 201], max_requests_day: 5, max_rows_day: 6 },
				{ member: "bob", runners: [300] },
			];
		});

		it("lets main write on a member's runner, and counts for that member", async () => {
			const password = await token(ON);
			expect(await put(password)).toBe(200);
			expect(await who(password)).toEqual({
				...{ name: "job 7", access: "write", who: "ann", writer: "ann", maxRequestsDay: 5, maxRowsDay: 6 },
			});
			expect(await stores.DB_ONE.prepare("SELECT writer FROM files").first("writer")).toBe("ann");
		});

		it.each<[string, object, string]>([
			["another runner", { ...ON, runner_id: 202 }, "ci"],
			["GitLab's own runner", { ...ON, runner_environment: "gitlab-hosted" }, "ci"],
			["a runner_id that is text", { ...ON, runner_id: "201" }, "ci"],
			["no runner_id", { runner_environment: "self-hosted" }, "ci"],
			["no write rule that matches", { ...ON, pipeline_source: "merge_request_event" }, "ann"],
		])("lets a job only read with %s", async (_, claims, counted) => {
			const password = await token(claims);
			expect(await put(password)).toBe(403);
			expect(await stored()).toBe(0);
			expect(await get(password)).toBe(404);
			expect(await who(password)).toMatchObject({ access: "read", who: counted });
		});

		it("lets nobody write while it is empty, and refuses a runner without any rule", async () => {
			config.farm = [];
			expect(await put(await token(ON))).toBe(403);
			config.farm = [{ member: "ann", runners: [201] }];
			expect(await put(await token({ ...ON, project_id: "43" }))).toBe(401);
		});
	});

	const unsigned = () => new UnsecuredJWT(payload()).encode();
	const hmac = async () => token({}, { alg: "HS256" }, new TextEncoder().encode(await exportSPKI(pair.publicKey)));
	const rs512 = async () => token({}, { alg: "RS512" }, await importPKCS8(await exportPKCS8(pair.privateKey), "RS512"));
	it.each<[string, () => string | Promise<string>]>([
		["another project", () => token({ project_id: "43" })],
		["a project_id that is a number", () => token({ project_id: 42 })],
		["a project_id that is a list", () => token({ project_id: ["42"] })],
		["a fork's merge request from its main", () => token({ project_id: "43", pipeline_source: "merge_request_event" })],
		["another cache project's audience", () => token({ aud: "https://cache.test/two" })],
		["a second audience", () => token({ aud: ["https://cache.test/one", "https://other.test"] })],
		["another issuer", () => token({ iss: "https://gitlab.example.com" })],
		["an expired one", () => token({ exp: Math.floor(Date.now() / 1000) - 1 })],
		["one that never expires", () => token({ exp: undefined })],
		["an unsigned one", unsigned],
		["one signed with the public key as HS256", hmac],
		["another algorithm with GitLab's key", rs512],
		["a stranger's signature", () => token({}, {}, stranger.privateKey)],
		["an unknown kid", () => token({}, { kid: "k2" })],
	])("refuses %s", async (_, make) => {
		const password = await make();
		expect(await put(password)).toBe(401);
		expect(await get(password)).toBe(401);
		expect(await stored()).toBe(0);
	});

	it("takes the host from the config, never from the request", async () => {
		expect(await put(await token({ aud: "https://other.test/one" }), "https://other.test/one")).toBe(401);
		env.HOST = undefined;
		expect(await put(await token())).toBe(401);
		expect(await put(await token({ aud: "https://undefined/one" }))).toBe(401);
		expect(String(errors.mock.lastCall)).toContain("HOST");
	});

	it("does not serve one project's token to another", async () => {
		const one = await token();
		expect(await put(one)).toBe(200);
		expect(await put(one, "https://cache.test/two")).toBe(401);
	});

	it("follows the rules as they are now, whatever it accepted before", async () => {
		const main = await token();
		expect(await put(main)).toBe(200);
		config.ci_rules = [read];
		expect(await put(main)).toBe(403);
		config.ci_rules = undefined;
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
		config.ci_rules = [read, write, rule as CiRule];
		expect(await put(await token())).toBe(401);
		expect(String(errors.mock.lastCall)).toContain("ci_rules");
		expect(await get("ann")).toBe(404);
		expect(await put("ann")).toBe(403);
	});
});

describe("GitLab's keys", () => {
	const later = (seconds: number) => vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + seconds * 1000 });

	it("logs a mistake in the config once, not for every request", async () => {
		config.ci_rules = [{ ...write, issuer: "https://gitlab.example.com" }];
		for (let i = 0; i < 3; i++) expect(await put(await token())).toBe(401);
		expect(errors).toHaveBeenCalledTimes(1);
		expect(String(errors.mock.lastCall)).toContain("https://cache.test/one");
	});

	it("fetches them once, whatever wrong tokens come", async () => {
		expect(await put(await token())).toBe(200);
		for (let i = 0; i < 5; i++) expect(await put(await token({}, { kid: `x${i}` }))).toBe(401);
		expect(await put("not a token")).toBe(401);
		expect(keys.mock.calls.map(([url]) => url)).toEqual(["https://gitlab.com/oauth/discovery/keys"]);
	});

	it("finds a new key after the pause", async () => {
		expect(await put(await token())).toBe(200);
		keys.mockImplementation(async () => Response.json({ keys: [{ ...jwk, kid: "k2" }] }));
		later(11);
		expect(await put(await token({}, { kid: "k2" }))).toBe(200);
		expect(await put(await token())).toBe(401);
	});

	it("drops a withdrawn key within the hour", async () => {
		expect(await put(await token())).toBe(200);
		keys.mockImplementation(async () => Response.json({ keys: [{ ...jwk, kid: "k2" }] }));
		later(3601);
		expect(await put(await token())).toBe(401);
	});

	it.each<[string, () => Promise<Response>]>([
		["no answer", () => Promise.reject(new Error("down"))],
		["an error", async () => new Response("down", { status: 502 })],
		["no key set", async () => Response.json({})],
	])("answers CI 503 without keys, asks again only after the pause, and serves people: %s", async (_, down) => {
		keys.mockImplementation(down);
		for (let i = 0; i < 3; i++) expect(await put(await token())).toBe(503);
		expect(keys).toHaveBeenCalledTimes(1);
		expect(await get("ann")).toBe(404);
		expect(await get("wrong")).toBe(401);
		keys.mockImplementation(async () => Response.json({ keys: [jwk] }));
		later(11);
		expect(await put(await token())).toBe(200);
	});

	it("asks at most 4 times at once, however many forged tokens come, and then lets a job in", async () => {
		let fail = () => {};
		const down = new Promise<Response>((_, reject) => {
			fail = () => reject(new Error("down"));
		});
		keys.mockImplementation(() => down);
		const forged = await token({}, {}, stranger.privateKey);
		const answers = Array.from({ length: 50 }, () => put(forged));
		await vi.waitFor(() => expect(keys).toHaveBeenCalled());
		// Long enough for all 50 to have got as far as the first.
		await new Promise((resolve) => setTimeout(resolve, 200));
		fail();
		expect(new Set(await Promise.all(answers))).toEqual(new Set([503]));
		expect(keys).toHaveBeenCalledTimes(4);
		keys.mockImplementation(async () => Response.json({ keys: [jwk] }));
		later(11);
		expect(await put(forged)).toBe(401);
		expect(await put(await token())).toBe(200);
	});

	it("lets a burst of 100 in on a slow first fetch, with at most 4 fetches", async () => {
		keys.mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 1000));
			return Response.json({ keys: [jwk] });
		});
		const main = await token();
		const answers = await Promise.all(Array.from({ length: 100 }, () => get(main)));
		expect(new Set(answers)).toEqual(new Set([404]));
		expect(keys.mock.calls.length).toBeLessThanOrEqual(4);
	});

	it("ends the wait at once when a fetch fails", async () => {
		keys.mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 300));
			throw new Error("down");
		});
		const [main, start] = [await token(), Date.now()];
		const answers = await Promise.all(Array.from({ length: 20 }, () => get(main)));
		expect(new Set(answers)).toEqual(new Set([503]));
		expect(Date.now() - start).toBeLessThan(2000);
	});

	it("asks again when 4 fetches were cut off and never ended", async () => {
		keys.mockImplementation(() => new Promise(() => {}));
		for (let i = 0; i < 4; i++) void put(await token());
		await vi.waitFor(() => expect(keys).toHaveBeenCalledTimes(4));
		keys.mockImplementation(async () => Response.json({ keys: [jwk] }));
		later(6);
		expect(await put(await token())).toBe(200);
	});

	it("goes on with old keys while GitLab is down", async () => {
		expect(await put(await token())).toBe(200);
		keys.mockRejectedValue(new Error("down"));
		later(3601);
		expect(await put(await token())).toBe(200);
		expect(keys).toHaveBeenCalledTimes(2);
	});
});
