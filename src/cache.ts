import { Malformed, readResult, readTree } from "./result";

/** One project's stores and caps. Nothing below ever sees another project. */
export interface Project {
	db: D1Database;
	bucket: R2Bucket;
	maxBytes: number;
	maxPuts: number;
	maxRequests: number;
}

/** `outcome` goes to the log, and to the client when the status is not 200. */
export interface Answer {
	status: number;
	outcome: string;
	body?: Uint8Array<ArrayBuffer> | ReadableStream;
	bytes?: number;
	from?: "d1" | "r2";
}

// The invariant: every file a stored result names has a row at least as recently
// used as the result, and every row's bytes are there. A D1 batch is one
// transaction, and batches run one after another, so each must keep it alone.

const SMALL = 16 * 1024; // up to here a file lives in its row
const TOUCH = 1; // days before a use is written down again
const GRACE = 2; // days a used row is safe; must stay above TOUCH
const ROW = 500; // what a row costs D1 besides its bytes
const PAGE = 1000; // rows per delete; also the most keys R2 deletes in one call
const D1_CAP = 1.5e9;
const OUR_KEY = /^[0-9a-f]{64}\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/; // what putFile names an object
const MAX_FILES = 10_000;
const MIB = 1024 * 1024;
const MAX_TREE = 16 * MIB;
export const MAX_RESULT = MIB;

const tooLarge = (what: string): Answer => ({
	status: 413,
	outcome: `${what}, tag the action no-remote-cache-upload`,
});
export const LONG_RESULT = tooLarge(`a result may have at most ${MAX_RESULT / MIB} MiB`);
const MANY_FILES = tooLarge(`a result may name at most ${MAX_FILES} files`);
const LARGE_TREE = tooLarge(`the listing of an output directory may have at most ${MAX_TREE / MIB} MiB`);

// The empty file. Bazel never sends it and never asks for it.
const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

// One clock for everything: D1's. Each statement reads it anew, so a batch may cross midnight.
const TODAY = "(unixepoch() / 86400)";
const MONTH = "strftime('%Y-%m', unixepoch(), 'unixepoch')";
const EMPTYING = "(SELECT emptying FROM state)";

const NOT_STORED: Answer = { status: 404, outcome: "not stored" };
// The reasons for a 507. Each says when it ends.
const refuse = (outcome: string): Answer => ({ status: 507, outcome });
export const SPENT = refuse(
	"the project's requests for this month are used up, builds go on without the cache until next month or a higher max_requests",
);
const EMPTIED = refuse("the cache is being emptied, it takes files again when an hourly run has finished that");
const FULL = refuse(`the cache is full, it takes files again when an hourly run finds enough unused for ${GRACE} days`);
const NO_PUTS = refuse("the project's large uploads for this month are used up, until next month or a higher max_puts");
const NO_ROOM = refuse(
	`the file does not fit under max_bytes, raise it or wait: near that limit an hourly run drops what is unused for ${GRACE} days`,
);

/** Why a batch stored nothing, from the state it read itself: a later look may find another. */
function refusal(state: { spent: number; emptying: number; full: number }, otherwise: Answer): Answer {
	if (state.spent) return SPENT;
	if (state.emptying) return EMPTIED;
	return state.full ? FULL : otherwise;
}

export async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
	return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex();
}

/** The one row of `state`. */
function only<T>(row: T | null | undefined): T {
	if (!row) throw new Error("the state table has no row, run INSERT INTO state DEFAULT VALUES");
	return row;
}

/** Adds the requests that one chosen request stands for. */
export async function countRequests(p: Project, number: number): Promise<void> {
	await p.db.prepare("UPDATE state SET requests = requests + ?1").bind(number).run();
}

export async function putFile(p: Project, hash: string, size: number, body: ReadableStream | null): Promise<Answer> {
	const small = size <= SMALL ? new Uint8Array(await new Response(body).arrayBuffer()) : null;
	const mismatch: Answer = { status: 400, outcome: "the bytes do not have the SHA-256 in the path" };
	if (small && (await sha256(small)) !== hash) return mismatch;

	type State = { spent: number; emptying: number; full: number; no_puts: number; known: number };
	const [, added, after] = await p.db.batch<State>([
		p.db
			.prepare(`UPDATE files SET used = ${TODAY} WHERE hash = ?1 AND used <= ${TODAY} - ${TOUCH}
				AND EXISTS (SELECT 1 FROM state WHERE NOT emptying AND requests < ?2)`)
			.bind(hash, p.maxRequests),
		small
			? p.db
					.prepare(`INSERT INTO files (hash, data, size, db, used) SELECT ?1, ?2, 0, ?3, ${TODAY}
						FROM state WHERE NOT emptying AND NOT full AND requests < ?4 ON CONFLICT DO NOTHING`)
					.bind(hash, small, small.length + ROW, p.maxRequests)
			: p.db
					.prepare(`UPDATE state SET puts = puts + 1, bytes = bytes + ?2
						WHERE NOT emptying AND NOT full AND requests < ?5 AND puts < ?3 AND bytes + ?2 <= ?4
						AND NOT EXISTS (SELECT 1 FROM files WHERE hash = ?1)`)
					.bind(hash, size, p.maxPuts, p.maxBytes, p.maxRequests),
		p.db
			.prepare(`SELECT requests >= ?2 AS spent, emptying, full, puts >= ?3 AS no_puts,
				NOT emptying AND EXISTS (SELECT 1 FROM files WHERE hash = ?1) AS known FROM state`)
			.bind(hash, p.maxRequests, p.maxPuts),
	]);
	const state = only(after.results[0]);
	if (state.spent) return SPENT;
	if (state.known) {
		if (!small) await body?.pipeTo(new WritableStream());
		return { status: 200, outcome: small && added.meta.changes ? "stored" : "known", from: "d1" };
	}
	if (small || !added.meta.changes) return refusal(state, state.no_puts ? NO_PUTS : NO_ROOM);

	// A fresh key for every upload, so that no delete, however late, can hit a file sent again.
	const key = `${hash}/${crypto.randomUUID()}`;
	try {
		await p.bucket.put(key, body, { sha256: hash });
	} catch (error) {
		// R2's code for a wrong checksum. It comes only in the message.
		if (String(error).includes("(10037)")) return mismatch;
		throw error;
	}
	// If this batch throws, its row may exist all the same: leave the object to the sweep.
	const [, kept] = await p.db.batch<{ key: string }>([
		p.db
			.prepare(`INSERT INTO files (hash, key, size, db, used) SELECT ?1, ?2, ?3, ${ROW}, ${TODAY}
				FROM state WHERE NOT emptying ON CONFLICT DO NOTHING`)
			.bind(hash, key, size),
		p.db.prepare("SELECT key FROM files WHERE hash = ?1").bind(hash),
	]);
	if (kept.results[0]?.key !== key) await p.bucket.delete(key);
	return kept.results.length ? { status: 200, outcome: "stored", from: "r2" } : EMPTIED;
}

/** Beyond the month's requests by a tenth, so that a build can still fetch the files of a result it was given. */
export async function getFile(p: Project, hash: string, limit = Math.floor(p.maxRequests * 1.1)): Promise<Answer> {
	for (;;) {
		const row = await p.db
			.prepare(`SELECT requests >= ?2 AS spent, key, data
				FROM state LEFT JOIN files ON hash = ?1 AND NOT emptying`)
			.bind(hash, limit)
			.first<{ spent: number; key: string | null; data: number[] | null }>();
		if (row?.spent) return SPENT;
		if (row?.data) {
			return { status: 200, outcome: "hit", body: new Uint8Array(row.data), bytes: row.data.length, from: "d1" };
		}
		if (!row?.key) return NOT_STORED;
		const object = await p.bucket.get(row.key);
		if (object) return { status: 200, outcome: "hit", body: object.body, bytes: object.size, from: "r2" };

		// Evicted since the row was read, and perhaps sent again under another key: then
		// nothing matches here, and the next round finds the new row or none.
		const [, dropped] = await p.db.batch([
			p.db
				.prepare(`DELETE FROM results WHERE EXISTS (SELECT 1 FROM files WHERE hash = ?1 AND key = ?2)
					AND EXISTS (SELECT 1 FROM json_each(results.files) WHERE value = ?1)`)
				.bind(hash, row.key),
			p.db.prepare("DELETE FROM files WHERE hash = ?1 AND key = ?2").bind(hash, row.key),
		]);
		if (dropped.meta.changes) {
			console.error(JSON.stringify({ error: "an object with a row was not in the bucket", key: row.key }));
		}
	}
}

// Gives a result's files the result's own day, not the clock's: it may have moved on, or back.
const TOUCH_FILES = `UPDATE files SET used = (SELECT used FROM results WHERE hash = ?1)
	WHERE hash IN (SELECT value FROM results, json_each(results.files) WHERE results.hash = ?1)
	AND used < (SELECT used FROM results WHERE hash = ?1)`;

export async function putResult(p: Project, hash: string, body: Uint8Array): Promise<Answer> {
	const missing: Answer = { status: 409, outcome: "a file this result names is not stored, upload the files first" };
	let named: Set<string>;
	try {
		const { files, trees } = readResult(body);
		named = new Set([...files, ...trees]);
		named.delete(EMPTY);
		if (named.size > MAX_FILES) return MANY_FILES;
		for (const tree of new Set(trees)) {
			if (tree === EMPTY) continue;
			const file = await getFile(p, tree, p.maxRequests);
			if (file === SPENT) return SPENT;
			if (!file.body) return missing;
			if ((file.bytes ?? 0) > MAX_TREE) return LARGE_TREE;
			for (const inner of readTree(await new Response(file.body).bytes())) named.add(inner);
			named.delete(EMPTY);
			if (named.size > MAX_FILES) return MANY_FILES;
		}
	} catch (error) {
		if (error instanceof Malformed) return { status: 400, outcome: `not an ActionResult: ${error.message}` };
		throw error;
	}
	const files = JSON.stringify([...named]);
	const [stored, , after] = await p.db.batch<{ spent: number; emptying: number; full: number }>([
		p.db
			.prepare(`INSERT INTO results (hash, body, files, db, used) SELECT ?1, ?2, ?3, ?4, ${TODAY}
				FROM state WHERE NOT emptying AND NOT full AND requests < ?5
				AND (SELECT count(*) FROM files WHERE hash IN (SELECT value FROM json_each(?3))) = json_array_length(?3)
				ON CONFLICT (hash) DO UPDATE SET body = excluded.body, files = excluded.files, db = excluded.db,
				used = max(used, excluded.used)`)
			.bind(hash, body, files, body.length + files.length + ROW, p.maxRequests),
		p.db.prepare(TOUCH_FILES).bind(hash),
		p.db.prepare("SELECT requests >= ?1 AS spent, emptying, full FROM state").bind(p.maxRequests),
	]);
	if (stored.meta.changes) return { status: 200, outcome: "stored", from: "d1" };
	return refusal(only(after.results[0]), missing);
}

export async function getResult(p: Project, hash: string): Promise<Answer> {
	type Row = { spent: number; body: number[] | null; stale: number };
	const read = p.db
		.prepare(`SELECT requests >= ?2 AS spent, body, used <= ${TODAY} - ${TOUCH} AS stale
			FROM state LEFT JOIN results ON hash = ?1 AND NOT emptying`)
		.bind(hash, p.maxRequests);
	let row = await read.first<Row>();
	// The answer promises the files for a day, so it waits for a batch that midnight did not
	// split. A clock that jumps about could split every one, so the tries are counted.
	for (let tries = 0; row?.stale && !row.spent && tries < 3; tries++) {
		const batch = await p.db.batch<Row>([
			p.db.prepare(`UPDATE results SET used = ${TODAY} WHERE hash = ?1 AND used < ${TODAY}`).bind(hash),
			p.db.prepare(TOUCH_FILES).bind(hash),
			read,
		]);
		row = batch[2].results[0];
	}
	if (row?.spent) return SPENT;
	if (!row?.body || row.stale) return NOT_STORED;
	return { status: 200, outcome: "hit", body: new Uint8Array(row.body), bytes: row.body.length, from: "d1" };
}

/**
 * The hourly run: finish an emptying, count, evict, sweep. It may die anywhere, or meet another run.
 * Returns the state after it, each figure with its cap; `d1_bytes` only if the run counted.
 */
export async function maintain(p: Project): Promise<Record<string, number | null | undefined>> {
	const [, { results }] = await p.db.batch<{ now: number; today: number; emptying: number }>([
		p.db.prepare(`UPDATE state SET puts = 0, requests = 0, month = ${MONTH} WHERE month <> ${MONTH}`),
		p.db.prepare(`SELECT unixepoch() AS now, ${TODAY} AS today, emptying FROM state`),
	]);
	const { now, today, emptying } = only(results[0]);
	let deleted = 0;
	if (emptying) {
		deleted += await remove(p, Number.MAX_SAFE_INTEGER, 1);
		// swept = 0 asks for a count and a sweep below.
		await p.db
			.prepare(`UPDATE state SET emptying = 0, swept = 0 WHERE emptying
				AND NOT EXISTS (SELECT 1 FROM results) AND NOT EXISTS (SELECT 1 FROM files)`)
			.run();
	}

	const due = await p.db
		.prepare(`SELECT swept < ?1 AS sweep FROM state WHERE swept < ?1 OR full OR bytes >= ?2 * 0.9`)
		.bind(today, p.maxBytes)
		.first<{ sweep: number }>();
	let counted = due && (await count(p));
	const cut = counted?.cut ?? null;
	if (cut !== null) {
		deleted += await remove(p, cut, 0);
		counted = await count(p);
	}
	const strays = due?.sweep ? await sweep(p, now) : 0;
	const state = await p.db
		.prepare(`UPDATE state SET last_run = unixepoch(), swept = max(swept, ?1)
			RETURNING full, emptying, bytes AS r2_bytes, ?2 AS max_bytes, puts, ?3 AS max_puts,
			requests, ?4 AS max_requests`)
		.bind(due?.sweep ? today : 0, p.maxBytes, p.maxPuts, p.maxRequests)
		.first<Record<string, number>>();
	return { ...state, d1_bytes: counted?.db, max_d1_bytes: D1_CAP, cut, deleted, strays };
}

/** Corrects `bytes` and `full`. Returns what the rows cost D1, and the day up to which they must go, or null. */
async function count(p: Project): Promise<{ db: number; cut: number | null }> {
	const rows = "(SELECT used, size, db FROM files UNION ALL SELECT used, 0, db FROM results)";
	const [, { results: days }] = await p.db.batch<{ used: number; size: number; db: number; old: number }>([
		p.db
			.prepare(`UPDATE state SET (bytes, full) = (SELECT ifnull(sum(size), 0),
				ifnull(sum(size), 0) > ?1 OR ifnull(sum(db), 0) > ${D1_CAP} FROM ${rows})`)
			.bind(p.maxBytes),
		p.db.prepare(`SELECT used, sum(size) AS size, sum(db) AS db, used <= ${TODAY} - ${GRACE} AS old
			FROM ${rows} GROUP BY used ORDER BY used`),
	]);
	let size = days.reduce((sum, day) => sum + day.size, 0);
	const total = days.reduce((sum, day) => sum + day.db, 0);
	let cut: number | null = null;
	if (size <= p.maxBytes * 0.9 && total <= D1_CAP * 0.9) return { db: total, cut };
	let db = total;
	for (const day of days) {
		if (!day.old || (size <= p.maxBytes * 0.8 && db <= D1_CAP * 0.8)) break;
		size -= day.size;
		db -= day.db;
		cut = day.used;
	}
	return { db: total, cut };
}

/**
 * Deletes every row last used on day `cut` or before: results first, then files, and
 * objects after their rows. Each statement names its reason, so a run that is overtaken
 * by the start or the end of an emptying stops.
 */
async function remove(p: Project, cut: number, emptying: 0 | 1): Promise<number> {
	let deleted = 0;
	for (;;) {
		const { meta } = await p.db
			.prepare(`DELETE FROM results WHERE hash IN (SELECT hash FROM results WHERE used <= ?1 LIMIT ${PAGE})
				AND ${EMPTYING} = ?2`)
			.bind(cut, emptying)
			.run();
		deleted += meta.changes;
		if (meta.changes < PAGE) break;
	}
	for (;;) {
		const { results: rows } = await p.db
			.prepare(`DELETE FROM files WHERE hash IN (SELECT hash FROM files WHERE used <= ?1 LIMIT ${PAGE})
				AND ${EMPTYING} = ?2 AND NOT EXISTS (SELECT 1 FROM results WHERE used <= ?1) RETURNING key`)
			.bind(cut, emptying)
			.all<{ key: string | null }>();
		const keys = rows.flatMap((row) => row.key ?? []);
		if (keys.length) await p.bucket.delete(keys);
		deleted += rows.length;
		if (rows.length < PAGE) break;
	}
	return deleted;
}

/**
 * Deletes objects that no row names. One younger than a day may still be waiting for its row,
 * and one whose key putFile cannot have made is someone else's.
 */
async function sweep(p: Project, now: number): Promise<number> {
	let strays = 0;
	let cursor: string | undefined;
	do {
		const page = await p.bucket.list({ cursor });
		const ours = page.objects.filter((object) => OUR_KEY.test(object.key));
		const old = ours.filter((object) => object.uploaded.getTime() / 1000 < now - 86400);
		const { results } = await p.db
			.prepare(`SELECT j.value AS key FROM json_each(?1) AS j WHERE NOT EXISTS
				(SELECT 1 FROM files WHERE files.hash = substr(j.value, 1, 64) AND files.key = j.value)`)
			.bind(JSON.stringify(old.map((object) => object.key)))
			.all<{ key: string }>();
		if (results.length) await p.bucket.delete(results.map((row) => row.key));
		strays += results.length;
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
	return strays;
}

/** Seconds since the last finished run, and whether the month's requests are used up. */
export async function condition(p: Project): Promise<{ age: number; spent: number }> {
	const row = await p.db
		.prepare("SELECT unixepoch() - last_run AS age, requests >= ?1 AS spent FROM state")
		.bind(p.maxRequests)
		.first<{ age: number; spent: number }>();
	return only(row);
}
