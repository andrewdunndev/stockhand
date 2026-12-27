// The program for one site as it is shipped, for what the suite cannot show: its settings, its start and its end, its
// timer and its metrics. LOCAL is its path. Beside it stands stockhand-test, which with arguments is the same program
// but gets GitLab's keys from KEYS_URL, so that a test can sign what may write, and finds a site's cloud at CLOUD_URL.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startCloud, startImpostor } from "./cloud.ts";
import { freePort, jwk, keySet, launch, MAIN, MIGRATIONS, type Program, sign, temporary, until } from "./server.ts";

const { LOCAL = "" } = process.env;
const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const basic = (password: string) => ({ Authorization: `Basic ${btoa(`login:${password}`)}` });
const PATH = `cas/${"a".repeat(64)}`;
const ONE = {
	readers: [{ name: "ann", sha256: sha256("ann's token") }],
	ci_rules: [{ issuer: "https://gitlab.com", claims: MAIN, access: "write" as const }],
};
const ann = { headers: basic("ann's token") };
const now = () => Math.floor(Date.now() / 1000);
const claims = { aud: "https://cache.example.com/one", job_id: "7", ...MAIN };

let folder: string;
let data: string;
let file: string;
let port: number;
const programs: Program[] = [];
beforeEach(async () => {
	folder = temporary();
	data = join(folder, "data");
	file = join(folder, "config.json");
	port = await freePort();
});
afterEach(async () => {
	// Together, since two that ran one after the other had the same port.
	await Promise.all(programs.splice(0).map((program) => program.stop()));
});

function write(settings: object) {
	const always = { host: "cache.example.com", listen: `127.0.0.1:${port}`, data, projects: { one: ONE } };
	writeFileSync(file, JSON.stringify({ ...always, ...settings }));
}
async function run(settings: object = {}, program = LOCAL, env = {}): Promise<Program> {
	write(settings);
	const started = await launch([program, "serve", file], port, env);
	programs.push(started);
	return started;
}
/** Runs a command to its end: the exit code, and what it wrote. */
function command(...args: string[]) {
	const { status, stdout, stderr } = spawnSync(LOCAL, args, { encoding: "utf8", timeout: 20_000 });
	return { status, text: stdout + stderr };
}
const refused = (reason: string) => ({ status: 2, text: expect.stringContaining(reason) });
/** Makes or changes a project's database while no program has it. */
function database<T>(use: (db: DatabaseSync) => T, project = "one"): T {
	mkdirSync(join(data, project), { recursive: true });
	const db = new DatabaseSync(join(data, project, "db.sqlite"));
	try {
		return use(db);
	} finally {
		db.close();
	}
}
const version = (db: DatabaseSync) => db.prepare("PRAGMA user_version").get()?.user_version;
const runs = ({ lines }: Program) => lines.filter(({ kind }) => kind === "timer");
/** What a path answers in JSON. */
const json = async (url: string, sent?: RequestInit) =>
	(await (await fetch(url, sent)).json()) as Record<string, unknown>;

/** Sends all of a body before it looks for an answer, as a slow client does. An early end of the connection breaks it. */
async function stubborn(path: string, headers: object, body: Uint8Array): Promise<string> {
	const socket = connect(port, "127.0.0.1");
	const head = { Host: "cache", Connection: "close", "Content-Length": body.length, ...headers };
	const lines = Object.entries(head).map(([name, value]) => `${name}: ${value}\r\n`);
	socket.write(`PUT ${path} HTTP/1.1\r\n${lines.join("")}\r\n`);
	await new Promise<void>((resolve, reject) => {
		socket.on("error", reject);
		socket.write(body, () => resolve());
	});
	let answer = "";
	for await (const piece of socket) answer += piece;
	return answer;
}

/** The program with a stand-in for GitLab, and the header of a job that may write. */
async function writable(settings: object = {}, env = {}) {
	const keys = createServer((_request, response) => response.end(keySet(jwk)));
	await new Promise<void>((resolve) => keys.listen(0, "127.0.0.1", resolve));
	keys.unref();
	const KEYS_URL = `http://127.0.0.1:${(keys.address() as AddressInfo).port}/`;
	const program = await run(settings, `${LOCAL}-test`, { KEYS_URL, ...env });
	return { program, headers: basic(await sign(now(), claims)) };
}

describe.skipIf(!LOCAL)("the program for one site", () => {
	describe("start", () => {
		it.each<[string, string, string]>([
			["no JSON", "{", "this is not JSON"],
			["a list", "[]", "the settings must be a JSON object"],
			[
				"an unknown key",
				'{"projets": {}}',
				"only the keys host, listen, metrics, data, upstream, projects, not projets",
			],
			["no project", "{}", "no project is configured, add one to projects"],
			["an empty list of projects", '{"projects": {}}', "no project is configured, add one to projects"],
			["projects in a list", '{"projects": [{}]}', "projects must be a JSON object"],
			["a name with a capital", '{"projects": {"One": {}}}', '"One" cannot be a project'],
			["a name that is a path", '{"projects": {"a/../b": {}}}', '"a/../b" cannot be a project'],
			["a name that begins with a dash", '{"projects": {"-a": {}}}', '"-a" cannot be a project'],
			["a number as host", '{"host": 1, "projects": {"one": {}}}', "host must be a text"],
			["a port alone", '{"listen": "8080", "projects": {"one": {}}}', "listen must be an IP address and a port"],
			["a name to listen on", '{"metrics": "a:1", "projects": {"one": {}}}', "metrics must be an IP address"],
			[
				"a cloud without a name",
				'{"upstream": {}, "projects": {"one": {}}}',
				"upstream needs host, the name of the cloud",
			],
			[
				"a cloud that is a list",
				'{"host": "a", "upstream": [], "projects": {"one": {}}}',
				"upstream must be a JSON object",
			],
			[
				"an address of the cloud",
				'{"host": "a", "upstream": {"url": "b"}, "projects": {"one": {}}}',
				"upstream has only the key door_file, not url",
			],
			[
				"an address as host",
				'{"host": "https://a", "upstream": {}, "projects": {"one": {}}}',
				"host must be the name of the cloud alone",
			],
			[
				"a number as door file",
				'{"host": "a", "upstream": {"door_file": 1}, "projects": {"one": {}}}',
				"door_file must be the path of a file",
			],
			[
				"a door file that is not there",
				'{"host": "a", "upstream": {"door_file": "/dev/null/door"}, "projects": {"one": {}}}',
				"the door value in /dev/null/door cannot be read",
			],
			["data that is no folder", '{"data": "/dev/null/data", "projects": {"one": {}}}', "cannot use /dev/null/data"],
		])("refuses %s", (_what, settings, reason) => {
			writeFileSync(file, settings);
			expect(command("serve", file)).toEqual(refused(reason));
		});

		it("refuses a file that is not there, and a command that it does not know", () => {
			expect(command("serve", file)).toEqual(refused(file));
			expect(command("server", file)).toEqual(refused("use stockhand serve <file>"));
		});

		it("refuses a database that a newer version has changed", () => {
			database((db) => db.exec("PRAGMA user_version = 99"));
			write({});
			expect(command("serve", file)).toEqual(refused("a newer stockhand has changed this database"));
			expect(database(version)).toBe(99);
		});

		it("refuses data that another program uses, and an address", async () => {
			const first = await run();
			expect(command("serve", file)).toEqual(refused(`another stockhand uses ${data}, stop it first`));
			write({ data: join(folder, "other") });
			expect(command("serve", file)).toEqual(refused(`cannot listen on 127.0.0.1:${port}`));
			expect((await fetch(`${first.base}/healthz`)).status).toBe(200);
		});

		it("checks a file without starting, and names every mistake in it", () => {
			write({});
			expect(command("check", file)).toEqual({ status: 0, text: `${file}: no mistakes\n` });
			expect(existsSync(data)).toBe(false);

			const [rule] = ONE.ci_rules;
			const bob = { member: "bob", runners: [1] };
			const door_file = join(folder, "no-door");
			write({
				...{ host: undefined, listen: "8080", metrics: 1, lisen: "", datta: "" },
				upstream: { door_file, url: "" },
				projects: {
					One: ONE,
					two: {
						max_byte: 1,
						max_puts: "1",
						readers: [{ name: "ci" }, { nam: "ann" }],
						farm: [bob, bob],
						removed: [""],
					},
					three: {
						ci_rules: [
							{ ...rule, issuer: "", claims: {}, access: "read" },
							{ ...rule, access: "all" },
						],
					},
					four: { ci_rules: {} },
				},
			});
			const { status, text } = command("check", file);
			expect(status).toBe(2);
			const mistakes = [
				"the settings have only the keys host, listen, metrics, data, upstream, projects, not lisen",
				"the settings have only the keys host, listen, metrics, data, upstream, projects, not datta",
				'projects: "One" cannot be a project',
				"metrics must be a text",
				"listen must be an IP address and a port",
				"upstream has only the key door_file, not url",
				"upstream needs host",
				`the door value in ${door_file} cannot be read`,
				"project One: ci_rules need host",
				"project two: it has only the keys",
				"project two: max_puts must be a whole number",
				"project two: readers: ci is taken",
				"project two: a reader has only the keys name, sha256, max_requests_day, not nam",
				"project two: readers: each needs a name",
				"project two: farm: bob is there twice",
				"project two: farm: runner 1 is there twice",
				'project two: removed: "" cannot be a member',
				"project three: ci_rules: issuer must be https://gitlab.com",
				"project three: ci_rules: a read rule needs the claim project_id",
				"project three: ci_rules: access must be read or write",
				"project three: ci_rules need host",
				"project four: ci_rules must be a list",
				"project four: ci_rules need host",
			];
			for (const mistake of mistakes) expect(text).toContain(`${file}: ${mistake}`);
			expect(text.trimEnd().split("\n")).toHaveLength(mistakes.length);
			expect(existsSync(data)).toBe(false);
		});

		it("logs every mistake in the projects' settings before anybody asks for them", async () => {
			const rule = { ...ONE.ci_rules[0], issuer: "https://gitlab.example.com" };
			const projects = { one: ONE, two: { max_byte: 1 }, three: { ci_rules: {} }, four: { ci_rules: [rule] } };
			const config = ({ lines }: Program) => lines.filter(({ kind }) => kind === "config");
			const mistake = (error: string, project = {}) => ({
				...{ kind: "config", ...project },
				error: expect.stringContaining(error),
			});
			expect(config(await run({ projects }))).toEqual([
				mistake("CI is refused for https://cache.example.com/four: ci_rules: issuer must be"),
				mistake("ci_rules must be a list", { project: "three" }),
				mistake("project two: it has only the keys", { project: "two" }),
			]);
		});

		it("refuses a door value that cannot be one, and does not show it", () => {
			const door_file = join(folder, "door");
			writeFileSync(door_file, "a secret of two words");
			write({ upstream: { door_file } });
			const { status, text } = command("serve", file);
			expect([status, text]).toEqual([2, expect.stringContaining(`the door value in ${door_file} must be`)]);
			expect(text).not.toContain("secret");
		});

		it("says at start that CI needs a host", async () => {
			const { lines } = await run({ host: undefined });
			expect(lines.filter(({ kind }) => kind === "config")).toEqual([
				{ kind: "config", error: "CI is refused for every project: set HOST to the cache's host name" },
			]);
		});

		it("serves the other projects when one has a mistake", async () => {
			const program = await run({ projects: { one: ONE, two: { ...ONE, max_byte: 1 } } });
			expect((await fetch(`${program.base}/one/${PATH}`, ann)).status).toBe(404);
			expect((await fetch(`${program.base}/two/${PATH}`, ann)).status).toBe(503);
			expect((await fetch(`${program.base}/healthz`)).status).toBe(503);
			const { error } = program.lines.find(({ project, kind }) => project === "two" && kind === "cas") ?? {};
			expect(error).toContain("project two: it has only the keys");
			expect(command("health", file)).toEqual({ status: 1, text: expect.stringContaining("the cache failed") });
		});

		it("brings an older database up to date, and keeps its rows", async () => {
			const hash = sha256("kept");
			database((db) => {
				db.exec(`${MIGRATIONS[0]}; PRAGMA user_version = 1`);
				db.prepare("INSERT INTO files (hash, data, size, db, used) VALUES (?, ?, 0, 504, unixepoch() / 86400)").run(
					hash,
					Buffer.from("kept"),
				);
			});
			const program = await run();
			const kept = await fetch(`${program.base}/one/cas/${hash}`, ann);
			expect([kept.status, await kept.text()]).toEqual([200, "kept"]);
			await program.end();
			// And one that only this program has.
			expect(database(version)).toBe(MIGRATIONS.length + 1);
			// Nothing is done twice.
			expect((await fetch(`${(await run()).base}/one/cas/${hash}`, ann)).status).toBe(200);
		});

		it("deletes what was on its way, and names a project that is no longer there", async () => {
			database(() => {}, "gone");
			mkdirSync(join(data, "one/tmp"), { recursive: true });
			writeFileSync(join(data, "one/tmp/half"), "half");
			const { lines } = await run();
			expect(readdirSync(join(data, "one/tmp"))).toEqual([]);
			expect(lines.filter(({ kind }) => kind === "config")).toEqual([
				{ kind: "config", project: "gone", note: expect.stringContaining("can be deleted") },
			]);
			expect(existsSync(join(data, "gone/db.sqlite"))).toBe(true);
		});
	});

	describe("requests", () => {
		it("does not know the path that the tests use, nor tells strangers its metrics", async () => {
			const { base } = await run();
			expect((await fetch(`${base}/test`, { method: "POST", body: "{}" })).status).toBe(404);
			expect((await fetch(`${base}/metrics`)).status).toBe(404);
		});

		it("has no limits by month and day unless the file sets them", async () => {
			const { base } = await run({ projects: { one: ONE, two: { ...ONE, max_requests: 5 } } });
			const month = async (project: string) => (await json(`${base}/${project}/usage`, ann)).month;
			const none = Number.MAX_SAFE_INTEGER;
			expect(await month("one")).toMatchObject({ max_requests: none, max_rows: none, max_puts: none });
			expect(await month("two")).toMatchObject({ max_requests: 5, max_rows: none });
		});

		it("gets GitLab's real keys, and refuses a job that they did not sign", async () => {
			const program = await run();
			const headers = basic(await sign(now(), claims));
			// 503 would mean that it could not get them.
			expect((await fetch(`${program.base}/one/${PATH}`, { headers })).status).toBe(401);
			expect(program.lines.filter(({ kind }) => kind === "keys" || kind === "config")).toEqual([]);
		});
	});

	describe("timer", () => {
		it("makes up for a run that was missed, and does not run before its hour", async () => {
			await (await run()).end();
			const ago = (minutes: number) => database((db) => db.exec(`UPDATE state SET last_run = ${now() - minutes * 60}`));
			ago(240);
			const late = await run();
			await until("the run is logged", async () => runs(late).length, 10);
			expect(runs(late)).toEqual([expect.objectContaining({ project: "one", emptying: 0 })]);
			expect((await json(`${late.base}/healthz`)).seconds_since_last_run).toBeLessThan(30);
			await late.end();
			ago(50);
			const early = await run();
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(runs(early)).toEqual([]);
		});

		it("runs early for want of room, but not again at once, and shows the refusal of a large upload", async () => {
			const { program, headers } = await writable({ projects: { one: { ...ONE, max_bytes: 1_000_000 } } });
			const body = new Uint8Array(5_000_000);
			const send = () => stubborn(`/one/cas/${sha256(body)}`, headers, body);
			expect(await send()).toMatch(/^HTTP\/1.1 507 .*raise it or wait/s);
			await until("the run is logged", async () => runs(program).length, 10);
			expect(await send()).toMatch(/^HTTP\/1.1 507 /);
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(runs(program)).toHaveLength(1);
		});
	});

	describe("end", () => {
		it("finishes an upload when it is told to stop, and has it after the next start", async () => {
			const { program, headers } = await writable();
			const bytes = Buffer.alloc(1_000_000, "stockhand");
			const url = `${program.base}/one/cas/${sha256(bytes)}`;
			const upload = request(url, { method: "PUT", headers: { ...headers, "Content-Length": bytes.length } });
			const answered = new Promise((resolve, reject) => {
				upload.on("response", (response) => resolve(response.resume().statusCode)).on("error", reject);
			});
			upload.write(bytes.subarray(0, 500_000));
			await until("the upload runs", async () => readdirSync(join(data, "one/tmp")).length, 10);
			const ended = program.end();
			await until("nobody else may connect", () =>
				fetch(`${program.base}/healthz`, { headers: { Connection: "close" } }).then(
					() => false,
					() => true,
				),
			);
			upload.end(bytes.subarray(500_000));
			expect(await answered).toBe(200);
			expect(await ended).toBe(0);
			const again = await run();
			const kept = await fetch(`${again.base}/one/cas/${sha256(bytes)}`, ann);
			expect(sha256(new Uint8Array(await kept.arrayBuffer()))).toBe(sha256(bytes));
		});

		it("does not wait for a connection that is only kept", async () => {
			const program = await run();
			await (await fetch(`${program.base}/healthz`)).text();
			const start = Date.now();
			expect(await program.end()).toBe(0);
			expect(Date.now() - start).toBeLessThan(4000);
		});
	});

	describe("in front of a cloud", () => {
		const DOOR = "the-door-value-0123456789";
		const SAYS = "the cloud gave no usable answer: ";
		let settings: { upstream: object; metrics: string };
		beforeEach(async () => {
			const door_file = join(folder, "door");
			writeFileSync(door_file, `${DOOR}\n`);
			settings = { upstream: { door_file }, metrics: `127.0.0.1:${await freePort()}` };
		});
		const put = async (base: string, body: string, headers: Record<string, string>) => {
			const sent = await fetch(`${base}/one/cas/${sha256(body)}`, { method: "PUT", body, headers });
			return [sent.status, (await sent.text()).trimEnd()];
		};

		it("sends uploads there, and says so when it is away", async () => {
			const cloud = await startCloud();
			try {
				await cloud.worker.ask({ host: "cache.example.com", projects: { one: ONE }, sql: MIGRATIONS });
				const { program, headers } = await writable(settings, { CLOUD_URL: cloud.url });
				const metrics = async () => (await (await fetch(`http://${settings.metrics}/metrics`)).text()).split("\n");
				expect(await metrics()).toContain("stockhand_cloud_away 0");

				expect(await put(program.base, "a file", headers)).toEqual([200, ""]);
				expect((await cloud.worker.ask({ sql: ["SELECT hash FROM files"] })).rows).toEqual([
					{ hash: sha256("a file") },
				]);
				expect(cloud.seen.map(({ headers }) => headers["x-door"])).toEqual([DOOR]);
				expect((await fetch(`${program.base}/one/ac/${sha256("x")}`, ann)).status).toBe(404);

				cloud.fail({ answer: { status: 403, body: "blocked" } });
				for (let i = 0; i < 3; i++) {
					const words = `${SAYS}it answered 403, and not as the cache does`;
					expect(await put(program.base, `${i}`, headers)).toEqual([507, words]);
				}
				const health = await fetch(`${program.base}/healthz`);
				expect(health.status, "a site is made for that").toBe(200);
				const lines = await metrics();
				expect(lines).toEqual(
					expect.arrayContaining([
						"# TYPE stockhand_cloud_requests_total counter",
						'stockhand_cloud_requests_total{project="one",kind="ac",method="GET",status="404"} 1',
						'stockhand_cloud_requests_total{project="one",kind="cas",method="PUT",status="200"} 1',
						'stockhand_cloud_requests_total{project="one",kind="cas",method="PUT",status="none"} 3',
						"stockhand_cloud_away 1",
					]),
				);
				expect(program.lines.filter(({ kind }) => kind === "cloud")).toHaveLength(1);
				for (const text of [program.output(), await health.text(), lines.join()]) {
					for (const secret of [DOOR, headers.Authorization.replace("Basic ", "")]) expect(text).not.toContain(secret);
				}
			} finally {
				await cloud.stop();
			}
		});

		it("looks for it at https and its own name, and trusts no certificate that it cannot check", async () => {
			const impostor = await startImpostor();
			try {
				// The program that ships, which has no other place to look.
				const { base, lines, output } = await run({ ...settings, host: impostor.url.replace("https://", "") });
				for (let i = 0; i < 4; i++) {
					expect((await fetch(`${base}/one/ac/${sha256(`${i}`)}`, ann)).status).toBe(404);
				}
				const away = { kind: "cloud", error: expect.stringMatching(/^the cloud is away, .*certificate/i) };
				expect(lines.filter(({ kind }) => kind === "cloud")).toEqual([away]);
				expect(output()).not.toContain(DOOR);
				expect(impostor.seen).toEqual([]);
			} finally {
				impostor.stop();
			}
		});
	});

	describe("watching", () => {
		it("answers for a container's health check", async () => {
			write({});
			expect(command("health", file)).toEqual({ status: 1, text: expect.stringContaining("does not answer") });
			await run();
			expect(command("health", file)).toEqual({ status: 0, text: expect.stringContaining("seconds_since_last_run") });
		});

		it("gives metrics at an address of their own, and no project's name for a stranger's request", async () => {
			const address = `127.0.0.1:${await freePort()}`;
			const { base } = await run({ metrics: address, projects: { one: ONE, two: { ...ONE, max_byte: 1 } } });
			for (let i = 0; i < 2; i++) await fetch(`${base}/one/${PATH}`, ann);
			await fetch(`${base}/one/${PATH}`);
			await fetch(`${base}/secret/${PATH}`, { method: "DELETE" });
			const response = await fetch(`http://${address}/metrics`);
			expect(response.headers.get("Content-Type")).toBe("text/plain; version=0.0.4");
			const lines = (await response.text()).split("\n");
			expect(lines).toEqual(
				expect.arrayContaining([
					"# TYPE stockhand_answers_total counter",
					'stockhand_answers_total{project="one",kind="cas",method="GET",status="404"} 2',
					'stockhand_answers_total{kind="cas",method="GET",status="401"} 1',
					'stockhand_answers_total{kind="cas",method="other",status="405"} 1',
					'stockhand_bytes{project="one",store="blobs"} 0',
					expect.stringMatching(/^stockhand_bytes\{project="one",store="db"\} [1-9]\d+$/),
					'stockhand_max_bytes{project="one"} 30000000000',
					'stockhand_project_failed{project="one"} 0',
					'stockhand_project_failed{project="two"} 1',
				]),
			);
			const last = lines.find((line) => line.startsWith("stockhand_last_run_timestamp_seconds{"));
			expect(Math.abs(Number(last?.split(" ")[1]) - now())).toBeLessThan(30);
			expect(lines.filter((line) => line.includes("cloud"))).toEqual([]);
			expect(lines.filter((line) => line.includes('project="two"'))).toHaveLength(1);
			expect((await fetch(`http://${address}/one/${PATH}`, ann)).status).toBe(404);
		});
	});
});
