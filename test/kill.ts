// Kills the program in the middle of uploads, 100 times, and looks after each whether its stores still agree and still
// have what it said was stored: node test/kill.ts, for any TARGET.
import { createHash, randomBytes } from "node:crypto";
import { request } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import { actionResult } from "./messages.ts";
import { MAIN, MIGRATIONS, sign, start } from "./server.ts";

const ROUNDS = 100;
/** Of these a round must cut one that has begun, or the kill came at the wrong time. */
const MUST_CUT = 50;
const PIECES = 8;
const HOST = "cache.test";

const cache = await start();
await cache.ask({
	host: HOST,
	projects: { one: { ci_rules: [{ issuer: "https://gitlab.com", access: "write", claims: MAIN }] } },
	sql: MIGRATIONS,
});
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
	const headers = await login();
	for (const path of paths) {
		const response = await fetch(`${cache.base()}/one/${path}`, { headers });
		const hash = createHash("sha256")
			.update(await response.bytes())
			.digest("hex");
		if (response.status !== 200 || hash !== stored.get(path)) {
			throw new Error(`round ${round}: ${path} got a 200, and now it is ${response.status} with the hash ${hash}`);
		}
	}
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
		if (sent === "stored") stored.set(`${kind}/${name}`, createHash("sha256").update(body).digest("hex"));
		return sent;
	};
	const before = stored.size;
	// Each at its own speed, so that a kill meets them at different places.
	const uploads = [0, 1, 3, 6].map(async (wait) => {
		const body = randomBytes(1_000_000);
		const hash = createHash("sha256").update(body).digest("hex");
		const sent = await put("cas", hash, body, wait);
		// As Bazel does it: the result comes after its file.
		if (wait === 0 && sent === "stored") {
			const result = await put("ac", hash, actionResult([hash]), 0);
			if (result === "stored") results++;
		}
		return sent;
	});
	await pause(Math.random() * 50);
	await cache.restart();
	const cut = (await Promise.all(uploads)).filter((sent) => sent === "cut").length;
	if (cut) rounds++;
	cuts += cut;
	await look(round, [...stored.keys()].slice(before));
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
await cache.stop();

const { length: files } = [...stored.keys()].filter((path) => path.startsWith("cas/"));
console.log(`${ROUNDS} kills: ${rounds} cut uploads, ${cuts} in all; ${files} files and ${results} results got a 200`);
console.log(`before the sweep ${JSON.stringify(left)}, after it ${JSON.stringify(last)}`);
if (last.found !== last.keys || last.objects !== last.keys || last.bytes !== last.size) {
	throw new Error("the sweep left strays, or a wrong count");
}
if (rounds < MUST_CUT || !results) throw new Error(`too few: at least ${MUST_CUT} rounds must cut an upload`);
