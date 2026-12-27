// Kills the program in the middle of uploads, 100 times, and looks after each whether its stores still agree and still
// have what it said was stored: node test/kill.ts, for any TARGET. With `site` it is a site in front of the Worker, and
// is killed while it gets results from there too. A number says how many times.
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import { sha256, startCloud, startSite } from "./cloud.ts";
import { actionResult } from "./messages.ts";
import { MAIN, MIGRATIONS, sign, start } from "./server.ts";

const SITE = process.argv[2] === "site";
const ROUNDS = Number(process.argv[SITE ? 3 : 2] ?? 100);
/** So many rounds must cut an upload that has begun, or the kills came at the wrong time. */
const MUST_CUT = ROUNDS / 2;
/**
 * The kill comes within so many milliseconds. Each round moves it to where about one in ten stores a result before the
 * kill, however fast the machine is: most then cut something.
 */
let within = SITE ? 200 : 50;
const PIECES = 8;
const HOST = "cache.test";

const cloud = SITE ? await startCloud() : undefined;
const cache = cloud ? await startSite(cloud.url) : await start();
const settings = {
	host: HOST,
	projects: {
		one: {
			readers: [{ name: "ann", sha256: sha256("ann's token") }],
			ci_rules: [{ issuer: "https://gitlab.com", access: "write" as const, claims: MAIN }],
		},
	},
};
// A site makes its tables itself.
await cache.ask(cloud ? settings : { ...settings, sql: MIGRATIONS });
await cloud?.worker.ask({ ...settings, sql: MIGRATIONS });
/** Good at any time. */
const ANN = { Authorization: `Basic ${btoa("login:ann's token")}` };
const login = async () => {
	const token = await sign(cache.now(), { ...MAIN, aud: `https://${HOST}/one`, job_id: "7" });
	return { Authorization: `Basic ${btoa(`login:${token}`)}` };
};

type Sent = "not begun" | "cut" | "stored";
/** Sends one body in pieces with a pause after each. */
async function send(path: string, headers: object, body: Uint8Array, wait: number): Promise<Sent> {
	let begun = false;
	const upload = request(`${cache.base()}/one/${path}`, {
		method: "PUT",
		headers: { ...headers, "Content-Length": body.length },
		agent: false,
	});
	const answered = new Promise<number | undefined>((resolve) => {
		upload.on("response", (response) => resolve(response.resume().statusCode)).on("error", () => resolve(undefined));
	});
	const size = Math.ceil(body.length / PIECES);
	for (let at = 0; at < body.length && !upload.destroyed; at += size) {
		upload.write(body.subarray(at, at + size), (error) => {
			begun ||= !error;
		});
		await pause(wait);
	}
	upload.end();
	const status = await answered;
	if (status !== undefined && status !== 200) throw new Error(`${path} got ${status}`);
	return status ? "stored" : begun ? "cut" : "not begun";
}

/** The path and the hash of everything that got a 200. */
const stored = new Map<string, string>();
async function look(round: number, paths: Iterable<string>) {
	const broken = await cache.broken();
	if (broken.length) throw new Error(`round ${round} broke the stores: ${JSON.stringify(broken)}`);
	for (const path of paths) {
		for (const base of cloud ? [cache.base(), cloud.worker.base()] : [cache.base()]) {
			const response = await fetch(`${base}/one/${path}`, { headers: ANN });
			const hash = sha256(await response.bytes());
			if (response.status !== 200 || hash !== stored.get(path)) {
				throw new Error(`round ${round}: ${path} got a 200, and now it is ${response.status} with the hash ${hash}`);
			}
		}
	}
}

// --- What only a site has: results that it gets from its cloud.

interface Shared {
	key: string;
	/** Of the result. */
	hash: string;
	files: string[];
}
/** Stores new results in the cloud alone. All have one file in common. */
async function share(headers: object): Promise<Shared[]> {
	const put = async (path: string, body: Uint8Array<ArrayBuffer>) => {
		const sent = await fetch(`${cloud?.worker.base()}/one/${path}`, { method: "PUT", headers: { ...headers }, body });
		if (sent.status !== 200) throw new Error(`the cloud answered ${sent.status}: ${await sent.text()}`);
		return { hash: sha256(body), size: body.length };
	};
	const file = async (size: number) => {
		const bytes = randomBytes(size);
		return put(`cas/${sha256(bytes)}`, bytes);
	};
	const common = await file(300_000);
	return Promise.all(
		[100, 20_000, 100_000, 1_000_000].map(async (size) => {
			const files = [common, await file(size), await file(size)];
			const key = randomBytes(32).toString("hex");
			const { hash } = await put(`ac/${key}`, actionResult(files));
			return { key, hash, files: files.map((one) => one.hash) };
		}),
	);
}

/** Looks a result up. If there is one, it must be right, and so must all its files. */
async function whole(round: number, { key, hash, files }: Shared): Promise<boolean> {
	const get = async (path: string) => {
		const response = await fetch(`${cache.base()}/one/${path}`, { headers: ANN });
		return { status: response.status, hash: sha256(await response.bytes()) };
	};
	const result = await get(`ac/${key}`);
	if (result.status === 404) return false;
	if (result.status !== 200 || result.hash !== hash)
		throw new Error(`round ${round}: a wrong result, ${result.status}`);
	for (const file of files) {
		const { status, hash } = await get(`cas/${file}`);
		if (status !== 200 || hash !== file) throw new Error(`round ${round}: a result was served, its file is ${status}`);
	}
	return true;
}

let fillRounds = 0; // that cut a fill
let fills = 0;
let held = 0;
async function lookAtFills(round: number, shared: Shared[], cut: number) {
	if (!cloud) return;
	if (cut) fillRounds++;
	fills += cut;
	// First what the site has by itself, and then as another process, which knows nothing of the trouble.
	cloud.fail({ close: "head" });
	for (const one of shared) held += Number(await whole(round, one));
	cloud.fail();
	await cache.restart();
	for (const one of shared) {
		if (!(await whole(round, one))) throw new Error(`round ${round}: a result of the cloud is a miss`);
	}
	const broken = [...(await cache.broken()), ...(await cloud.worker.broken())];
	if (broken.length) throw new Error(`round ${round} broke the stores: ${JSON.stringify(broken)}`);
}

let rounds = 0; // that cut an upload
let cuts = 0;
let results = 0;
for (let round = 1; round <= ROUNDS; round++) {
	const headers = await login();
	// The new process must have GitLab's keys, or all uploads would wait for them.
	await fetch(`${cache.base()}/one/cas/${"0".repeat(64)}`, { headers });
	const put = async (kind: string, name: string, body: Uint8Array, wait: number) => {
		const sent = await send(`${kind}/${name}`, headers, body, wait);
		if (sent === "stored") stored.set(`${kind}/${name}`, sha256(body));
		return sent;
	};
	const [before, resultsBefore] = [stored.size, results];
	const shared = cloud ? await share(headers) : [];
	// Each at its own speed, so that a kill meets them at different places.
	const uploads = [0, 1, 3, 6].map(async (wait) => {
		const body = randomBytes(1_000_000);
		const hash = sha256(body);
		const sent = await put("cas", hash, body, wait);
		// As Bazel does it: the result comes after its file.
		if (wait === 0 && sent === "stored") {
			const result = await put("ac", hash, actionResult([hash]), 0);
			if (result === "stored") results++;
		}
		return sent;
	});
	const lookups = shared.map(async ({ key }, i) => {
		await pause(i * 10);
		const response = await fetch(`${cache.base()}/one/ac/${key}`, { headers: ANN }).catch(() => undefined);
		return !response && cloud?.seen.some(({ path }) => path.endsWith(key));
	});
	await pause(Math.random() * within);
	await cache.restart();
	const cutFills = (await Promise.all(lookups)).filter(Boolean).length;
	const cut = (await Promise.all(uploads)).filter((sent) => sent === "cut").length;
	within *= results > resultsBefore ? 0.75 : 1.03;
	if (cut) rounds++;
	cuts += cut;
	await look(round, [...stored.keys()].slice(before));
	await lookAtFills(round, shared, cutFills);
}

// What the kills left behind goes with a day's sweep, once it is old enough.
const count = async () => {
	const sql = `SELECT bytes, objects, (SELECT sum(size) FROM files) AS size,
		(SELECT count(*) FROM files WHERE key IS NOT NULL) AS keys FROM state`;
	const { rows, objects } = await cache.ask({ sql: [sql] });
	return { ...(rows[0] as Record<"bytes" | "objects" | "size" | "keys", number>), found: objects.length };
};
const left = await count();
await cache.restart(2 * 86_400);
await cache.ask({ tick: true });
const last = await count();
await look(ROUNDS, stored.keys());
await Promise.all([cache.stop(), cloud?.stop()]);

console.log(`the last kill came within ${Math.round(within)} ms`);
const { length: files } = [...stored.keys()].filter((path) => path.startsWith("cas/"));
console.log(`${ROUNDS} kills: ${rounds} cut uploads, ${cuts} in all; ${files} files and ${results} results got a 200`);
console.log(`before the sweep ${JSON.stringify(left)}, after it ${JSON.stringify(last)}`);
if (last.found !== last.keys || last.objects !== last.keys || last.bytes !== last.size) {
	throw new Error("the sweep left strays, or a wrong count");
}
if (rounds < MUST_CUT) throw new Error(`too few: at least ${MUST_CUT} rounds must cut an upload`);
if (!results) throw new Error("too few: a result must be stored before a kill");
if (cloud) {
	console.log(
		`${fillRounds} kills cut lookups at the cloud, ${fills} in all; the site then had ${held} of their results`,
	);
	if (fillRounds < MUST_CUT) throw new Error(`too few: at least ${MUST_CUT} rounds must cut a lookup`);
}
