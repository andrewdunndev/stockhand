// Runs real Bazel against the Worker under `wrangler dev`: node test/bazel/run.ts <bazel>...
// Every row first proves that what it is about really happened.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import {
	chmodSync,
	chownSync,
	cpSync,
	existsSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { Agent, createServer, request } from "node:http";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { join } from "node:path";
import { SignJWT } from "jose";
import { actionResult } from "../messages.ts";
import type { Ask, Told } from "./worker.ts";

const ROOT = join(import.meta.dirname, "../..");
const HOST = "127.0.0.1";
const LIMIT = 3_000_000;
// Root may read any file, so in a container Bazel runs as the image's own user.
const UID = process.getuid?.() === 0 ? 1000 : undefined;
const as = UID === undefined ? {} : { uid: UID, gid: UID };

const tmp = mkdtempSync("/tmp/real-bazel-");
const give = (path: string) => UID !== undefined && chownSync(path, UID, UID);
give(tmp);
/** For the commands that are not Bazel; Bazel's own limit is in run(). */
const limited = { timeout: 60_000, killSignal: "SIGKILL" } as const;
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function want(held: unknown, what: string): asserts held {
	if (!held) throw new Error(`not so: ${what}`);
}

async function until<T>(what: string, look: () => Promise<T | undefined | false>, seconds = 60): Promise<T> {
	for (const end = Date.now() + seconds * 1000; Date.now() < end; ) {
		const found = await look();
		if (found) return found;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error(`waited ${seconds} s in vain: ${what}`);
}

// --- GitLab's stand-in: a key made here, and the key set.

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
let keysAsked = 0;
let keysReady = async () => {};
const keys = createServer(async (_request, response) => {
	keysAsked++;
	await keysReady();
	response.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "job", alg: "RS256" }] }));
});
await new Promise<void>((resolve) => keys.listen(0, HOST, resolve));

const MAIN = {
	project_id: "1",
	ref_path: "refs/heads/main",
	ref_type: "branch",
	ref_protected: "true",
	pipeline_source: "push",
};
const BRANCH = { ...MAIN, ref_path: "refs/heads/topic", ref_protected: "false" };
const now = () => Math.floor(Date.now() / 1000);
const idToken = (claims: Record<string, string>, expires = now() + 3600) =>
	new SignJWT({ ...claims, job_id: "7" })
		.setProtectedHeader({ alg: "RS256", kid: "job" })
		.setIssuer("https://gitlab.com")
		.setAudience(`https://${HOST}/demo`)
		.setExpirationTime(expires)
		.sign(privateKey);

function netrc(token: string): string {
	const path = join(tmp, `netrc-${randomBytes(4).toString("hex")}`);
	writeFileSync(path, `machine ${HOST} login someone password ${token}\n`, { mode: 0o600 });
	give(path);
	return path;
}
const annsToken = randomBytes(32).toString("hex");
const ann = netrc(annsToken);
const main = netrc(await idToken(MAIN));

// --- The Worker.

const port = await new Promise<number>((resolve) => {
	const probe = createTcpServer().listen(0, HOST, () => {
		const { port } = probe.address() as AddressInfo;
		probe.close(() => resolve(port));
	});
});
const base = `http://${HOST}:${port}`;
const config = join(tmp, "wrangler.json");
const shipped = JSON.parse(readFileSync(join(ROOT, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
writeFileSync(
	config,
	JSON.stringify({
		...shipped,
		$schema: undefined,
		main: join(import.meta.dirname, "worker.ts"),
		d1_databases: [
			{ binding: "DB_DEMO", database_name: "demo", database_id: "demo", migrations_dir: join(ROOT, "migrations") },
		],
		r2_buckets: [{ binding: "BUCKET_DEMO", bucket_name: "demo" }],
		vars: {
			HOST,
			KEYS_URL: `http://${HOST}:${(keys.address() as AddressInfo).port}/`,
			PROJECT_DEMO: {
				max_requests: LIMIT,
				readers: [{ name: "ann", sha256: sha256(annsToken) }],
				ci_rules: [
					{ issuer: "https://gitlab.com", access: "read", claims: { project_id: "1" } },
					{ issuer: "https://gitlab.com", access: "write", claims: MAIN },
				],
			},
		},
	}),
);
const wrangler = join(ROOT, "node_modules/.bin/wrangler");
const local = ["--config", config, "--persist-to", join(tmp, "state")];
const quiet = { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false", CLOUDFLARE_CF_FETCH_ENABLED: "false" };
const log = join(tmp, "wrangler.log");
let server: ChildProcess | undefined;
const alive = () => server?.exitCode === null && server.signalCode === null;

async function start() {
	const out = openSync(log, "a");
	server = spawn(wrangler, ["dev", "--local", "--ip", HOST, "--port", `${port}`, ...local], {
		cwd: tmp,
		detached: true, // its own process group, so that stop() also ends workerd
		env: quiet,
		stdio: ["ignore", out, out],
	});
	await until("the Worker answers", async () => {
		want(alive(), `wrangler dev runs:\n${readFileSync(log, "utf8").slice(-3000)}`);
		return ask({}).catch(() => undefined);
	});
}

async function stop() {
	process.kill(-(server?.pid as number), "SIGKILL");
	await until("the Worker is gone", () =>
		fetch(base).then(
			() => false,
			() => true,
		),
	);
}

async function ask(question: Ask): Promise<Told> {
	const response = await fetch(`${base}/test`, {
		method: "POST",
		body: JSON.stringify(question),
		signal: AbortSignal.timeout(30_000),
	});
	want(response.ok, `/test answers 200, not ${response.status}`);
	return (await response.json()) as Told;
}

async function stored() {
	const sql = "SELECT (SELECT count(*) FROM results) AS results, (SELECT count(*) FROM files) AS files";
	const { rows, objects } = await ask({ sql });
	return { ...(rows[0] as { results: number; files: number }), objects: objects.length };
}

async function empty() {
	await ask({ sql: "DELETE FROM results" });
	const { objects } = await ask({ sql: "DELETE FROM files" });
	await ask({ objects: Object.fromEntries(objects.map((key) => [key, null])) });
	const left = await stored();
	want(left.results + left.files + left.objects === 0, "the cache is empty");
}

// --- Bazel, with the very lines the README tells people to use.

const workspace = join(tmp, "workspace");
const bazelrc = join(tmp, "bazelrc");
const lines = /```\n(build --remote_cache=.*?)```/s.exec(readFileSync(join(ROOT, "README.md"), "utf8"))?.[1];
want(lines, "the README has the .bazelrc lines");
const BREAKER = /.*--experimental_circuit_breaker_strategy=failure\n/;
want(BREAKER.test(lines), "they have the circuit breaker");
const flags = lines.replace("https://cache.example.com/my-app", `${base}/demo`);
writeFileSync(bazelrc, flags);
// The flag has no value for "off".
writeFileSync(`${bazelrc}-no-breaker`, flags.replace(BREAKER, ""));
// Bazel's own words once the breaker has cut the cache off.
const CUT_OFF = "WARNING: Remote Cache: Call not executed due to a high failure rate.";

interface Spawn {
	targetLabel: string;
	mnemonic: string;
	runner: string;
	remoteCacheable: boolean;
	actualOutputs?: { path: string; digest?: { hash: string } }[];
}
interface Build {
	code: number | null;
	output: string;
	/** With the server's text, and without the one about http, which only a test uses. */
	warnings: string[];
	/** The actions that a cache may serve. */
	spawns: Spawn[];
	hits: number;
	seen: Told["seen"];
	seconds: number;
}

let bazel = "";
let outputBase = "";
/** Bazel 8 has the breaker too, but does not count refusals as failures. */
let nine = true;

/** Ends when Bazel does. Kills it when `abandon` says so, or after 5 minutes. */
function run(
	login: string,
	args: string[],
	rc = bazelrc,
	abandon?: AbortSignal,
): Promise<{ code: number | null; output: string }> {
	const child = spawn(
		bazel,
		[`--output_base=${outputBase}`, "--nohome_rc", "--nosystem_rc", `--bazelrc=${rc}`, ...args],
		{
			...as,
			cwd: workspace,
			env: { HOME: tmp, USER: "someone", PATH: "/usr/local/bin:/usr/bin:/bin", NETRC: login },
		},
	);
	let output = "";
	child.stdout.on("data", (data) => (output += data));
	child.stderr.on("data", (data) => (output += data));
	const kill = () => {
		child.kill("SIGKILL");
		// The actions belong to Bazel's server, which outlives the command.
		const pid = join(outputBase, "server/server.pid.txt");
		if (existsSync(pid)) spawnSync("kill", ["-KILL", readFileSync(pid, "utf8").trim()], limited);
	};
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			kill();
			reject(new Error(`bazel ${args[0]} took over 5 minutes:\n${output.slice(-3000)}`));
		}, 300_000);
		abandon?.addEventListener("abort", kill);
		child.on("error", reject).on("close", (code) => {
			clearTimeout(timer);
			resolve({ code, output });
		});
	});
}

const COMMON = ["--color=no", "--curses=no", "--lockfile_mode=off", `--repository_cache=${join(tmp, "repos")}`];

/** Builds and tests everything. `clean` forgets every output first, `plan` is what the Worker is told. */
async function build(
	login: string,
	args: string[] = [],
	plan: Ask & { breaker?: false } = {},
	during = async () => {},
): Promise<Build> {
	const cleaned = await run(login, ["clean"]);
	want(cleaned.code === 0, `bazel clean works:\n${cleaned.output}`);
	await ask({ ...plan, forget: true });
	const spawnLog = join(tmp, "spawns.json");
	rmSync(spawnLog, { force: true });
	const began = Date.now();
	const rc = plan.breaker === false ? `${bazelrc}-no-breaker` : bazelrc;
	const abandon = new AbortController();
	const command = ["test", "//...", ...COMMON, `--execution_log_json_file=${spawnLog}`, ...args];
	const both = [run(login, command, rc, abandon.signal), during()] as const;
	const [{ code, output }] = await Promise.all(both).catch(async (error) => {
		abandon.abort();
		await Promise.allSettled(both); // or it would go on into the next row
		throw error;
	});
	const seconds = Math.round((Date.now() - began) / 100) / 10;
	want(existsSync(spawnLog), `Bazel ran actions:\n${output.slice(-6000)}`);
	const spawns = (JSON.parse(`[${readFileSync(spawnLog, "utf8").replace(/^\}\s*\{/gm, "},{")}]`) as Spawn[]).filter(
		(one) => one.remoteCacheable,
	);
	const hits = spawns.filter((one) => one.runner === "remote cache hit").length;
	const warnings = [...output.matchAll(/^WARNING: .*(?:\n+[a-z].*)*/gm)]
		.map(([text]) => text.replace(/:?\n+/g, ": "))
		.filter((text) => !text.includes("transmitted in plaintext"));
	const seen = alive() ? (await ask({})).seen : [];
	const statuses = Object.entries(
		Object.groupBy(seen, (one) => `${one.method} ${one.path.split("/")[2]} ${one.status}`),
	);
	console.log(
		`  ${seconds} s, exit ${code}, ${hits} of ${spawns.length} hits, ${seen.length} requests:`,
		statuses.map(([kind, all]) => `${all?.length} ${kind}`).join(", "),
	);
	for (const line of new Set(warnings)) console.log(`  | ${line.slice(0, 700)}`);
	if (code !== 0) console.log(output.slice(-4000).replace(/^/gm, "  | "));
	return { code, output, warnings, spawns, hits, seen, seconds };
}

const green = (one: Build) => want(one.code === 0, `the build is green, not ${one.code}`);
const with_ = (one: Build, method: string, kind: string, status?: number) =>
	one.seen.filter(
		(ask) => ask.method === method && ask.path.includes(`/${kind}/`) && (status === undefined || ask.status === status),
	);

/** The Rust library's file: it lies in R2, and every Rust program needs it. */
let library: { actions: number; hash: string; key: string } | undefined;

/** Main's job puts back whatever a row took away. */
async function fill() {
	if (library && (await stored()).results >= library.actions && (await ask({})).objects.includes(library.key)) {
		return library;
	}
	const one = await build(main, ["--config=main"]);
	green(one);
	want((await stored()).results >= one.spawns.length, "every result is stored");
	const outputs = one.spawns.flatMap((spawn) => spawn.actualOutputs ?? []);
	const hash = outputs.find(({ path }) => /libwords-?\w*\.rlib$/.test(path))?.digest?.hash;
	const key = (await ask({})).objects.find((key) => key.startsWith(`${hash}/`));
	want(hash && key, "the library's object is in R2");
	library = { actions: one.spawns.length, hash, key };
	return library;
}

/** Bazel's warnings without those it adds by itself: that the breaker is open, and in 8.x lists of failed transfers. */
const reasons = (one: Build) =>
	one.warnings.filter((text) => text !== CUT_OFF && !(!nine && /: \d+ errors during bulk transfer:/.test(text)));

const NO_TOKEN = "401 Unauthorized: no valid token for this project, check the netrc entry for this host";
const READ_ONLY = "403 Forbidden: this token may only read";
const SPENT =
	"the project's requests for this month are used up, builds go on without the cache until next month or a higher max_requests";

/**
 * Bazel gave the server's `reason` once, and beside `more` it warned of nothing else. Failed transfers may
 * also come as lists, which must name that reason only. `listed`: there it is in such lists and nowhere else.
 */
function says(one: Build, reason: string, { more = [] as string[], listed = false } = {}) {
	const isList = (text: string) => /^WARNING: Remote Cache: (\d+|Multiple) errors during bulk transfer:/.test(text);
	const lists = one.warnings.filter(isList);
	for (const list of lists) {
		want(list.includes(reason), `the list gives the reason: ${list}`);
		const rest = [
			reason,
			CUT_OFF.slice("WARNING: Remote Cache: ".length),
			/com\.google\.[\w.]+Exception/g,
		].reduce<string>((text, part) => text.replaceAll(part, ""), list.slice(list.indexOf("transfer:") + 9));
		want(/^[: ]*$/.test(rest), `the list gives no other reason: ${list}`);
	}
	if (listed) want(lists.length > 0, "there is a list of failed transfers");
	const expected = [...more, ...(listed ? [] : [`WARNING: Remote Cache: ${reason}`])].sort().join("\n");
	const others = one.warnings.filter((text) => !isList(text));
	want(others.sort().join("\n") === expected, `Bazel warns:\n${expected}\nand not:\n${others.join("\n")}`);
}

// --- The rows. Each returns its numbers.

const SAME_ON_8 = "the breaker changes nothing in Bazel 8, so this is the row with it again";

const rows: [name: string, run: () => Promise<string>, only9?: string][] = [
	[
		"1 a second machine gets every action from the cache",
		async () => {
			await empty();
			const first = await build(main, ["--config=main"]);
			green(first);
			want(first.hits === 0 && first.spawns.length > 100, "the first build ran over 100 actions itself");
			want(with_(first, "PUT", "ac", 200).length === first.spawns.length, "it stored a result for each");
			want((await stored()).objects > 0, "some files went to R2");
			await run(main, ["clean", "--expunge"]);
			rmSync(outputBase, { recursive: true, force: true });
			const second = await build(ann);
			green(second);
			want(second.spawns.length === first.spawns.length, "the second build has the same actions");
			const missed = second.spawns.filter((one) => one.runner !== "remote cache hit");
			want(!missed.length, `all are hits, but not ${missed.map((one) => `${one.mnemonic} ${one.targetLabel}`)}`);
			want(!second.warnings.length, "no warning");
			return `${second.hits} of ${first.spawns.length} hits, ${first.seconds} s then ${second.seconds} s`;
		},
	],
	[
		"9 every request has the login and the header of --remote_header, from the first on",
		async () => {
			const door = randomBytes(16).toString("hex");
			// Main's job on an empty cache sends the most, a reader on a full one fetches files.
			await empty();
			const flag = `--remote_header=x-door=${door}`;
			const builds = [await build(main, ["--config=main", flag]), await build(ann, [flag])];
			for (const one of builds) {
				green(one);
				const [first] = one.seen;
				want(first?.login && first.door === door, "the first request has both");
				const bare = one.seen.filter((ask) => !ask.login || ask.door !== door);
				want(!bare.length, `every request has both, but not ${bare.map(({ method, path }) => `${method} ${path}`)}`);
			}
			const kinds = [with_(builds[0], "GET", "ac"), with_(builds[0], "PUT", "cas"), with_(builds[0], "PUT", "ac")];
			want(
				kinds.every(({ length }) => length > 0),
				"main looked results up and sent files and results",
			);
			want(with_(builds[1], "GET", "cas", 200).length > 0, "the reader got files");
			// Bazel 8 does not send a header given with --remote_cache_header, so the docs must not name that flag.
			const other = await build(ann, [`--remote_cache_header=x-door=${door}`]);
			const sent = other.seen.filter((ask) => ask.door === door).length;
			want(other.seen.length > 0, "Bazel asked");
			want(sent === (nine ? other.seen.length : 0), `--remote_cache_header reached ${sent} of ${other.seen.length}`);
			return `${builds.map(({ seen }) => seen.length).join(" and ")} requests, all with both`;
		},
	],
	[
		"3 the server stops in the middle of a build",
		async () => {
			await fill();
			const one = await build(ann, [], { hold: 60 }, async () => {
				await until("a request is held", async () => (await ask({})).seen.length > 60);
				await stop();
			});
			await start();
			green(one);
			want(one.hits > 0 && one.hits < one.spawns.length, "some actions were hits and some ran here");
			return `${one.hits} hits, ${one.spawns.length - one.hits} ran here, ${one.warnings.length} warnings`;
		},
	],
	[
		"4 a file is gone after its result was stored",
		async () => {
			const { hash, key } = await fill();
			await ask({ objects: { [key]: null } });
			const one = await build(ann);
			want(
				with_(one, "GET", "cas", 404).some(({ path }) => path.endsWith(hash)),
				"Bazel asked for the file: 404",
			);
			green(one);
			want(one.hits < one.spawns.length, "the library was built here");
			const sql = `SELECT hash FROM files WHERE hash = '${hash}'
				UNION ALL SELECT results.hash FROM results, json_each(files) WHERE value = '${hash}'`;
			want((await ask({ sql })).rows.length === 0, "the file's row and every result that names it are gone");
			await fill();
			want(
				(await ask({})).objects.some((key) => key.startsWith(hash)),
				"main's next build stored the file again",
			);
			return `${one.spawns.length - one.hits} ran here, ${one.warnings.length} warnings`;
		},
	],
	[
		"4b the same with Bazel's default download mode (bazelbuild/bazel#33831, never red for the build)",
		async () => {
			const { hash, key } = await fill();
			await ask({ objects: { [key]: null } });
			// The programs must run here, or nothing asks for the library.
			const say = join(workspace, "say.rs");
			const source = readFileSync(say, "utf8");
			writeFileSync(say, `// changed\n${source}`);
			const one = await build(ann, ["--remote_download_outputs=toplevel"]);
			writeFileSync(say, source);
			want(
				with_(one, "GET", "cas", 404).some(({ path }) => path.endsWith(hash)),
				"Bazel asked for the file: 404",
			);
			return `the build ended with ${one.code}, ${one.warnings.length} warnings`;
		},
	],
	[
		"5 tampered bytes",
		async () => {
			const headers = { Authorization: `Basic ${btoa(`ci:${await idToken(MAIN)}`)}` };
			for (const size of [100, 100_000]) {
				const good = randomBytes(size);
				const bad = Buffer.from(good);
				bad[size - 1] ^= 1;
				const url = `${base}/demo/cas/${sha256(good)}`;
				const put = async (body: Buffer) =>
					(await fetch(url, { method: "PUT", headers, body: new Uint8Array(body) })).status;
				const get = () => fetch(url, { headers });
				want((await put(bad)) === 400, `${size} tampered bytes are refused`);
				want((await get()).status === 404, "nothing was stored");
				want((await put(good)) === 200, "the right bytes are taken");
				await put(bad);
				want(sha256(Buffer.from(await (await get()).arrayBuffer())) === sha256(good), "and they stay");
			}
			const { hash, key } = await fill();
			await ask({ objects: { [key]: "tampered" } });
			const one = await build(ann);
			want(
				with_(one, "GET", "cas", 200).some(({ path }) => path.endsWith(hash)),
				"Bazel was given the tampered file",
			);
			green(one);
			want(one.hits < one.spawns.length, "Bazel refused it and built the library here");
			await ask({ objects: { [key]: null } });
			return `400 for small and large; Bazel refuses bytes tampered in R2, ${one.warnings.length} warnings`;
		},
	],
	["6 max_requests in the middle of a build, with the circuit breaker", () => spent("middle", true)],
	["6 max_requests in the middle of a build, without it", () => spent("middle", false), SAME_ON_8],
	["6 max_requests before a build, with the circuit breaker", () => spent("before", true)],
	["6 max_requests before a build, without it", () => spent("before", false), SAME_ON_8],
	[
		"8 an unreadable .netrc",
		async () => {
			const locked = netrc(annsToken);
			chmodSync(locked, 0);
			want(spawnSync("cat", [locked], { ...as, ...limited }).status !== 0, "the file cannot be read");
			const one = await build(locked);
			green(one);
			want(one.hits === 0 && one.seen.length > 0, "Bazel asked and got nothing");
			want(
				one.seen.every(({ status }) => status === 401),
				"every answer was 401",
			);
			const unreadable = `Failed to parse ${locked}: ${locked} (Permission denied)`;
			const more = [`WARNING: ${unreadable}`, `WARNING: Error parsing the .netrc file: ${unreadable}.`];
			says(one, NO_TOKEN, { more: nine ? [...more, CUT_OFF] : more });
			return `${one.seen.length} requests, ${one.warnings.length} warnings`;
		},
	],
	[
		"8 a token expires in the middle of a build",
		async () => {
			await fill();
			const expires = now() + 1800;
			const one = await build(netrc(await idToken(BRANCH, expires)), [], { hold: 60 }, async () => {
				await until("a request is held", async () => (await ask({})).seen.length > 60);
				want((await ask({})).now < expires, "the token was still good then");
				want((await ask({ ahead: 1801 })).now > expires, "the token has expired");
				await ask({ hold: 1e9 });
			});
			green(one);
			want(
				one.seen.slice(0, 60).every(({ status }) => status === 200),
				"the first 60 requests were served",
			);
			want(
				one.seen.slice(60).every(({ status }) => status === 401),
				"every later one got 401",
			);
			want(one.hits > 0 && one.hits < one.spawns.length, "some actions were hits and some ran here");
			says(one, NO_TOKEN, { more: nine ? [CUT_OFF] : [] });
			return `${one.hits} hits, ${one.seen.length - 60} requests after it, ${one.warnings.length} warnings`;
		},
	],
	[
		"7 100 connections at once on a fresh Worker",
		async () => {
			await stop();
			await start();
			await ask({ forget: true });
			const before = keysAsked;
			let together = 0;
			// The keys come only when all 100 wait for them.
			keysReady = async () => {
				await until("100 requests wait", async () => {
					const { seen } = await ask({});
					together = Math.max(together, seen.filter(({ status }) => status === 0).length);
					return seen.length >= 100;
				});
			};
			const headers = { Authorization: `Basic ${btoa(`ci:${await idToken(MAIN)}`)}` };
			const agent = new Agent({ maxSockets: 100 });
			const get = () =>
				new Promise<number>((resolve, reject) => {
					const path = `/demo/ac/${randomBytes(32).toString("hex")}`;
					request({ agent, host: HOST, port, path, headers }, (response) => {
						response.resume().on("end", () => resolve(response.statusCode ?? 0));
					})
						.on("error", reject)
						.end();
				});
			const statuses = await Promise.all(Array.from({ length: 100 }, get));
			keysReady = async () => {};
			want(together === 100, `100 requests waited at the same time, not ${together}`);
			want(keysAsked > before, "the Worker had no keys before");
			const others = statuses.filter((status) => status !== 404);
			want(!others.length, `all get 404, "not stored", but ${others.length} got ${[...new Set(others)]}`);
			return `100 at once, 100 times 404, ${keysAsked - before} fetches of the keys`;
		},
	],
	[
		// The breaker would end the uploads after a dozen, and here each one must be refused.
		"2 a reader uploads, without the circuit breaker",
		async () => {
			await empty();
			const one = await build(ann, ["--remote_upload_local_results=true"], { breaker: false });
			const puts = one.seen.filter(({ method }) => method === "PUT");
			want(puts.length > 0, "Bazel tried to upload");
			want(
				puts.every(({ status }) => status === 403),
				"every upload got 403",
			);
			// Bazel sends no result once its files are refused, so this one is sent by hand.
			want(!with_(one, "PUT", "ac").length, "Bazel sent no result itself");
			const put = async (login: string) => {
				const headers = { Authorization: `Basic ${btoa(`someone:${login}`)}` };
				return (await fetch(`${base}/demo/ac/${"a".repeat(64)}`, { method: "PUT", headers, body: actionResult([]) }))
					.status;
			};
			const status = await put(annsToken);
			want(status === 403, `a reader's result gets 403, not ${status}`);
			const { results, files, objects } = await stored();
			want(results + files + objects === 0, `nothing is stored, not ${results} results, ${files} files`);
			want((await put(await idToken(MAIN))) === 200, "main's job may store that same result");
			green(one);
			want(reasons(one).length <= 1, "one warning at most");
			says(one, READ_ONLY, { listed: !nine });
			return `${puts.length} uploads and a result refused, ${one.warnings.length} warnings`;
		},
	],
];

/** `before`: main's job on an empty cache, which sends the most. `middle`: a reader on a full one. */
async function spent(when: "before" | "middle", breaker: boolean): Promise<string> {
	const before = when === "before";
	if (before) await empty();
	else await fill();
	await ask({ sql: `UPDATE state SET requests = ${before ? LIMIT : LIMIT - 60_000}` });
	const plan = { count: !before, ...(!breaker && { breaker: false as const }) };
	const one = await build(before ? main : ann, before ? ["--config=main"] : [], plan);
	const refused = one.seen.filter(({ status }) => status === 507);
	want(refused.length > 0, "requests were refused with 507");
	want(before ? refused.length === one.seen.length : one.hits > 0, before ? "all of them" : "after some hits");
	want(!with_(one, "GET", "cas", 507).length, "the files of a result already given were still served");
	// Not the uploads: two actions may have the same file.
	const lookups = refused.filter(({ method }) => method === "GET").map(({ path }) => path);
	want(new Set(lookups).size === lookups.length, "no refused lookup was sent again");
	green(one);
	const [first, ...more] = reasons(one);
	want(first?.includes(SPENT) && !more.length, "one warning, and it says why");
	const stops = breaker && nine;
	want(one.warnings.includes(CUT_OFF) === stops, "one more if the breaker opens");
	if (stops) want(refused.length < 50, `the breaker stops Bazel, but ${refused.length} were refused`);
	else want(refused.length > 50, "otherwise Bazel goes on asking");
	return `${one.seen.length} requests, ${refused.length} refused, ${one.hits} hits`;
}

// --- Go.

const migrated = spawnSync(wrangler, ["d1", "migrations", "apply", "DB_DEMO", "--local", ...local], {
	cwd: tmp,
	env: quiet,
	encoding: "utf8",
	...limited,
});
want(migrated.status === 0, `the migrations apply:\n${migrated.stdout}${migrated.stderr}`);

const table: string[] = [];
let red = 0;
for (bazel of process.argv.slice(2)) {
	const version = spawnSync(bazel, ["--version"], { encoding: "utf8", ...limited }).stdout.trim();
	nine = !version.includes(" 8.");
	outputBase = join(tmp, `out-${version.replace(/\W+/g, "-")}`);
	rmSync(workspace, { recursive: true, force: true });
	cpSync(join(import.meta.dirname, "workspace"), workspace, { recursive: true });
	spawnSync("chown", ["-R", `${UID ?? process.getuid?.()}`, workspace], limited);
	for (const [name, row, only9] of rows) {
		if (only9 && !nine) {
			table.push(`${version}  skipped  ${name}: ${only9}`);
			console.log(`\n${table.at(-1)}`);
			continue;
		}
		console.log(`\n${version}: row ${name}`);
		const began = Date.now();
		let line: string;
		try {
			if (!alive()) await start();
			await ask({ sql: "DELETE FROM usage" });
			await ask({ sql: "UPDATE state SET requests = 0, rows = 0, puts_today = 0" });
			line = `green  ${name}: ${await row()}`;
		} catch (error) {
			red++;
			line = `RED    ${name}: ${(error as Error).message}`;
		}
		table.push(`${version}  ${line}  (${Math.round((Date.now() - began) / 1000)} s)`);
		console.log(table.at(-1));
	}
	await run(main, ["shutdown"]);
}
await stop();
if (red)
	console.log(
		`\nThe Worker's last errors:\n${readFileSync(log, "utf8")
			.match(/.*(error|"status":50[0-6]).*/gi)
			?.slice(-30)
			.join("\n")}`,
	);
console.log(`\n${table.join("\n")}`);
rmSync(tmp, { recursive: true, force: true });
process.exit(red || !table.length ? 1 : 0);
