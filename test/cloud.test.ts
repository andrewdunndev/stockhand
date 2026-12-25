// A site and its cloud: what the site sends there, and when it sends nothing. Only the Rust program can be a site.
import { get as httpsGet } from "node:https";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EPOCH, type Fault, type Heard, type Question, sha256, startCloud, startImpostor, startSite } from "./cloud.ts";
import { MAIN, MIGRATIONS, sign, until } from "./server.ts";

const DOOR = "the-door-value-0123456789";
const PROJECT = "one";
const HASH = "a".repeat(64);
const basic = (password: string) => `Basic ${btoa(`login:${password}`)}`;
const ANN = basic("ann's token");
const BOB = basic("bob's token");

describe.skipIf(!process.env.TARGET)("a site and its cloud", () => {
	let cloud: Awaited<ReturnType<typeof startCloud>>;
	let site: Awaited<ReturnType<typeof startSite>>;
	let main: string;
	beforeAll(async () => {
		cloud = await startCloud();
		site = await startSite(cloud.url, `${DOOR}\n`);
		const host = "cache.test";
		const readers = ["ann", "bob"].map((name) => ({ name, sha256: sha256(`${name}'s token`) }));
		const rule = { issuer: "https://gitlab.com", claims: MAIN, access: "write" } as const;
		await cloud.worker.ask({ host, projects: { one: { readers, ci_rules: [rule] } }, sql: MIGRATIONS });
		main = basic(await sign(Date.now() / 1000, { aud: `https://${host}/${PROJECT}`, job_id: "7", ...MAIN }));
	});
	afterAll(async () => {
		await Promise.all([site?.stop(), cloud?.stop()]);
	});
	beforeEach(async () => {
		cloud.fail({});
		await cloud.worker.ask({ sql: ["DELETE FROM results", "DELETE FROM files", "UPDATE state SET requests = 0"] });
		// It forgets what it knew of the cloud.
		await site.restart(0);
		cloud.seen.length = 0;
	});
	afterEach(() => {
		const output = site.output();
		for (const secret of [DOOR, ANN, BOB, main]) expect(output).not.toContain(secret.replace("Basic ", ""));
	});

	const look = (more: Partial<Question> = {}) => site.pass({ kind: "ac", hash: HASH, who: "ann", login: ANN, ...more });
	const upload = (body: string, more: Partial<Question> = {}) =>
		look({ kind: "cas", hash: sha256(body), who: "ci", login: main, body, ...more });
	const said = async (heard: Promise<Heard>) => (await heard).said;
	/** The site's clock goes on. */
	const later = (seconds: number) => site.ask({ ahead: (site.plan().ahead ?? 0) + seconds });

	it("makes its tables by itself, and D1 has none of them", async () => {
		const columns = `SELECT name FROM pragma_table_info('results') WHERE name IN ('asked', 'epoch')`;
		expect((await site.ask({ sql: [columns] })).rows).toHaveLength(2);
		expect((await site.ask({ sql: ["SELECT * FROM cloud"] })).rows).toEqual([{ epoch: "", changes: 0 }]);
		expect((await cloud.worker.ask({ sql: [columns] })).rows).toEqual([]);
	});

	it("sends an upload with login and door, and a lookup without a length", async () => {
		expect(await upload("a file")).toMatchObject({ said: "Good", outcome: "stored" });
		expect(await look({ kind: "cas", hash: sha256("a file") })).toMatchObject({ said: "Good", body: "a file" });
		expect(await said(look())).toBe("Missing");
		const headers = {
			"user-agent": expect.stringMatching(/^stockhand\/\d+\.\d+\.\d+$/),
			"x-door": DOOR,
			host: new URL(cloud.url).host,
		};
		const file = `/one/cas/${sha256("a file")}`;
		expect(cloud.seen).toEqual([
			{ method: "PUT", path: file, bytes: 6, headers: { ...headers, authorization: main, "content-length": "6" } },
			{ method: "GET", path: file, bytes: 0, headers: { ...headers, authorization: ANN } },
			{ method: "GET", path: `/one/ac/${HASH}`, bytes: 0, headers: { ...headers, authorization: ANN } },
		]);
	});

	it("sends nothing to a server whose certificate it cannot check", async () => {
		const impostor = await startImpostor();
		const other = await startSite(impostor.url);
		try {
			const question: Question = { kind: "ac", hash: HASH, who: "ann", login: ANN };
			const heard = await other.pass(question);
			expect(heard).toEqual({ said: "bad", words: expect.stringMatching(/certificate/i) });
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

	it("takes no answer that is not the Worker's, and follows no redirect", async () => {
		const location = { Location: `${cloud.url}/elsewhere` };
		const faults: Fault[] = [
			{ answer: { status: 200, body: "a portal" } },
			{ answer: { status: 404 } },
			{ answer: { status: 302, headers: location } },
			{ answer: { status: 503, headers: EPOCH } },
			{ close: "head" },
		];
		for (const [i, fault] of faults.entries()) {
			cloud.fail(fault);
			expect(await said(look()), JSON.stringify(fault)).toBe("bad");
			expect(cloud.seen).toHaveLength(2 * i + 1);
			cloud.fail({ answer: { status: 404, headers: EPOCH } });
			expect(await said(look()), "one bad answer changes nothing").toBe("Missing");
		}
		cloud.fail({ answer: { status: 413, body: "<html>" } });
		for (let i = 0; i < 4; i++) {
			expect(await upload("large")).toMatchObject({ said: "TooLarge", words: "the cloud takes no file this large" });
		}
	});

	it("asks once a minute while away, and only one asks", async () => {
		cloud.fail({ answer: { status: 503 } });
		for (let i = 0; i < 3; i++) expect(await said(look())).toBe("bad");
		expect([await said(look()), await said(upload("a file"))]).toEqual(["away", "away"]);
		await later(59);
		expect(await said(look())).toBe("away");
		expect(cloud.seen).toHaveLength(3);

		const all = () => Promise.all(Array.from({ length: 10 }, () => said(look())));
		await later(1);
		expect((await all()).sort()).toEqual([...Array(9).fill("away"), "bad"]);
		expect(cloud.seen).toHaveLength(4);

		cloud.fail({});
		await later(59);
		expect(await said(look())).toBe("away");
		await later(1);
		expect(await said(look())).toBe("Missing");
		expect(await all()).toEqual(Array(10).fill("Missing"));
	});

	it("a 507 stops one kind for one name", async () => {
		await cloud.worker.ask({ sql: ["UPDATE state SET requests = 3000000"] });
		const words = expect.stringMatching(/^the project's requests for this month are used up/);
		expect(await look()).toMatchObject({ said: "Spent", status: 507, words });
		await cloud.worker.ask({ sql: ["UPDATE state SET requests = 0"] });
		cloud.seen.length = 0;

		expect(await look()).toEqual({ said: "paused", status: 507, words });
		expect(await look({ kind: "cas" }), "a file is looked up too").toMatchObject({ said: "paused" });
		expect(await look({ login: main }), "the same name with another login").toMatchObject({ said: "paused" });
		expect(cloud.seen).toEqual([]);
		expect(await said(look({ who: "bob", login: BOB }))).toBe("Missing");
		expect(await said(upload("a file", { who: "ann" }))).toBe("Good");
		await later(60);
		expect(await said(look())).toBe("Missing");
		expect(await said(look())).toBe("Missing");
	});

	it("tries a refusal again once a minute", async () => {
		cloud.fail({ answer: { status: 507, headers: EPOCH, body: "full\n" } });
		expect(await said(upload("a file"))).toBe("Spent");
		await later(60);
		const all = await Promise.all(Array.from({ length: 10 }, () => said(upload("a file"))));
		expect(all.sort()).toEqual(["Spent", ...Array(9).fill("paused")]);
		expect(cloud.seen).toHaveLength(2);
	});

	it("a 401 stops both kinds for one login, and a 403 its uploads", async () => {
		const stranger = basic("a token that only the site takes");
		expect(await look({ login: stranger })).toMatchObject({ said: "Stranger", status: 401 });
		const words = "no valid token for this project, check the netrc entry for this host";
		expect(await look({ login: stranger })).toEqual({ said: "paused", status: 401, words });
		expect(await said(upload("a file", { login: stranger }))).toBe("paused");
		expect(await said(look()), "the same name with another login").toBe("Missing");

		expect(await upload("a file", { login: ANN })).toMatchObject({ said: "ReadOnly", status: 403 });
		const refused = { said: "paused", status: 403, words: "this token may only read" };
		expect(await upload("a file", { login: ANN })).toEqual(refused);
		expect(await said(look())).toBe("Missing");
		expect(await said(upload("a file"))).toBe("Good");
	});

	it("waits 5 s for a head and 10 s for the next piece, and hands on what came", async () => {
		const file = "0123456789";
		await upload(file);
		const ask = () => look({ kind: "cas", hash: sha256(file) });
		/** Begins one with this fault. Returns what was heard, once it is, and after how many seconds. */
		const timed = async (fault: Fault, heard = ask) => {
			cloud.fail(fault);
			const [start, count] = [Date.now(), cloud.seen.length];
			const ended = heard().then(({ said, words, body }) => [said, words || body, (Date.now() - start) / 1000]);
			// Or it would meet the next one's fault.
			await until("it has arrived", async () => cloud.seen.length > count, 10);
			return { ended };
		};
		const head = await timed({ stall: "head" });
		const piece = await timed({ stall: "body" });
		const words = { status: 507, headers: EPOCH, body: "a long text" };
		const refusal = await timed({ answer: words, trickle: 4000 });
		// The bytes of an upload may still be on their way.
		const slow = await timed({ wait: 6000 }, () => upload("slow"));
		const about = (seconds: number) =>
			expect.toSatisfy((took: number) => took >= seconds && took < seconds + 3, `about ${seconds} s`);
		expect(await head.ended).toEqual(["bad", "it did not answer in time", about(5)]);
		expect(await slow.ended).toEqual(["Good", "", about(6)]);
		expect(await piece.ended).toEqual(["Good", "broken: timed out", about(10)]);
		expect(await refusal.ended).toEqual(["bad", "its answer 507 broke off: timed out", about(10)]);

		const now = async (fault: Fault) => (await (await timed(fault)).ended)[1];
		expect(await now({ close: "body" })).toMatch(/^broken: /);
		expect(await now({ trickle: 5 })).toBe(file);
		expect(await now({ change: (body) => body.subarray(1) })).toBe(file.slice(1));
	});
});
