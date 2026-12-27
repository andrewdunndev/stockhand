// A site and its cloud: what the site sends there and when it sends nothing, and what becomes of an upload. Only the
// Rust program can be a site.
import { readdirSync } from "node:fs";
import { request } from "node:http";
import { get as httpsGet } from "node:https";
import { connect } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EPOCH, type Fault, sha256, startCloud, startImpostor, startSite } from "./cloud.ts";
import { actionResult, type Named, tree } from "./messages.ts";
import { MAIN, MIGRATIONS, memory as memoryOf, sign, until } from "./server.ts";

const DOOR = "the-door-value-0123456789";
const HOST = "cache.test";
const DAY = 86_400;
/** Without a name, as a site sends it on. */
const basic = (password: string, name = "") => `Basic ${btoa(`${name}:${password}`)}`;
const ANN = basic("ann's token");
const BOB = basic("bob's token");
/** A project in GitLab that the cloud does not know, and one whose jobs may only read there. */
const UNKNOWN = { project_id: "43" };
const READING = { project_id: "44" };
const ON_ANN = { runner_id: 200, runner_environment: "self-hosted" };

const large = (name: string, size = 100_000) => name.padEnd(size, ".");
const file = (body: string): Named & object => ({ hash: sha256(body), size: body.length });
const BAD = /^the cloud gave no usable answer: /;
const AWAY = "the cloud does not answer, it is asked again once a minute";

describe.skipIf(!process.env.TARGET)("a site and its cloud", () => {
	let cloud: Awaited<ReturnType<typeof startCloud>>;
	let site: Awaited<ReturnType<typeof startSite>>;
	let main: string;
	const secrets = [ANN, BOB, DOOR];
	const readers = ["ann", "bob"].map((name) => ({ name, sha256: sha256(`${name}'s token`) }));
	const rule = (claims: object) =>
		({ issuer: "https://gitlab.com", claims: { ...MAIN, ...claims }, access: "write" }) as const;
	const there = {
		readers,
		ci_rules: [rule({}), { issuer: "https://gitlab.com", claims: READING, access: "read" } as const],
	};
	const here = { readers, ci_rules: [rule({}), rule(UNKNOWN), rule(READING)] };
	let jobs = 0;
	/** The login of a new job on main. */
	async function job(claims = {}) {
		const token = { aud: `https://${HOST}/one`, job_id: `${++jobs}`, ...MAIN, ...claims };
		const login = basic(await sign(Date.now() / 1000, token));
		secrets.push(login);
		return login;
	}

	beforeAll(async () => {
		cloud = await startCloud();
		site = await startSite(cloud.url, `${DOOR}\n`);
		await cloud.worker.ask({ host: HOST, sql: MIGRATIONS });
	});
	afterAll(async () => {
		await Promise.all([site?.stop(), cloud?.stop()]);
	});
	beforeEach(async () => {
		cloud.fail();
		const empty = ["DELETE FROM results", "DELETE FROM files"];
		const none = async ({ ask }: Pick<typeof site, "ask">) =>
			Object.fromEntries((await ask({})).objects.map((key) => [key, null]));
		await cloud.worker.ask({
			projects: { one: there },
			objects: await none(cloud.worker),
			sql: [...empty, "UPDATE state SET requests = 0, full = 0, bytes = 0"],
		});
		// It forgets what it knew of the cloud.
		await site.restart(0);
		await site.ask({
			host: HOST,
			projects: { one: here },
			objects: await none(site),
			sql: [...empty, "UPDATE cloud SET epoch = '', changes = 0", "UPDATE state SET full = 0, bytes = 0, requests = 0"],
		});
		await site.forget();
		cloud.seen.length = 0;
		main = await job();
	});
	afterEach(async () => {
		expect(await site.broken()).toEqual([]);
		await until("no file is on its way", async () => !readdirSync(join(site.state, "one/tmp")).length, 10);
		const output = site.output();
		for (const secret of secrets) expect(output).not.toContain(secret.replace("Basic ", ""));
	});

	type Said = [status: number, words: string];
	const send = (
		path: string,
		body: string | Uint8Array<ArrayBuffer>,
		login = main,
		more: Record<string, string> = {},
	) => fetch(`${site.base()}/one/${path}`, { method: "PUT", body, headers: { ...more, Authorization: login } });
	const said = async (response: Response): Promise<Said> => [response.status, (await response.text()).trimEnd()];
	const upload = async (body: string, login = main) => said(await send(`cas/${sha256(body)}`, body, login));
	/** Uploads a result with this name. */
	const store = async (name: string, files: string[] = [], login = main) =>
		send(`ac/${sha256(name)}`, actionResult(files.map(file), [], name), login);
	const get = (path: string, login = ANN) => fetch(`${site.base()}/one/${path}`, { headers: { Authorization: login } });
	/** Looks up a result that nobody has, always another one. */
	let unknown = 0;
	const look = async (login = ANN) => (await said(await get(`ac/${sha256(`${++unknown}`)}`, login)))[0];
	const held = async (table: string, of: { ask: typeof site.ask } = site) =>
		(await of.ask({ sql: [`SELECT hash FROM ${table} ORDER BY hash`] })).rows.map(({ hash }) => hash);
	/** What the cloud was asked since the last time. */
	const asked = () => cloud.seen.splice(0).map(({ method, path }) => `${method} ${path.slice(5)}`);
	/** The site's clock goes on. */
	const later = (seconds: number) => site.ask({ ahead: (site.plan().ahead ?? 0) + seconds });
	const twice = async (what: () => Promise<Said>) => [await what(), await what()];

	it("makes its tables by itself, and D1 has none of them", async () => {
		const columns = `SELECT name FROM pragma_table_info('results') WHERE name IN ('asked', 'change')`;
		expect((await site.ask({ sql: [columns] })).rows).toHaveLength(2);
		expect((await site.ask({ sql: ["SELECT * FROM cloud"] })).rows).toEqual([{ epoch: "", changes: 0 }]);
		expect((await cloud.worker.ask({ sql: [columns] })).rows).toEqual([]);
	});

	it("sends an upload with login and door, and nothing else of the client's", async () => {
		const mine = { "x-door": "mine", "X-Other": "1", Cookie: "a=b", "User-Agent": "bazel" };
		const sent = await send(`cas/${sha256("a file")}`, "a file", main, mine);
		expect([sent.status, sent.headers.get("X-Stockhand-Outcome")]).toEqual([200, "stored"]);
		const headers = {
			authorization: main,
			"content-length": "6",
			host: new URL(cloud.url).host,
			"user-agent": expect.stringMatching(/^stockhand\/\d+\.\d+\.\d+$/),
			"x-door": DOOR,
		};
		expect(cloud.seen).toEqual([{ method: "PUT", path: `/one/cas/${sha256("a file")}`, bytes: 6, headers }]);
	});

	it("sends nothing to a server whose certificate it cannot check", async () => {
		const impostor = await startImpostor();
		const other = await startSite(impostor.url);
		try {
			await other.ask({ host: HOST, projects: { one: here } });
			const sent = await fetch(`${other.base()}/one/cas/${sha256("a file")}`, {
				method: "PUT",
				body: "a file",
				headers: { Authorization: main },
			});
			expect(await said(sent)).toEqual([507, expect.stringMatching(/certificate/i)]);
			expect(impostor.seen).toEqual([]);
			// Whoever trusts it is served, so only the certificate was in the way.
			const status = await new Promise((resolve, reject) => {
				httpsGet(impostor.url, { ca: impostor.cert }, (response) => resolve(response.resume().statusCode)).on(
					"error",
					reject,
				);
			});
			expect([status, impostor.seen]).toEqual([200, ["GET /"]]);
		} finally {
			impostor.stop();
			await other.stop();
		}
	});

	it("does not send what its own rules refuse", async () => {
		expect(await upload("a file", ANN)).toEqual([403, "this token may only read"]);
		expect((await upload("a file", basic("nobody's")))[0]).toBe(401);
		expect((await send(`ac/${sha256("x")}`, new Uint8Array(1024 * 1024 + 1))).status).toBe(413);
		expect(asked()).toEqual([]);
	});

	it("takes no answer that is not the Worker's, and follows no redirect", async () => {
		const location = { Location: `${cloud.url}/elsewhere` };
		const faults: Fault[] = [
			{ answer: { status: 200, body: "a portal" } },
			{ answer: { status: 200, headers: { "X-Stockhand-Epoch": "" } } },
			{ answer: { status: 401, headers: { "WWW-Authenticate": "Basic" } } },
			{ answer: { status: 302, headers: location } },
			{ answer: { status: 503, headers: EPOCH } },
			{ close: "head" },
			{ within: "close" },
		];
		for (const [i, fault] of faults.entries()) {
			for (const body of [`file ${i}`, large(`file ${i}`)]) {
				cloud.fail(fault);
				cloud.seen.length = 0;
				expect(await upload(body), JSON.stringify(fault)).toEqual([507, expect.stringMatching(BAD)]);
				expect(cloud.seen).toHaveLength(fault.within ? 0 : 1);
				cloud.fail();
				expect(await upload(body), "one bad answer changes nothing").toEqual([200, ""]);
			}
		}
		cloud.fail({ answer: { status: 413, body: "<html>" } });
		for (let i = 0; i < 4; i++) {
			expect(await upload("large")).toEqual([413, "the cloud takes no file this large"]);
		}
	});

	it("asks once a minute while away, and only one asks", async () => {
		cloud.fail({ answer: { status: 503 } });
		const bad: Said = [507, "the cloud gave no usable answer: it answered 503, and not as the cache does"];
		for (let i = 0; i < 3; i++) expect(await upload("a file")).toEqual(bad);
		expect([await upload("a file"), await look()]).toEqual([[507, AWAY], 404]);
		await later(59);
		expect(await upload("a file")).toEqual([507, AWAY]);
		expect(cloud.seen).toHaveLength(3);

		const all = () => Promise.all(Array.from({ length: 10 }, () => upload("a file")));
		await later(1);
		expect((await all()).sort()).toEqual([...Array(9).fill([507, AWAY]), bad]);
		expect(cloud.seen).toHaveLength(4);

		cloud.fail();
		await later(59);
		expect(await upload("a file")).toEqual([507, AWAY]);
		await later(1);
		expect(await upload("a file")).toEqual([200, ""]);
		expect(await all()).toEqual(Array(10).fill([200, ""]));
		// One line when it goes, and one when it comes back.
		const lines = (await site.lines()).filter(({ kind }) => kind === "cloud");
		expect(lines).toEqual([
			{ kind: "cloud", error: expect.stringMatching(/^the cloud is away, .*: it answered 503/) },
			{ kind: "cloud", note: "the cloud answers again" },
		]);
	});

	it("a 507 stops one kind for one name", async () => {
		cloud.fail({ path: sha256("full"), answer: { status: 507, headers: EPOCH, body: "full\n" } });
		expect(await upload("full")).toEqual([507, "full"]);
		asked();
		expect(await upload("a file"), "in the cloud's words").toEqual([507, "full"]);
		expect(await upload("a file", await job()), "the same name with another login").toEqual([507, "full"]);
		expect(asked()).toEqual([]);
		expect(await look(main)).toBe(404);
		expect(asked()).toHaveLength(1);
		await later(60);
		expect([await upload("a file"), await upload("a file")]).toEqual([
			[200, ""],
			[200, ""],
		]);

		await cloud.worker.ask({ sql: ["UPDATE state SET requests = 3000000"] });
		asked();
		expect([await look(), await look()]).toEqual([404, 404]);
		expect(asked()).toHaveLength(1);
		await cloud.worker.ask({ sql: ["UPDATE state SET requests = 0"] });
		await look(BOB);
		expect(asked()).toHaveLength(1);
		expect((await upload("a file"))[0]).toBe(200);
	});

	it("tries a refusal again once a minute", async () => {
		cloud.fail({ answer: { status: 507, headers: EPOCH, body: "full\n" } });
		expect(await upload("a file")).toEqual([507, "full"]);
		await later(60);
		const all = await Promise.all(Array.from({ length: 10 }, () => upload("a file")));
		expect(all).toEqual(Array(10).fill([507, "full"]));
		expect(cloud.seen).toHaveLength(2);
	});

	it("a 401 stops both kinds for one login, and a 403 its uploads", async () => {
		const stranger = await job(UNKNOWN);
		const words = "no valid token for this project, check the netrc entry for this host";
		expect(await twice(() => upload("a file", stranger))).toEqual([
			[401, words],
			[401, words],
		]);
		expect(await look(stranger)).toBe(401);
		expect(asked()).toHaveLength(1);
		expect(await look(await job()), "the same name with another login").toBe(404);

		const reader = await job(READING);
		const refused = [403, "this token may only read"];
		asked();
		expect(await twice(() => upload("a file", reader))).toEqual([refused, refused]);
		expect(asked()).toHaveLength(1);
		expect(await look(reader)).toBe(404);
		expect(asked()).toHaveLength(1);
		expect((await upload("a file"))[0]).toBe(200);
	});

	/** Uploads a file, but says at first only that it will. */
	const dawdle = (body: string, wait: number) =>
		new Promise((resolve, reject) => {
			const headers = { Authorization: main, "Content-Length": body.length };
			const client = request(`${site.base()}/one/cas/${sha256(body)}`, { method: "PUT", headers });
			client.on("error", reject).on("response", (response) => resolve(response.resume().statusCode));
			client.flushHeaders();
			setTimeout(() => client.end(body), wait);
		});

	it("waits 30 s for an upload to go on, 5 s for another head, and 10 s for the next piece", async () => {
		/** Begins one with this fault. Returns what came of it, and after how many seconds. */
		const timed = async <T>(ask: () => Promise<T>) => {
			const start = Date.now();
			return [await ask(), (Date.now() - start) / 1000];
		};
		const x = sha256("a result");
		const names = ["head", "within", "slow", "words"];
		const [head, within, slow, words] = names.map((name) => large(name));
		const answer = { status: 200, headers: EPOCH, body: actionResult([file("a piece")]) };
		cloud.fail(
			{ path: sha256(head), stall: "head" },
			{ path: sha256(within), within: "stall" },
			{ path: sha256(slow), wait: 6000 },
			{ path: sha256(words), answer: { status: 507, headers: EPOCH, body: "a long text" }, trickle: 4000 },
			{ path: x, answer },
			{ path: sha256("a piece"), answer: { ...answer, body: "a piece" }, stall: "body" },
			{ method: "GET", stall: "head" },
		);
		const lookup = get(`ac/${x}`);
		// It has heard the epoch, so the other lookup asks for itself.
		await until("the piece is asked for", async () => cloud.seen.length === 2, 10);
		const all = Promise.all([
			timed(() => upload(head)),
			timed(() => upload(within)),
			// The bytes may still be on their way.
			timed(() => upload(slow)),
			timed(() => upload(words)),
			timed(() => look()),
			timed(() => dawdle("late", 6000)),
		]);
		await lookup;
		const pieces = async () => (await site.lines()).filter(({ kind }) => kind === "fill");
		expect(await pieces(), "a lookup ends before the next piece is given up").toEqual([]);
		await until("the piece is given up", async () => (await pieces()).length, 5);
		expect((await pieces())[0].error).toMatch(/the bytes broke off: timed out$/);

		const about = (seconds: number) =>
			expect.toSatisfy((took: number) => took >= seconds && took < seconds + 3, `about ${seconds} s`);
		const none = (why: string) => [507, `the cloud gave no usable answer: ${why}`];
		expect(await all).toEqual([
			[none("it did not answer in time"), about(30)],
			[none("it did not answer in time"), about(30)],
			[[200, ""], about(6)],
			[none("its answer 507 broke off: timed out"), about(10)],
			[404, about(5)],
			[200, about(6)],
		]);
	}, 60_000);

	describe("an upload", () => {
		it("gets the cloud's status and words", async () => {
			expect(await upload("a file")).toEqual([200, ""]);
			expect(await said(await send(`cas/${sha256("x")}`, "y"))).toEqual([
				400,
				"the bytes do not have the SHA-256 in the path",
			]);
			const wrong = large("wrong");
			expect((await said(await send(`cas/${sha256("x")}`, wrong)))[0]).toBe(400);
			expect(await said(await store("x", ["never sent"]))).toEqual([
				409,
				"a file this result names is not stored, upload the files first",
			]);
			const many = actionResult(Array.from({ length: 10_001 }, (_, i) => file(`${i}`)));
			expect(await said(await send(`ac/${sha256("many")}`, many))).toEqual([
				413,
				expect.stringMatching(/^a result may name at most 10000 files/),
			]);
			expect([await held("results"), await held("files")]).toEqual([[], [sha256("a file")]]);
			expect(asked()).toHaveLength(5);

			// Its own store has nothing to do with it, so its timer is not woken either.
			await cloud.worker.ask({ sql: ["UPDATE state SET full = 1"] });
			expect(await upload("another")).toEqual([507, expect.stringMatching(/^the cache is full/)]);
		});

		it("is kept here too once the cloud has it, under the cloud's writer", async () => {
			const farm = (member: string) => [{ member, runners: [ON_ANN.runner_id] }];
			await cloud.worker.ask({ projects: { one: { ...there, farm: farm("ann") } } });
			await site.ask({ projects: { one: { ...here, farm: farm("anna") } } });
			const login = await job(ON_ANN);
			const files = ["small", large("large"), "in a tree"];
			const listing = Buffer.from(tree([file(files[2])])).toString("latin1");
			for (const body of [...files, listing]) {
				cloud.fail({ wait: 500 });
				const before = await held("files");
				const sent = upload(body, login);
				await until("it is there", async () => cloud.seen.length, 10);
				expect(await held("files"), "not before the cloud has said so").toEqual(before);
				expect(await sent).toEqual([200, ""]);
				expect(asked()).toHaveLength(1);
			}
			const key = sha256("x");
			const result = actionResult([file(files[0]), file(files[1])], [file(listing)]);
			const sent = send(`ac/${key}`, result, login);
			await until("it is there", async () => cloud.seen.length, 10);
			expect(await held("results"), "not before the cloud has said so").toEqual([]);
			const { status, headers } = await sent;
			expect([status, headers.get("X-Stockhand-Outcome"), headers.get("X-Stockhand-Writer")]).toEqual([
				200,
				"stored",
				"ann",
			]);

			asked();
			const found = await get(`ac/${key}`);
			expect(new Uint8Array(await found.arrayBuffer())).toEqual(result);
			expect(found.headers.get("X-Stockhand-Writer")).toBe("ann");
			for (const body of files) expect(await (await get(`cas/${sha256(body)}`)).text()).toBe(body);
			expect(asked(), "no lookup asks for it").toEqual([]);
			await later(DAY);
			expect((await get(`ac/${key}`)).status).toBe(200);
			expect(asked()).toEqual([`GET ac/${key}`]);
		});

		it("is not kept if the cloud had another result", async () => {
			const first = actionResult([], [], "the first");
			const key = sha256("x");
			const direct = { method: "PUT", body: first, headers: { Authorization: main } };
			expect((await fetch(`${cloud.worker.base()}/one/ac/${key}`, direct)).status).toBe(200);
			const { status, headers } = await store("x");
			expect([status, headers.get("X-Stockhand-Outcome")]).toEqual([200, "known"]);
			expect(await held("results")).toEqual([]);
			expect(new Uint8Array(await (await get(`ac/${key}`)).arrayBuffer())).toEqual(first);
			expect(asked()).toEqual([`PUT ac/${key}`, `GET ac/${key}`]);
		});

		it("is not kept if the cloud does not say what it did", async () => {
			cloud.fail({ answer: { status: 200, headers: EPOCH } });
			expect((await store("x")).headers.get("X-Stockhand-Outcome")).toBe("known");
			expect(await held("results")).toEqual([]);
		});

		it("takes the place of an older result that the cloud has lost", async () => {
			await store("x");
			const key = sha256("x");
			expect((await get(`ac/${key}`)).status).toBe(200);
			await cloud.worker.ask({ sql: ["DELETE FROM results"] });
			const next = actionResult([], [], "the next");
			expect((await send(`ac/${key}`, next)).headers.get("X-Stockhand-Outcome")).toBe("stored");
			asked();
			expect(new Uint8Array(await (await get(`ac/${key}`)).arrayBuffer())).toEqual(next);
			expect(asked()).toEqual([]);
		});

		it("leaves nothing when the cloud refuses it or breaks off", async () => {
			const refusal = { status: 409, headers: EPOCH, body: "no" };
			const faults: [Fault, number][] = [
				[{ answer: refusal }, 409],
				[{ answer: refusal, early: "read" }, 409],
				[{ answer: refusal, early: "close" }, 409],
				[{ within: "close" }, 507],
				[{ close: "head" }, 507],
			];
			for (const [i, [fault, status]] of faults.entries()) {
				for (const body of [`${i}`, large(`${i}`, 5_000_000)]) {
					cloud.fail(fault);
					expect(await upload(body), JSON.stringify(fault)).toEqual([status, expect.any(String)]);
					cloud.fail({ answer: refusal });
					expect((await store(`${i}`)).status).toBe(409);
				}
			}
			expect([await held("results"), await held("files")]).toEqual([[], []]);
			expect((await site.ask({})).objects).toEqual([]);
			expect((await site.lines()).filter(({ kind }) => kind === "fill")).toEqual([]);
		});

		it("is answered when Cloudflare refuses it before it has come", async () => {
			const size = 150_000_000;
			cloud.fail({ answer: { status: 413, body: "<html>" }, early: "close" });
			// Not with fetch: on Linux it finds the answer though the site has closed the connection on it.
			const { hostname, port } = new URL(site.base());
			const client = connect(Number(port), hostname);
			let answer = "";
			client.setEncoding("utf8").on("data", (text) => {
				answer += text;
			});
			const lines = [`PUT /one/cas/${"a".repeat(64)} HTTP/1.1`, "Host: x", `Authorization: ${main}`];
			client.write(`${[...lines, `Content-Length: ${size}`].join("\r\n")}\r\n\r\n`);
			// It fails if the site does not take all of it.
			await new Promise<void>((taken, failed) => {
				client.on("error", failed);
				client.on("close", () => failed(new Error("the site closed the connection")));
				client.write(Buffer.alloc(size), (error) => (error ? failed(error) : taken()));
			});
			await until("the answer has come", async () => answer.includes("the cloud takes no file this large"), 10);
			expect(answer).toMatch(/^HTTP\/1\.1 413 /);
			client.destroy();
		});

		it("is kept whole though the cloud had it already and reads no more", async () => {
			const body = large("known", 5_000_000);
			const headers = { ...EPOCH, "X-Stockhand-Outcome": "known" };
			cloud.fail({ answer: { status: 200, headers }, early: "read" });
			expect(await upload(body)).toEqual([200, ""]);
			expect(await (await get(`cas/${sha256(body)}`)).text()).toBe(body);

			// Whatever the cloud says, wrong bytes are not kept.
			expect((await said(await send(`cas/${sha256("x")}`, body)))[0]).toBe(200);
			expect(await held("files")).toEqual([sha256(body)]);
		});

		it("that its client breaks off says nothing about the cloud", async () => {
			for (let i = 0; i < 4; i++) {
				const body = large(`${i}`, 1_000_000);
				const path = `/one/cas/${sha256(body)}`;
				const headers = { Authorization: main, "Content-Length": body.length };
				const client = request(`${site.base()}${path}`, { method: "PUT", headers }).on("error", () => {});
				client.write(body.slice(0, 500_000));
				const files = () => readdirSync(join(site.state, "one/tmp")).length;
				await until("it is on its way", async () => files(), 10);
				client.destroy();
				await until("nothing is left of it", async () => !files(), 10);
			}
			expect(await upload("a file")).toEqual([200, ""]);
			expect(await held("files")).toEqual([sha256("a file")]);
			expect(await held("files", cloud.worker)).toEqual([sha256("a file")]);
			expect((await site.lines()).filter(({ kind }) => kind === "cloud" || kind === "fill")).toEqual([]);
		});

		it("passes when the site has no room for it or is over its own limits", async () => {
			const one = (more: object) => site.ask({ projects: { one: { ...here, ...more } } });
			const states: [string, () => Promise<unknown>][] = [
				["full", () => site.ask({ sql: ["UPDATE state SET full = 1"] })],
				["max_bytes", () => one({ max_bytes: 1000 })],
				["max_requests", () => one({ max_requests: 0 })],
				["max_rows", () => one({ max_rows: 0 })],
			];
			for (const [name, begin] of states) {
				await begin();
				const body = large(name);
				expect(await upload(body), name).toEqual([200, ""]);
				expect((await store(name, [body])).status, name).toBe(200);
				expect(await held("results", cloud.worker), name).toContain(sha256(name));
				await site.ask({ sql: ["UPDATE state SET full = 0"] });
				await one({});
			}
			expect([await held("results"), await held("files")]).toEqual([[], []]);
		});

		it("passes when the disk takes nothing", async () => {
			await site.ask({
				sql: ["CREATE TRIGGER broken BEFORE INSERT ON files BEGIN SELECT raise(ABORT, 'no disk'); END"],
			});
			try {
				for (const body of ["small", large("large")]) expect(await upload(body)).toEqual([200, ""]);
				expect((await store("x", ["small"])).status).toBe(200);
				const lines = (await site.lines()).filter(({ kind }) => kind === "fill");
				expect(lines).toEqual(Array(2).fill(expect.objectContaining({ error: expect.stringContaining("no disk") })));
			} finally {
				await site.ask({ sql: ["DROP TRIGGER broken"] });
			}
		});

		/** Begins so many uploads, a few at a time: the kernel's queue of new connections may be short. */
		async function many(count: number, begin: (i: number) => Promise<Said>) {
			const all: Promise<Said>[] = [];
			while (all.length < count) {
				all.push(begin(all.length));
				if (all.length % 32) continue;
				await until("they have reached the cloud", async () => (await cloud.connections()) >= all.length, 10);
			}
			return all;
		}

		it("is one of at most 256 at once, and others wait for their place", async () => {
			cloud.fail({ wait: 4000, answer: { status: 200, headers: EPOCH } });
			const all = await many(260, (i) => upload(`file ${i}`));
			await until("the first are there", async () => cloud.seen.length >= 256, 10);
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(cloud.seen).toHaveLength(256);
			expect(await Promise.all(all)).toEqual(Array(260).fill([200, ""]));
		});

		const memory = () => memoryOf(site.pid());

		it("holds little of each in memory, though 256 stand still at once", async () => {
			await upload(large("the first"));
			const [before, body] = [memory(), Buffer.alloc(4_000_000)];
			cloud.fail({ within: "stall" });
			const all = await many(256, async (i) => said(await send(`cas/${sha256(`${i}`)}`, body)));
			const files = () => readdirSync(join(site.state, "one/tmp")).length;
			await until("all are on their way", async () => files() === 256, 20);
			await new Promise((resolve) => setTimeout(resolve, 2000));
			expect(memory() - before).toBeLessThan(256 * 1_000_000);
			cloud.drop();
			await Promise.all(all);
		});

		it("goes at the pace of a slow cloud, and does not wait in memory", async () => {
			await upload(large("the first"));
			const body = Buffer.alloc(40_000_000, "stockhand");
			const path = `cas/${sha256(body)}`;
			cloud.fail({ slow: 5 });
			const before = memory();
			let most = before;
			const timer = setInterval(() => {
				most = Math.max(most, memory());
			}, 50);
			const start = Date.now();
			const sent = await send(path, body);
			clearInterval(timer);
			expect(sent.status).toBe(200);
			expect(Date.now() - start, "long enough to see").toBeGreaterThan(1500);
			expect(most - before).toBeLessThan(15_000_000);
			expect(sha256(new Uint8Array(await (await get(path)).arrayBuffer()))).toBe(sha256(body));
		});
	});
});
