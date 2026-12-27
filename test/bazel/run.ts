// Runs real Bazel against the program that TARGET names, by default the Worker under `wrangler dev`:
// node test/bazel/run.ts <bazel>...
// With `site` before them that program is a site in front of the Worker, and the rows are others.
// Every row first proves that what it is about really happened.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	chownSync,
	cpSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Config } from "../../src/config.ts";
import { type Fault, type Seen as Passed, startCloud, startSite } from "../cloud.ts";
import { actionResult } from "../messages.ts";
import { type Line, MAIN, MIGRATIONS, sign, start, until } from "../server.ts";

const ROOT = join(import.meta.dirname, "../..");
const HOST = "127.0.0.1";
const LIMIT = 3_000_000;
// Root may read any file, so in a container Bazel runs as the image's own user.
const UID = process.getuid?.() === 0 ? 1000 : undefined;
const as = UID === undefined ? {} : { uid: UID, gid: UID };

const [mode, ...others] = process.argv.slice(2);
const SITE = mode === "site";
const BAZELS = SITE ? others : process.argv.slice(2);

const tmp = realpathSync(mkdtempSync("/tmp/real-bazel-"));
const give = (path: string) => UID !== undefined && chownSync(path, UID, UID);
give(tmp);
/** For the commands that are not Bazel; Bazel's own limit is in run(). */
const limited = { timeout: 60_000, killSignal: "SIGKILL" } as const;
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function want(held: unknown, what: string): asserts held {
	if (!held) throw new Error(`not so: ${what}`);
}

const BRANCH = { ...MAIN, ref_path: "refs/heads/topic", ref_protected: "false" };
/** The real time, in seconds. */
const now = () => Math.floor(Date.now() / 1000);
const idToken = (claims: object, expires = now() + 3600) =>
	sign(now(), { ...claims, job_id: "7", aud: `https://${HOST}/one`, exp: expires });

function netrc(token: string): string {
	const path = join(tmp, `netrc-${randomBytes(4).toString("hex")}`);
	writeFileSync(path, `machine ${HOST} login someone password ${token}\n`, { mode: 0o600 });
	give(path);
	return path;
}
const annsToken = randomBytes(32).toString("hex");
const ann = netrc(annsToken);
const main = netrc(await idToken(MAIN));

// --- The program, and a proxy in front of it that sees what Bazel sends.

const cloud = SITE ? await startCloud() : undefined;
const cache = cloud ? await startSite(cloud.url, randomBytes(16).toString("hex")) : await start();
const { ask } = cache;
const project: Config = {
	readers: [{ name: "ann", sha256: sha256(annsToken) }],
	ci_rules: [
		{ issuer: "https://gitlab.com", access: "read", claims: { project_id: MAIN.project_id } },
		{ issuer: "https://gitlab.com", access: "write", claims: MAIN },
	],
};
// A site has made its tables, and has no limit of its own.
if (cloud) await ask({ host: HOST, projects: { one: project } });
await (cloud?.worker ?? cache).ask({
	host: HOST,
	projects: { one: { ...project, max_requests: LIMIT } },
	sql: MIGRATIONS,
});

interface Seen {
	method: string;
	path: string;
	/** 0 until it is answered. */
	status: number;
	/** Whether it brought a login, and the header that a rule in front of the cache would look for. */
	login: boolean;
	door: unknown;
}
/** Every request in the order it arrived. */
let seen: Seen[] = [];
/** So many of them pass, the others wait. */
let hold = Number.POSITIVE_INFINITY;

const proxy = createServer(async (incoming, outgoing) => {
	const { method = "", url: path = "", headers } = incoming;
	const one = { method, path, status: 0, login: "authorization" in headers, door: headers["x-door"] };
	const place = seen.push(one);
	while (place > hold && !outgoing.destroyed) await new Promise((resolve) => setTimeout(resolve, 20));
	if (outgoing.destroyed) return;
	const passed = request(cache.base() + path, { method, headers: { ...headers, connection: "close" }, agent: false });
	passed.on("response", (response) => {
		one.status = response.statusCode ?? 0;
		// Only the connection to the program ends here.
		const { connection, "keep-alive": _, ...rest } = response.headers;
		outgoing.writeHead(one.status, response.statusMessage, rest);
		response.on("error", () => outgoing.destroy()).pipe(outgoing);
	});
	// The program may answer, and end, before it has the whole body. Bazel must be able to send the rest.
	passed.on("close", () => incoming.unpipe(passed).resume());
	passed.on("error", () => one.status || outgoing.destroy());
	outgoing.on("close", () => passed.destroy());
	incoming.pipe(passed);
});
await new Promise<void>((resolve) => proxy.listen(0, HOST, resolve));
const { port } = proxy.address() as AddressInfo;
const base = `http://${HOST}:${port}`;
/** For Bazel the server is gone. */
function shut() {
	proxy.close();
	proxy.closeAllConnections();
}
async function open() {
	if (!proxy.listening) await new Promise<void>((resolve) => proxy.listen(port, HOST, resolve));
}

type Stores = Pick<typeof cache, "ask">;
async function stored({ ask }: Stores = cache) {
	const sql = "SELECT (SELECT count(*) FROM results) AS results, (SELECT count(*) FROM files) AS files";
	const { rows, objects } = await ask({ sql: [sql] });
	return { ...(rows[0] as { results: number; files: number }), objects: objects.length };
}

async function empty(stores: Stores = cache) {
	const { ask } = stores;
	const { objects } = await ask({ sql: ["DELETE FROM results", "DELETE FROM files"] });
	await ask({ objects: Object.fromEntries(objects.map((key) => [key, null])) });
	const left = await stored(stores);
	want(left.results + left.files + left.objects === 0, "the cache is empty");
}

// --- Bazel, with the very lines the README tells people to use.

const workspace = join(tmp, "workspace");
const bazelrc = join(tmp, "bazelrc");
const lines: string =
	/```\n(build --remote_cache=.*?)```/s.exec(readFileSync(join(ROOT, "README.md"), "utf8"))?.[1] ?? "";
want(lines, "the README has the .bazelrc lines");
const BREAKER = /.*--experimental_circuit_breaker_strategy=failure\n/;
want(BREAKER.test(lines), "they have the circuit breaker");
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
	seen: Seen[];
	/** What a site sent to its cloud meanwhile. */
	passed: Passed[];
	/** To the program. The proxy opens one for each request, which shows that they are counted. */
	connections: number;
	seconds: number;
}

let bazel = "";
let outputBase = "";
/** Bazel 8 has the breaker too, but does not count refusals as failures. */
let nine = true;

/** Ends when Bazel does. Kills it when `abandon` says so, or after 5 minutes. */
function run(login: string, args: string[], abandon?: AbortSignal): Promise<{ code: number | null; output: string }> {
	const child = spawn(
		bazel,
		[
			`--output_user_root=${join(tmp, "root")}`,
			`--output_base=${outputBase}`,
			"--nohome_rc",
			"--nosystem_rc",
			`--bazelrc=${bazelrc}`,
			...args,
		],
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

/** A request as the program's log has it. */
const logged = ({ method, kind, hash, status, who }: Line): Seen => ({
	...{ method: `${method}`, path: `/one/${kind}/${hash}`, status: Number(status), login: !!who, door: undefined },
});

/** Notes the client's port of every connection to the program that this machine knows. One that ended stays a minute. */
function noteConnections(clients: Set<string>) {
	if (!existsSync("/proc/net")) return; // Only Linux tells.
	const port = Number(new URL(cache.base()).port).toString(16).toUpperCase().padStart(4, "0");
	for (const table of ["tcp", "tcp6"]) {
		for (const line of readFileSync(`/proc/net/${table}`, "utf8").split("\n").slice(1)) {
			const [here = "", there = ""] = [...line.matchAll(/[0-9A-F]:([0-9A-F]{4}) /g)].map(([, port]) => port);
			// Either end may be listed. 0000 is the other end of the one that listens.
			if (here === port && there !== "0000") clients.add(there);
			if (there === port) clients.add(here);
		}
	}
}

interface Plan {
	/** Let this many requests through and hold the others. */
	hold?: number;
	/** Count each request as 1,000, not one in 1,000. */
	count?: boolean;
	breaker?: false;
	/** Without the proxy, which opens a new connection to the program for each request. */
	straight?: true;
}
/** Builds and tests everything, with every output forgotten first. */
async function build(login: string, args: string[] = [], plan: Plan = {}, during = async () => {}): Promise<Build> {
	// The breaker's flag has no value for "off".
	const flags = plan.breaker === false ? lines.replace(BREAKER, "") : lines;
	writeFileSync(
		bazelrc,
		flags.replace("https://cache.example.com/my-app", `${plan.straight ? cache.base() : base}/one`),
	);
	const cleaned = await run(login, ["clean"]);
	want(cleaned.code === 0, `bazel clean works:\n${cleaned.output}`);
	await ask({ chance: plan.count ? 0 : 1 });
	hold = plan.hold ?? Number.POSITIVE_INFINITY;
	seen = [];
	if (cloud) cloud.seen.length = 0;
	if (plan.straight) await cache.forget();
	const spawnLog = join(tmp, "spawns.json");
	rmSync(spawnLog, { force: true });
	const began = Date.now();
	const abandon = new AbortController();
	const command = ["test", "//...", ...COMMON, `--execution_log_json_file=${spawnLog}`, ...args];
	const clients = new Set<string>();
	const watch = setInterval(noteConnections, 100, clients);
	const both = [run(login, command, abandon.signal), during()] as const;
	const [{ code, output }] = await Promise.all(both)
		.catch(async (error) => {
			abandon.abort();
			await Promise.allSettled(both); // or it would go on into the next row
			throw error;
		})
		.finally(() => clearInterval(watch));
	const seconds = Math.round((Date.now() - began) / 100) / 10;
	if (plan.straight) {
		want(!seen.length, "no request came through the proxy");
		seen = (await cache.lines()).filter(({ hash }) => hash).map(logged);
	}
	want(existsSync(spawnLog), `Bazel ran actions:\n${output.slice(-6000)}`);
	const spawns = (JSON.parse(`[${readFileSync(spawnLog, "utf8").replace(/^\}\s*\{/gm, "},{")}]`) as Spawn[]).filter(
		(one) => one.remoteCacheable,
	);
	const passed = cloud?.seen.slice() ?? [];
	const hits = spawns.filter((one) => one.runner === "remote cache hit").length;
	const warnings = [...output.matchAll(/^WARNING: .*(?:\n+(?:[a-z]|\d{3} [A-Z]|Call not ).*)*/gm)]
		.map(([text]) => text.replace(/:?\n+/g, ": "))
		.filter((text) => !text.includes("transmitted in plaintext"));
	const statuses = Object.entries(
		Object.groupBy(seen, (one) => `${one.method} ${one.path.split("/")[2]} ${one.status}`),
	);
	console.log(
		`  ${seconds} s, exit ${code}, ${hits} of ${spawns.length} hits, ${clients.size} connections, ${seen.length} requests:`,
		statuses.map(([kind, all]) => `${all?.length} ${kind}`).join(", "),
	);
	if (cloud) console.log(`  and ${passed.length} requests to the cloud`);
	for (const line of new Set(warnings)) console.log(`  | ${line.slice(0, 700)}`);
	if (code !== 0) console.log(output.slice(-4000).replace(/^/gm, "  | "));
	const built = { code, output, warnings, spawns, hits, seen, passed, connections: clients.size, seconds };
	if (SITE) want(!with_(built, "GET", "cas", 404).length, "a site has every file of a result that it has served");
	return built;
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
				await until("a request is held", async () => seen.length > 60);
				shut();
				await cache.restart();
			});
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
			want((await ask({ sql: [sql] })).rows.length === 0, "the file's row and every result that names it are gone");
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
		"5 a file is tampered with in R2",
		async () => {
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
			return `${one.spawns.length - one.hits} ran here, ${one.warnings.length} warnings`;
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
				await until("a request is held", async () => seen.length > 60);
				want((await ask({})).now < expires, "the token was still good then");
				want((await ask({ ahead: 1801 })).now > expires, "the token has expired");
				hold = Number.POSITIVE_INFINITY;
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
				return (await fetch(`${base}/one/ac/${"a".repeat(64)}`, { method: "PUT", headers, body: actionResult([]) }))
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
	[
		// Every other row has the proxy between them, and that keeps no connection to the program.
		"10 straight: nothing stands between Bazel and the program",
		async () => {
			await empty();
			const first = await build(main, ["--config=main"], { straight: true });
			green(first);
			const used = first.connections;
			want(used > 0 && used * 2 < first.seen.length, `${first.seen.length} requests share ${used} connections`);
			want(first.hits === 0, "the first build ran every action itself");
			want(with_(first, "PUT", "ac", 200).length === first.spawns.length, "it stored a result for each");
			const second = await build(ann, [], { straight: true });
			green(second);
			want(second.hits === first.spawns.length, "every action of the second is a hit");
			want(with_(second, "GET", "cas", 200).length > 0, "it got files");
			want(!first.warnings.length && !second.warnings.length, "no warning");
			await empty();
			const third = await build(ann, ["--remote_upload_local_results=true"], { straight: true, breaker: false });
			green(third);
			const puts = with_(third, "PUT", "cas");
			want(puts.length > 0 && puts.every(({ status }) => status === 403), "every upload got 403");
			says(third, READ_ONLY, { listed: !nine });
			return `${first.seen.length} requests over ${used} connections, ${second.hits} hits, ${puts.length} uploads refused`;
		},
	],
];

/** `before`: main's job on an empty cache, which sends the most. `middle`: a reader on a full one. */
async function spent(when: "before" | "middle", breaker: boolean): Promise<string> {
	const before = when === "before";
	if (before) await empty();
	else await fill();
	await ask({ sql: [`UPDATE state SET requests = ${before ? LIMIT : LIMIT - 60_000}`] });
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

// --- The rows of a site. The proxy above stands between Bazel and the site, and the cloud's own behind it.

const BLOCKED: Fault = { answer: { status: 403, body: "blocked" } };
const DEAD: Fault = { stall: "head" };
/** What the site says of a cloud that gives no answer, to uploads. Lookups are misses and need no words. */
const NO_CLOUD = /^507 [\w ]+: the cloud (gave no usable answer: |does not answer, )/;

function fault(...faults: Fault[]) {
	cloud?.fail(...faults);
}
const inCloud = () => (cloud as NonNullable<typeof cloud>).worker;

/** Another site: it holds nothing, and remembers nothing. */
async function newSite() {
	await empty();
	await cache.restart(0);
}
let actions = 0;
/** The cloud has every result, and the site as it is may lack them. */
async function fillCloud() {
	if (actions && (await stored(inCloud())).results >= actions) return;
	await newSite();
	const one = await build(main, ["--config=main"]);
	green(one);
	actions = one.spawns.length;
	want((await stored(inCloud())).results >= actions, "every result is in the cloud");
}
const quiet = (one: Build) => want(!one.warnings.length, "no warning");
/** Main's job heard that its uploads were refused for this reason, and only that. */
function refused(one: Build, reason: (text: string) => boolean) {
	const uploads = one.seen.filter(({ method }) => method === "PUT");
	const statuses = new Set(uploads.map(({ status }) => status));
	want(statuses.has(507) && statuses.isSubsetOf(new Set([200, 507])), `uploads got ${[...statuses]}`);
	// A list of failed transfers has a reason for each of them.
	const given = one.warnings
		.filter((text) => text !== CUT_OFF)
		.flatMap((text) =>
			text
				.replace(/^WARNING: Remote Cache: ((\d+|Multiple) errors during bulk transfer:)?/, "")
				.split(/com\.google\.[\w.]+Exception:|: (?=\d{3} [A-Z])/)
				.map((part) => part.replace(/^[: ]+|[: ]+$/g, ""))
				.filter((part) => part && !CUT_OFF.endsWith(part)),
		);
	const others = given.filter((text) => !reason(text));
	want(given.length > 0 && !others.length, `each warning gives the reason, and not: ${others.join(" | ")}`);
}

const siteRows: typeof rows = [
	[
		"11 main fills the cloud through the site, and an empty site gives all of it",
		async () => {
			await empty(inCloud());
			await newSite();
			const first = await build(main, ["--config=main"]);
			green(first);
			quiet(first);
			actions = first.spawns.length;
			want(first.hits === 0 && actions > 100, "the first build ran over 100 actions itself");
			for (const [where, stores] of Object.entries({ site: cache, cloud: inCloud() })) {
				const { results, objects } = await stored(stores);
				want(results === actions && objects > 0, `the ${where} has every result: ${results} of ${actions}`);
			}
			await newSite();
			await run(main, ["clean", "--expunge"]);
			rmSync(outputBase, { recursive: true, force: true });
			const second = await build(ann);
			const third = await build(ann);
			for (const one of [second, third]) {
				green(one);
				quiet(one);
				want(one.hits === actions, "every action is a hit");
			}
			want(second.passed.length >= actions, "the empty site asked for each");
			want(third.passed.length <= second.passed.length / 10, "the next build costs the cloud at most a tenth");
			return `${actions} hits, ${second.passed.length} requests to the cloud, then ${third.passed.length}`;
		},
	],
	[
		"12 the cloud dies in the middle of a build",
		async () => {
			await fillCloud();
			await newSite();
			const one = await build(ann, [], { hold: 60 }, async () => {
				await until("a request is held", async () => seen.length > 60);
				fault(DEAD);
				hold = Number.POSITIVE_INFINITY;
			});
			green(one);
			quiet(one);
			want(one.hits > 0 && one.hits < one.spawns.length, "some actions were hits and some ran here");
			return `${one.hits} hits, ${one.spawns.length - one.hits} ran here, ${one.seconds} s`;
		},
	],
	[
		"13 the cloud dies in the middle of main's job",
		async () => {
			await empty(inCloud());
			await newSite();
			const one = await build(main, ["--config=main"], { hold: 150 }, async () => {
				await until("a request is held", async () => seen.length > 150);
				fault(DEAD);
				hold = Number.POSITIVE_INFINITY;
			});
			green(one);
			want(with_(one, "PUT", "cas", 200).length > 0, "some uploads were taken before");
			refused(one, (text) => NO_CLOUD.test(text));
			return `${with_(one, "PUT", "cas", 507).length} files refused, ${one.warnings.length} warnings, ${one.seconds} s`;
		},
	],
	[
		"14 the cloud is blocked before a build",
		async () => {
			await fillCloud();
			await newSite();
			green(await build(ann));
			// Then every result must be confirmed anew.
			await ask({ ahead: 86_400 });
			fault(BLOCKED);
			const warm = await build(ann);
			green(warm);
			quiet(warm);
			want(warm.hits === warm.spawns.length, "the site gives all that it holds");
			want(warm.passed.length > 0 && warm.passed.length < warm.spawns.length, "it asked, and then no more");
			await newSite();
			const cold = await build(ann);
			green(cold);
			quiet(cold);
			want(cold.passed.length > 0 && cold.hits === 0, "an empty one gives nothing");
			await newSite();
			const job = await build(main, ["--config=main"]);
			green(job);
			refused(job, (text) => NO_CLOUD.test(text));
			return `${warm.hits} hits warm, ${cold.hits} cold, ${warm.passed.length} and ${cold.passed.length} requests to the cloud`;
		},
	],
	[
		"15 a cloud that only trickles costs less than a minute",
		async () => {
			await fillCloud();
			await newSite();
			fault(BLOCKED);
			const without = await build(ann);
			await newSite();
			fault({ method: "GET", trickle: 200 });
			const one = await build(ann);
			for (const each of [without, one]) {
				green(each);
				quiet(each);
			}
			want(one.passed.length > 0, "the site asked");
			want(one.seconds < without.seconds + 60, `${one.seconds} s, and ${without.seconds} s without a cloud`);
			return `${one.seconds} s, and ${without.seconds} s without a cloud`;
		},
	],
	[
		"16 max_requests of the cloud in the middle of a build",
		async () => {
			const spend = (left: number) =>
				inCloud().ask({ chance: 0, sql: [`UPDATE state SET requests = ${LIMIT - left * 1000}`] });
			await fillCloud();
			await newSite();
			await spend(60);
			const reader = await build(ann);
			green(reader);
			quiet(reader);
			want(reader.hits > 0 && reader.hits < reader.spawns.length, "some actions were hits and some ran here");

			await inCloud().ask({ chance: 1, sql: ["DELETE FROM usage", "UPDATE state SET requests = 0"] });
			await empty(inCloud());
			await newSite();
			await spend(150);
			const job = await build(main, ["--config=main"]);
			green(job);
			want(with_(job, "PUT", "cas", 200).length > 0, "some uploads were taken before");
			refused(job, (text) => text.includes(SPENT));
			return `${reader.hits} hits, then ${job.seen.filter(({ status }) => status === 507).length} uploads refused`;
		},
	],
];

// --- Go.

const table: string[] = [];
let red = 0;
for (bazel of BAZELS) {
	const version = spawnSync(bazel, ["--version"], { encoding: "utf8", ...limited }).stdout.trim();
	nine = !version.includes(" 8.");
	outputBase = join(tmp, `out-${version.replace(/\W+/g, "-")}`);
	rmSync(workspace, { recursive: true, force: true });
	cpSync(join(import.meta.dirname, "workspace"), workspace, { recursive: true });
	spawnSync("chown", ["-R", `${UID ?? process.getuid?.()}`, workspace], limited);
	for (const [name, row, only9] of SITE ? siteRows : rows) {
		if (only9 && !nine) {
			table.push(`${version}  skipped  ${name}: ${only9}`);
			console.log(`\n${table.at(-1)}`);
			continue;
		}
		console.log(`\n${version}: row ${name}`);
		const began = Date.now();
		let line: string;
		try {
			// Whatever the last row did to the program, its clock or the proxy.
			await cache.restart(0);
			await open();
			cloud?.fail();
			await (cloud?.worker ?? cache).ask({
				chance: 1,
				sql: ["DELETE FROM usage", "UPDATE state SET requests = 0, rows = 0, puts_today = 0"],
			});
			line = `green  ${name}: ${await row()}`;
		} catch (error) {
			red++;
			line = `RED    ${name}: ${(error as Error).message}`;
			const last = cache.output().match(/^(?!.*"mark").*(error|"status":50[0-6]).*/gim);
			console.log(`The program's last errors:\n${last?.slice(-30).join("\n")}`);
		}
		table.push(`${version}  ${line}  (${Math.round((Date.now() - began) / 1000)} s)`);
		console.log(table.at(-1));
	}
	// This ends its server too, and it may delete the folders that it made read-only.
	await run(main, ["clean", "--expunge"]);
}
console.log(`\n${table.join("\n")}`);
await Promise.all([cache.stop(), cloud?.stop()]);
rmSync(tmp, { recursive: true, force: true });
process.exit(red || !table.length ? 1 : 0);
