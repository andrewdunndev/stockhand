import { difference, Malformed, type Result, readResult, readTree } from "./result";

/** One project's stores and caps. Nothing below ever sees another project. */
export interface Project {
	name: string;
	db: D1Database;
	bucket: R2Bucket;
	maxBytes: number;
	maxPuts: number;
	maxRequests: number;
	maxRows: number;
	/** Farm members whose results count as absent. */
	removed: string[];
}

/** One request's look at a project, by someone who may be there. */
export interface Visit extends Project {
	/** Whose day this request counts in. */
	who: string;
	/** The farm member who writes, or ''. */
	writer: string;
	maxRequestsDay?: number;
	maxRowsDay?: number;
	random: () => number;
	/** The state as this request saw it last. */
	seen?: State;
}

/** `outcome` goes to the log, and to the client when the status is not 200. */
export interface Answer {
	status: number;
	outcome: string;
	/** Something to look into, though the request was answered. */
	error?: string;
	/** Who wrote a result, and who confirmed it. */
	writer?: string;
	confirmed?: string;
	/** The upload was the first to confirm another member's result. */
	agreed?: boolean;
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
const KEEP = 90; // days that the figures of a day and a disagreement stay
const PAGE = 1000; // rows per delete; also the most keys R2 deletes in one call
export const D1_CAP = 1.5e9;
const OUR_KEY = /^[0-9a-f]{64}\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/; // what putFile names an object
const DIFFERS = "!"; // stands in `confirmed` once a member sent another result
export const SAMPLE = 1000; // what one counted request or row stands for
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
export const TODAY = "(unixepoch() / 86400)";
const MONTH = "strftime('%Y-%m', unixepoch(), 'unixepoch')";
const EMPTYING = "(SELECT emptying FROM state)";

/** A day may use a tenth of the month. */
export const perDay = (month: number) => Math.ceil(month / 10);

/** The state's one row, and which limit is reached: 0 none, 1 the project's month, 2 its day, 3 the caller's own day. */
interface State {
	spent: number;
	no_rows: number;
	no_puts: number;
	emptying: number;
	emptied: number;
	full: number;
}
/** Every statement that uses it binds `limits` as ?1. */
const STATE = `(SELECT bytes, emptying, emptied, full,
	CASE WHEN state.requests >= ?1 ->> 'requests' THEN 1
		WHEN today.requests >= ?1 ->> 'requests_day' THEN 2
		WHEN mine.requests >= ?1 ->> 'my_requests' THEN 3 ELSE 0 END AS spent,
	CASE WHEN state.rows >= ?1 ->> 'rows' THEN 1
		WHEN today.rows >= ?1 ->> 'rows_day' THEN 2
		WHEN mine.rows >= ?1 ->> 'my_rows' THEN 3 ELSE 0 END AS no_rows,
	CASE WHEN puts >= ?1 ->> 'puts' THEN 1
		WHEN state.day = ${TODAY} AND puts_today >= ?1 ->> 'puts_day' THEN 2 ELSE 0 END AS no_puts
	FROM state LEFT JOIN usage AS today ON today.who = '*' AND today.day = ${TODAY}
	LEFT JOIN usage AS mine ON mine.who = ?1 ->> 'who' AND mine.day = ${TODAY})`;
const MAY_WRITE = `EXISTS (SELECT 1 FROM ${STATE} WHERE NOT spent AND NOT no_rows)`;
const REMOVED = "(SELECT value FROM json_each(?1, '$.removed'))";
/** Who confirmed a result, or '': the word of a removed member does not count. */
const CONFIRMED = `CASE WHEN confirmed IN ${REMOVED} THEN '' ELSE confirmed END`;

/** `over` stretches the limits on requests. */
function limits(p: Visit, over = 1): string {
	const { who, writer, removed, maxRequests, maxRows, maxPuts } = p;
	const requests = (number: number) => Math.floor(number * over);
	return JSON.stringify({
		...{ who, writer, removed },
		requests: requests(maxRequests),
		requests_day: requests(perDay(maxRequests)),
		my_requests: requests(p.maxRequestsDay ?? perDay(maxRequests)),
		...{ rows: maxRows, rows_day: perDay(maxRows), my_rows: p.maxRowsDay ?? perDay(maxRows) },
		...{ puts: maxPuts, puts_day: perDay(maxPuts) },
	});
}

const NOT_STORED: Answer = { status: 404, outcome: "not stored" };
// The reasons for a 507. Each says when it ends.
const refuse = (outcome: string): Answer => ({ status: 507, outcome });
const LATER = "builds go on without the cache until";
/** In the order of `spent`, less one. */
export const SPENT = [
	`the project's requests for this month are used up, ${LATER} next month or a higher max_requests`,
	`the project's requests for today are used up, ${LATER} tomorrow (UTC) or a higher max_requests`,
	`your requests for today are used up, ${LATER} tomorrow (UTC) or a higher max_requests_day`,
].map(refuse);
/** In the order of `no_rows`, less one. */
const NO_ROWS = [
	"the project's database writes for this month are used up, until next month or a higher max_rows",
	"the project's database writes for today are used up, until tomorrow (UTC) or a higher max_rows",
	"your database writes for today are used up, until tomorrow (UTC) or a higher max_rows_day",
].map(refuse);
const STALE = NO_ROWS.map(({ outcome }) =>
	refuse(`the result is stored, but the cache cannot write down that its files are in use: ${outcome}`),
);
const NO_PUTS = [
	"the project's large uploads for this month are used up, until next month or a higher max_puts",
	"the project's large uploads for today are used up, until tomorrow (UTC) or a higher max_puts",
].map(refuse);
const EMPTIED = refuse("the cache is being emptied, it takes files again when an hourly run has finished that");
const FULL = refuse(`the cache is full, it takes files again when an hourly run finds enough unused for ${GRACE} days`);
const NO_ROOM = refuse(
	`the file does not fit under max_bytes, raise it or wait: near that limit an hourly run drops what is unused for ${GRACE} days`,
);

/** Why a batch stored nothing, from the state it read itself: a later look may find another. */
function refusal(state: State, otherwise: Answer): Answer {
	if (state.spent) return SPENT[state.spent - 1];
	if (state.emptying) return EMPTIED;
	if (state.full) return FULL;
	return state.no_rows ? NO_ROWS[state.no_rows - 1] : otherwise;
}

export async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
	return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex();
}

/** The one row of `state`. */
function only<T>(row: T | null | undefined): T {
	if (!row) throw new Error("the state table has no row, run INSERT INTO state DEFAULT VALUES");
	return row;
}

function look<T extends State>(p: Visit, result: D1Result<unknown>): T {
	const state = only(result.results[0] as T | undefined);
	p.seen = state;
	return state;
}

/** Changes when results that were served may have gone: with `removed`, and at both ends of an emptying. */
export async function epoch(p: Visit): Promise<string> {
	const { emptying, emptied } =
		p.seen ??
		only(await p.db.prepare("SELECT emptying, emptied FROM state").first<Pick<State, "emptying" | "emptied">>());
	const text = JSON.stringify([p.removed.toSorted(), emptying, emptied]);
	return (await sha256(new TextEncoder().encode(text))).slice(0, 16);
}

type Counts = Partial<Record<"requests" | "rows" | "gets" | "hits" | "refused" | "agreed", number>>;

/** Adds to the month and to the day. A request is served though it cannot be counted. */
export async function count(p: Visit, add: Counts): Promise<void> {
	const { requests = 0, rows = 0, gets = 0, hits = 0, refused = 0, agreed = 0 } = add;
	try {
		await p.db.batch([
			p.db
				.prepare(`UPDATE state SET requests = requests + ?1, rows = rows + ?2, gets = gets + ?3,
					hits = hits + ?4, refused = refused + ?5, agreed = agreed + ?6`)
				.bind(requests, rows, gets, hits, refused, agreed),
			p.db
				.prepare(`INSERT INTO usage (who, day, requests, rows) SELECT value, ${TODAY}, ?2, ?3 FROM json_each(?1)
					WHERE true ON CONFLICT DO UPDATE SET requests = requests + excluded.requests, rows = rows + excluded.rows`)
				.bind(JSON.stringify(["*", p.who]), requests, rows),
		]);
	} catch (error) {
		console.error(JSON.stringify({ project: p.name, kind: "count", error: String(error) }));
	}
}

/**
 * Counts the rows that a client's batch wrote. About one batch in 1,000 rows is counted, as 1,000, so that
 * counting costs little; a batch of more is always counted, as it is.
 */
async function countRows(p: Visit, batch: D1Result[]): Promise<void> {
	const rows = batch.reduce((sum, { meta }) => sum + meta.rows_written, 0);
	if (p.random() * SAMPLE < rows) await count(p, { rows: Math.max(rows, SAMPLE) });
}

export async function putFile(p: Visit, hash: string, size: number, body: ReadableStream | null): Promise<Answer> {
	const small = size <= SMALL ? new Uint8Array(await new Response(body).arrayBuffer()) : null;
	const mismatch: Answer = { status: 400, outcome: "the bytes do not have the SHA-256 in the path" };
	if (small && (await sha256(small)) !== hash) return mismatch;

	const batch = await p.db.batch([
		p.db.prepare(`SELECT 1 FROM files WHERE hash = ?1 AND used > ${TODAY} - ${TOUCH}`).bind(hash),
		p.db
			.prepare(`UPDATE files SET used = ${TODAY} WHERE hash = ?2 AND used <= ${TODAY} - ${TOUCH}
				AND EXISTS (SELECT 1 FROM ${STATE} WHERE NOT emptying AND NOT spent AND NOT no_rows)`)
			.bind(limits(p), hash),
		small
			? p.db
					.prepare(`INSERT INTO files (hash, data, size, db, used, writer)
						SELECT ?2, ?3, 0, ?4, ${TODAY}, ?1 ->> 'writer' FROM ${STATE}
						WHERE NOT emptying AND NOT full AND NOT spent AND NOT no_rows ON CONFLICT DO NOTHING`)
					.bind(limits(p), hash, small, small.length + ROW)
			: p.db
					.prepare(`UPDATE state SET puts = puts + 1, bytes = bytes + ?3, objects = objects + 1,
						puts_today = iif(day = ${TODAY}, puts_today, 0) + 1, day = ${TODAY}
						WHERE EXISTS (SELECT 1 FROM ${STATE} WHERE NOT emptying AND NOT full AND NOT spent
							AND NOT no_rows AND NOT no_puts AND bytes + ?3 <= ?4)
						AND NOT EXISTS (SELECT 1 FROM files WHERE hash = ?2)`)
					.bind(limits(p), hash, size, p.maxBytes),
		p.db
			.prepare(`SELECT *, NOT emptying AND EXISTS (SELECT 1 FROM files WHERE hash = ?2) AS known FROM ${STATE}`)
			.bind(limits(p), hash),
	]);
	await countRows(p, batch);
	const [fresh, touched, added, after] = batch;
	const state = look<State & { known: number }>(p, after);
	if (state.spent) return SPENT[state.spent - 1];
	if (state.known) {
		if (!small) await body?.pipeTo(new WritableStream());
		if (small && added.meta.changes) return { status: 200, outcome: "stored", from: "d1" };
		if (fresh.results.length || touched.meta.changes) return { status: 200, outcome: "known", from: "d1" };
		// It may be evicted within the hour, so the client must not count on it.
		return NO_ROWS[(state.no_rows || 2) - 1];
	}
	if (small || !added.meta.changes) {
		return refusal(state, state.no_puts ? NO_PUTS[state.no_puts - 1] : NO_ROOM);
	}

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
	const end = await p.db.batch([
		p.db
			.prepare(`INSERT INTO files (hash, key, size, db, used, writer)
				SELECT ?2, ?3, ?4, ${ROW}, ${TODAY}, ?1 ->> 'writer' FROM ${STATE}
				WHERE NOT emptying AND NOT no_rows ON CONFLICT DO NOTHING`)
			.bind(limits(p), hash, key, size),
		p.db.prepare("SELECT key FROM files WHERE hash = ?1").bind(hash),
		p.db.prepare(`SELECT * FROM ${STATE}`).bind(limits(p)),
	]);
	await countRows(p, end);
	const kept = end[1].results[0] as { key: string } | undefined;
	if (kept?.key !== key) await p.bucket.delete(key);
	const { no_rows } = look(p, end[2]);
	if (kept) return { status: 200, outcome: "stored", from: "r2" };
	return no_rows ? NO_ROWS[no_rows - 1] : EMPTIED;
}

/** Beyond the limits on requests by a tenth, so that a build can still fetch the files of a result it was given. */
export async function getFile(p: Visit, hash: string): Promise<Answer> {
	for (;;) {
		const row = look<State & { key: string | null; data: number[] | null }>(
			p,
			await p.db
				.prepare(`SELECT now.*, key, data FROM ${STATE} AS now LEFT JOIN files ON hash = ?2 AND NOT emptying`)
				.bind(limits(p, 1.1), hash)
				.all(),
		);
		if (row.spent) return SPENT[row.spent - 1];
		if (row.data) {
			return { status: 200, outcome: "hit", body: new Uint8Array(row.data), bytes: row.data.length, from: "d1" };
		}
		if (!row.key) return NOT_STORED;
		const object = await p.bucket.get(row.key);
		if (object) return { status: 200, outcome: "hit", body: object.body, bytes: object.size, from: "r2" };

		// Evicted since the row was read, and perhaps sent again under another key: then
		// nothing matches here, and the next round finds the new row or none.
		const batch = await p.db.batch([
			p.db
				.prepare(`DELETE FROM results WHERE EXISTS (SELECT 1 FROM files WHERE hash = ?2 AND key = ?3)
					AND EXISTS (SELECT 1 FROM json_each(results.files) WHERE value = ?2) AND ${MAY_WRITE}`)
				.bind(limits(p, 1.1), hash, row.key),
			// The limit may be reached for one statement and not for the other: midnight.
			p.db
				.prepare(`DELETE FROM files WHERE hash = ?2 AND key = ?3 AND ${MAY_WRITE}
					AND NOT EXISTS (SELECT 1 FROM results, json_each(results.files) WHERE value = ?2)`)
				.bind(limits(p, 1.1), hash, row.key),
			p.db.prepare("SELECT 1 FROM files WHERE hash = ?1 AND key = ?2").bind(hash, row.key),
		]);
		await countRows(p, batch);
		if (batch[1].meta.changes) {
			console.error(JSON.stringify({ error: "an object with a row was not in the bucket", key: row.key }));
		}
		if (batch[2].results.length) return NOT_STORED;
	}
}

const TOUCH_RESULT = `UPDATE results SET used = ${TODAY} WHERE hash = ?2 AND used < ${TODAY} AND ${MAY_WRITE}`;
// Gives a result's files the result's own day, not the clock's: it may have moved on, or back.
// Needs no limit of its own: if the statement before it wrote nothing, no file is behind its result.
const TOUCH_FILES = `UPDATE files SET used = (SELECT used FROM results WHERE hash = ?1)
	WHERE hash IN (SELECT value FROM results, json_each(results.files) WHERE results.hash = ?1)
	AND used < (SELECT used FROM results WHERE hash = ?1)`;

type Stored = State & { body: number[] | null; writer: string; confirmed: string; stale: number };

/** The state and the stored result, touched together with its files if today's first use may be written down. */
async function use(p: Visit, hash: string): Promise<Stored> {
	const read = p.db
		.prepare(`SELECT now.*, body, writer, ${CONFIRMED} AS confirmed, used <= ${TODAY} - ${TOUCH} AS stale FROM ${STATE} AS now
			LEFT JOIN results ON hash = ?2 AND NOT emptying AND writer NOT IN ${REMOVED}`)
		.bind(limits(p), hash);
	let row = look<Stored>(p, await read.all());
	// The answer promises the files for a day, so it waits for a batch that midnight did not
	// split. A clock that jumps about could split every one, so the tries are counted.
	for (let tries = 0; row.stale && !row.spent && !row.no_rows && tries < 3; tries++) {
		const batch = await p.db.batch([
			p.db.prepare(TOUCH_RESULT).bind(limits(p), hash),
			p.db.prepare(TOUCH_FILES).bind(hash),
			read,
		]);
		await countRows(p, batch);
		row = look<Stored>(p, batch[2]);
	}
	return row;
}

/** The first result for a key stays. A later one is compared with it, if another farm member wrote it. */
export async function putResult(p: Visit, hash: string, body: Uint8Array): Promise<Answer> {
	const missing: Answer = { status: 409, outcome: "a file this result names is not stored, upload the files first" };
	let result: Result;
	let named: Set<string>;
	try {
		result = readResult(body);
		const { files, trees } = result;
		named = new Set([...files, ...trees]);
		named.delete(EMPTY);
		if (named.size > MAX_FILES) return MANY_FILES;

		const stored = await use(p, hash);
		if (stored.spent) return SPENT[stored.spent - 1];
		if (stored.stale) return STALE[(stored.no_rows || 2) - 1];
		if (stored.body) return await compare(p, hash, stored, result);

		for (const tree of new Set(trees)) {
			if (tree === EMPTY) continue;
			const file = await getFile(p, tree);
			if (file.status === 507) return file;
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
	const shape = await sha256(new TextEncoder().encode(JSON.stringify(result.paths)));
	const batch = await p.db.batch([
		p.db
			.prepare(`INSERT INTO results (hash, body, files, db, used, writer, shape)
				SELECT ?2, ?3, ?4, ?5, ${TODAY}, ?1 ->> 'writer', ?6 FROM ${STATE}
				WHERE NOT emptying AND NOT full AND NOT spent AND NOT no_rows
				AND (SELECT count(*) FROM files WHERE hash IN (SELECT value FROM json_each(?4))) = json_array_length(?4)
				ON CONFLICT (hash) DO UPDATE SET body = excluded.body, files = excluded.files, db = excluded.db,
				used = max(used, excluded.used), writer = excluded.writer, confirmed = '', shape = excluded.shape
				WHERE results.writer IN ${REMOVED}`)
			.bind(limits(p), hash, body, files, body.length + files.length + ROW, shape),
		p.db.prepare(TOUCH_FILES).bind(hash),
		p.db
			.prepare(`SELECT *, EXISTS (SELECT 1 FROM results WHERE hash = ?2 AND writer NOT IN ${REMOVED}) AS known
				FROM ${STATE}`)
			.bind(limits(p), hash),
	]);
	await countRows(p, batch);
	const state = look<State & { known: number }>(p, batch[2]);
	if (batch[0].meta.changes) return { status: 200, outcome: "stored", from: "d1", ...by(p.writer) };
	// Someone else was first by a moment.
	if (state.known && !state.emptying) return putResult(p, hash, body);
	return refusal(state, missing);
}

const by = (writer: string, confirmed = "") => ({
	writer: writer || undefined,
	confirmed: confirmed || undefined,
});

/** Notes whether `later` agrees with a result that another member stored and nobody has confirmed. */
async function compare(p: Visit, hash: string, stored: Stored, later: Result): Promise<Answer> {
	const { writer, confirmed } = stored;
	const known: Answer = { status: 200, outcome: "known", from: "d1", ...by(writer, confirmed) };
	if (!p.writer || !writer || p.writer === writer || (confirmed && confirmed !== DIFFERS)) return known;
	const body = new Uint8Array(stored.body ?? []);
	const differs = difference(readResult(body), later);
	if (!differs && confirmed) return known;
	const verdict = differs ? DIFFERS : p.writer;
	// It names the body that was compared: the row may have gone since, and another come.
	const batch = await p.db.batch([
		p.db
			.prepare(`UPDATE results SET confirmed = ?4 WHERE hash = ?2 AND body = ?3 AND ${CONFIRMED} = '' AND ${MAY_WRITE}`)
			.bind(limits(p), hash, body, verdict),
		p.db
			.prepare(`INSERT INTO disagreements (hash, writer, first_writer, shape, differs, day)
				SELECT hash, ?1 ->> 'writer', writer, shape, ?4, ${TODAY} FROM results
				WHERE hash = ?2 AND body = ?3 AND ?4 IS NOT NULL AND ${MAY_WRITE} ON CONFLICT DO NOTHING`)
			.bind(limits(p), hash, body, differs),
	]);
	await countRows(p, batch);
	if (differs) {
		const error = `${p.writer} sent another result than ${writer} stored, the table disagreements says what differs`;
		return { ...known, confirmed: DIFFERS, error };
	}
	return batch[0].meta.changes ? { ...known, confirmed: verdict, agreed: true } : known;
}

export async function getResult(p: Visit, hash: string): Promise<Answer> {
	const { spent, no_rows, stale, body, writer, confirmed } = await use(p, hash);
	if (spent) return SPENT[spent - 1];
	if (stale && no_rows) return STALE[no_rows - 1];
	if (!body || stale) return NOT_STORED;
	return {
		...{ status: 200, outcome: "hit", from: "d1", ...by(writer, confirmed) },
		...{ body: new Uint8Array(body), bytes: body.length },
	};
}

/**
 * The hourly run: finish an emptying, count, evict, sweep. It may die anywhere, or meet another run.
 * Returns the state after it, each figure with its cap; `d1_bytes` only if the run counted.
 */
export async function maintain(p: Project): Promise<Record<string, number | null | undefined>> {
	const [, { results }] = await p.db.batch<{ now: number; today: number; emptying: number }>([
		p.db.prepare(`UPDATE state SET puts = 0, requests = 0, rows = 0, gets = 0, hits = 0, refused = 0,
			agreed = 0, month = ${MONTH} WHERE month <> ${MONTH}`),
		p.db.prepare(`SELECT unixepoch() AS now, ${TODAY} AS today, emptying FROM state`),
	]);
	const { now, today, emptying } = only(results[0]);
	let deleted = 0;
	if (emptying) {
		deleted += await remove(p, Number.MAX_SAFE_INTEGER, 1);
		// swept = 0 asks for a count and a sweep below.
		await p.db
			.prepare(`UPDATE state SET emptying = 0, swept = 0, emptied = emptied + 1 WHERE emptying
				AND NOT EXISTS (SELECT 1 FROM results) AND NOT EXISTS (SELECT 1 FROM files)`)
			.run();
	}

	deleted += await removeWriters(p);

	const due = await p.db
		.prepare(`SELECT swept < ?1 AS sweep FROM state WHERE swept < ?1 OR full OR bytes >= ?2 * 0.9`)
		.bind(today, p.maxBytes)
		.first<{ sweep: number }>();
	let counted = due && (await measure(p));
	const cut = counted?.cut ?? null;
	if (cut !== null) {
		deleted += await remove(p, cut, 0);
		counted = await measure(p);
	}
	const strays = due?.sweep ? await sweep(p, now) : 0;
	if (due?.sweep) {
		const old = `day < ${TODAY} - ${KEEP}`;
		await p.db.batch([
			p.db.prepare(`DELETE FROM usage WHERE ${old}`),
			p.db.prepare(`DELETE FROM disagreements WHERE ${old}`),
		]);
	}
	const state = await p.db
		.prepare(`UPDATE state SET last_run = unixepoch(), swept = max(swept, ?1)
			RETURNING full, emptying, bytes AS r2_bytes, ?2 AS max_bytes, puts, ?3 AS max_puts,
			requests, ?4 AS max_requests, rows, ?5 AS max_rows`)
		.bind(due?.sweep ? today : 0, p.maxBytes, p.maxPuts, p.maxRequests, p.maxRows)
		.first<Record<string, number>>();
	return { ...state, d1_bytes: counted?.db, max_d1_bytes: D1_CAP, cut, deleted, strays };
}

/** Corrects `bytes`, `objects` and `full`. Returns what the rows cost D1, and the day up to which they must go, or null. */
async function measure(p: Project): Promise<{ db: number; cut: number | null }> {
	const rows = "(SELECT used, size, db FROM files UNION ALL SELECT used, 0, db FROM results)";
	const [, { results: days }] = await p.db.batch<{ used: number; size: number; db: number; old: number }>([
		p.db
			.prepare(`UPDATE state SET (bytes, objects, full) = (SELECT ifnull(sum(size), 0), ifnull(sum(size > 0), 0),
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

/** Deletes the results of members in `removed`. Their files go when they are unused. */
async function removeWriters(p: Project): Promise<number> {
	let deleted = 0;
	for (let page = p.removed.length ? PAGE : 0; page === PAGE; deleted += page) {
		const { meta } = await p.db
			.prepare(`DELETE FROM results WHERE hash IN (SELECT hash FROM results WHERE writer IN ${REMOVED} LIMIT ${PAGE})`)
			.bind(JSON.stringify({ removed: p.removed }))
			.run();
		page = meta.changes;
	}
	return deleted;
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

/** Seconds since the last finished run, and whether the month's requests or rows are used up. */
export async function condition(p: Project): Promise<{ age: number; spent: number }> {
	const row = await p.db
		.prepare("SELECT unixepoch() - last_run AS age, requests >= ?1 OR rows >= ?2 AS spent FROM state")
		.bind(p.maxRequests, p.maxRows)
		.first<{ age: number; spent: number }>();
	return only(row);
}
