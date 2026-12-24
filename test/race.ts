// A simulated few months of two projects under one seed: the shipped code, the real SQL
// on a local D1, a bucket in memory, and a scheduler that may switch tasks before
// every call to either. Tasks stall for days, die, and see calls fail.
import { env as testEnv } from "cloudflare:workers";
import type * as App from "../src/app";
import { sha256 } from "../src/cache";
import type { Identify } from "../src/identity";
import { actionResult, tree } from "./messages";

const HOUR = 3600;
const DAY = 24 * HOUR;
const NAMES = ["one", "two"] as const;
/** Someone else's object, in every bucket from the start. */
const FOREIGN = "backups/2026.tar";

type Statement = { sql: string; args: unknown[] };
type Reply = { status: number; bytes: Uint8Array<ArrayBuffer> };

interface Task {
	resume?: () => void;
	paused: () => void;
	slow: boolean;
	faulted: boolean;
	/** Its last request met a limit on requests with a tenth on top. */
	over: boolean;
	/** When this task's request stored an object that may still wait for its row. */
	stored?: number;
}

interface Store {
	name: string;
	db: D1Database;
	bucket: Map<string, { bytes: Uint8Array<ArrayBuffer>; uploaded: number }>;
	files: Map<string, Uint8Array<ArrayBuffer>>;
	hashes: string[];
	trees: Map<string, string[]>;
	actions: string[];
	/** What each result body names. */
	bodies: Map<string, string[]>;
	/** Files of served results, and until when they must stay. */
	promised: Map<string, number>;
	/** Goes up when an emptying ends every promise. */
	epoch: number;
	/** Every row's day of last use, as of the last call. */
	used: Map<string, number>;
	/** Every result's writer and content, as of the last call. */
	results: Map<string, { writer: string; body: string }>;
	emptying: boolean;
	/** What is used, as of the last call: `usage` by who and day. */
	state: { requests: number; rows: number };
	usage: Map<string, { requests: number; rows: number }>;
	limits: { max_requests: number; max_rows: number; max_puts: number };
	/** Now, and at any time in this seed. */
	removed: string[];
	everRemoved: Set<string>;
}

/** The farm. Bob has less of a day than the project. */
const MEMBERS = ["ann", "bob"];
const BOBS_DAY = 4000;
const TALLIES = /^(UPDATE state SET requests = |INSERT INTO usage )/;

async function createStore(name: string): Promise<Store> {
	const db = (testEnv as unknown as Record<string, D1Database>)[`RACE_DB_${name.toUpperCase()}`];
	await db.exec("CREATE TABLE IF NOT EXISTS clock (now INTEGER NOT NULL)");
	const files = new Map<string, Uint8Array<ArrayBuffer>>();
	for (let i = 0; i < 28; i++) {
		// Two in three are too large for a row.
		const bytes = new TextEncoder().encode(`${name} ${i} `.padEnd(i % 3 ? 16_500 : 60, "x"));
		files.set(await sha256(bytes), bytes);
	}
	const plain = [...files.keys()];
	const trees = new Map<string, string[]>();
	for (let i = 0; i < 4; i++) {
		const inner = plain.slice(i * 3, i * 3 + 3);
		const bytes = tree(inner, "n".repeat(i % 2 ? 17_000 : 5));
		const hash = await sha256(bytes);
		files.set(hash, bytes);
		trees.set(hash, inner);
	}
	const actions: string[] = [];
	for (let i = 0; i < 10; i++) actions.push(await sha256(new TextEncoder().encode(`${name} action ${i}`)));
	return {
		...{ name, db, files, hashes: plain, trees, actions, epoch: 0, emptying: false, removed: [] },
		...{ bucket: new Map(), bodies: new Map(), promised: new Map(), used: new Map(), results: new Map() },
		...{ state: { requests: 0, rows: 0 }, usage: new Map(), everRemoved: new Set() },
		limits: { max_requests: 0, max_rows: 0, max_puts: 0 },
	};
}
let stores: Promise<Store[]> | undefined;

/** Runs one seed. Returns the first broken promise, or null. */
export async function race(app: typeof App, seed: number, steps: number): Promise<string | null> {
	stores ??= Promise.all(NAMES.map(createStore));
	const all = await stores;
	let state = seed * 0x9e3779b9;
	const random = () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
	};
	const chance = (p: number) => random() < p;
	const below = (n: number) => Math.floor(random() * n);
	const pick = <T>(list: readonly T[]) => list[below(list.length)];

	let now = Date.UTC(2027, 0, 20) / 1000;
	let latest = now; // the clock may be set back
	let calm = false;
	let failure: string | null = null;
	const fail = (why: string) => {
		failure ??= `${why} (seed ${seed}, ${new Date(now * 1000).toISOString()})`;
	};
	const tasks = new Set<Task>();
	let running: Task | undefined;

	/** No upload waits a day for its row: a Worker is long dead by then. Everything else may. */
	const advance = (to: number) => {
		for (const task of tasks) if (task.stored !== undefined && to - task.stored > 20 * HOUR) tasks.delete(task);
		now = to;
		latest = Math.max(latest, now);
	};

	/** Every call to a store: wait to be scheduled, then perhaps fail, before or after the deed. */
	async function call<T>(task: Task, store: Store, deed: () => Promise<T>): Promise<T> {
		await new Promise<void>((resume) => {
			task.resume = resume;
			task.paused();
		});
		const fault = !calm && chance(0.01) ? pick(["before", "after"]) : null;
		task.faulted ||= fault !== null;
		if (fault === "before") throw new Error("injected");
		const result = await deed();
		await check(store);
		if (fault === "after") throw new Error("injected");
		return result;
	}

	/** Whether `who` has used up the month, the project's day or their own, on requests or rows, at any of `times`. */
	function isOver(store: Store, column: "requests" | "rows", who: string, times: number[], factor = 1): boolean {
		const month = store.limits[`max_${column}`];
		const day = (name: string, time: number) => store.usage.get(`${name} ${Math.floor(time / DAY)}`)?.[column] ?? 0;
		return (
			store.state[column] >= Math.floor(month * factor) ||
			times.some((time) => day("*", time) >= Math.floor((month / 10) * factor)) ||
			(who === "bob" && times.some((time) => day(who, time) >= Math.floor(BOBS_DAY * factor)))
		);
	}

	/** Runs statements as one batch of the real D1, moving its clock between them. A client's comes with who it is. */
	async function batch(store: Store, statements: Statement[], task?: Task, who?: string): Promise<D1Result[]> {
		const times = statements.map(() => now);
		if (statements.length > 1 && !calm && chance(0.05)) {
			const midnight = (Math.floor(now / DAY) + 1) * DAY;
			// Midnight passes before statement `falls`; now and then the clock is then set back.
			const falls = below(statements.length);
			const back = chance(0.3) ? falls + 1 : statements.length;
			times.forEach((_, i) => {
				times[i] = i >= falls && i < back ? midnight + 1 : midnight - 1;
			});
			advance(Math.max(...times));
			now = times[times.length - 1];
		}
		const real = statements.flatMap(({ sql, args }, i) => {
			if (/'now'|current_|unixepoch\([^)]/i.test(sql)) throw new Error(`a clock the test does not control: ${sql}`);
			const statement = store.db.prepare(sql.replaceAll("unixepoch()", "(SELECT now FROM clock)"));
			return [
				store.db.prepare("UPDATE clock SET now = ?1").bind(times[i]),
				args.length ? statement.bind(...args) : statement,
			];
		});
		const results = (await store.db.batch(real)).filter((_, i) => i % 2 === 1);
		if (task && who) {
			task.over ||= isOver(store, "requests", who, times, 1.1);
			for (const [i, { meta }] of results.entries()) {
				if (!meta.changes || TALLIES.test(statements[i].sql)) continue;
				// A touch of files follows its result, whose own time decided.
				if (/^UPDATE files SET (?!.*hash = \?2)/s.test(statements[i].sql)) continue;
				const { sql } = statements[i];
				if (isOver(store, "rows", who, [times[i]])) fail(`a client wrote past the limit on rows: ${sql}`);
				// An object that is there already may still get its row.
				if (sql.startsWith("INSERT INTO files (hash, key")) continue;
				const factor = sql.startsWith("DELETE") ? 1.1 : 1;
				if (isOver(store, "requests", who, [times[i]], factor)) fail(`a client wrote past the requests: ${sql}`);
			}
		}
		return results;
	}

	async function check(store: Store): Promise<void> {
		const [broken, files, results, state, usage] = await store.db.batch<Record<string, unknown>>([
			store.db.prepare(`SELECT 1 FROM results r, json_each(r.files) j LEFT JOIN files f ON f.hash = j.value
				WHERE f.hash IS NULL OR f.used < r.used LIMIT 1`),
			store.db.prepare("SELECT hash, key, used FROM files"),
			store.db.prepare("SELECT hash, used, writer, hex(body) AS body FROM results"),
			store.db.prepare("SELECT * FROM state"),
			store.db.prepare("SELECT * FROM usage"),
		]);
		if (broken.results.length) fail("a result names a file that is gone or older than itself");
		const present = new Map([...files.results, ...results.results].map((row) => [String(row.hash), Number(row.used)]));
		if (store.emptying) {
			for (const hash of present.keys()) if (!store.used.has(hash)) fail("something was stored during an emptying");
		} else {
			const young = Math.floor(latest / DAY) - 1;
			for (const [hash, used] of store.used) {
				if (store.everRemoved.has(store.results.get(hash)?.writer ?? "")) continue;
				if (used >= young && !present.has(hash)) fail("a row went within 2 days of its last use");
			}
		}
		store.used = present;
		const after = new Map(results.results.map((row) => [String(row.hash), row as { writer: string; body: string }]));
		for (const [hash, { writer, body }] of store.results) {
			const other = after.get(hash);
			if (other && other.body !== body && !store.everRemoved.has(writer)) fail("a later result replaced the first");
		}
		store.results = after;
		store.emptying = Boolean(state.results[0].emptying);
		store.state = state.results[0] as Store["state"];
		store.usage = new Map(usage.results.map((row) => [`${row.who} ${row.day}`, row as Store["state"]]));
		const { puts, puts_today, objects } = state.results[0] as Record<string, number>;
		if (puts > store.limits.max_puts) fail("more large uploads than a month allows");
		if (puts_today > store.limits.max_puts / 10) fail("more large uploads than a day allows");
		if (objects < 0) fail("fewer than no objects");
		if (store.emptying) {
			store.promised.clear();
			store.epoch++;
		}
		for (const { hash, key } of files.results) {
			if (key && !store.bucket.has(String(key))) fail("a row has no object");
			if (!store.files.has(String(hash))) fail("a file crossed from another project");
		}
		for (const [hash, until] of store.promised) {
			if (until < now) store.promised.delete(hash);
			else if (!present.has(hash)) fail("a file of a result served within a day is gone");
		}
	}

	function database(task: Task, store: Store, who?: string): D1Database {
		const run = (statements: Statement[]) => call(task, store, () => batch(store, statements, task, who));
		const prepare = (sql: string, args: unknown[] = []) => {
			const one = async () => (await run([{ sql, args }]))[0];
			const first = async () => (await one()).results[0] ?? null;
			return { sql, args, bind: (...args: unknown[]) => prepare(sql, args), run: one, all: one, first };
		};
		return { prepare: (sql: string) => prepare(sql), batch: run } as unknown as D1Database;
	}

	function bucket(task: Task, store: Store): R2Bucket {
		const objects = store.bucket;
		return {
			put: (key: string, body: ReadableStream, { sha256: expected }: { sha256: string }) =>
				call(task, store, async () => {
					const bytes = new Uint8Array(await new Response(body).arrayBuffer());
					if ((await sha256(bytes)) !== expected) throw new Error("put: wrong checksum (10037)");
					objects.set(key, { bytes, uploaded: now });
					task.stored = now;
				}),
			get: (key: string) => {
				// Between a row and its object there is time for an eviction and a new upload.
				task.slow ||= chance(0.5);
				return call(task, store, async () => {
					const object = objects.get(key);
					return object ? { body: new Response(object.bytes).body, size: object.bytes.length } : null;
				});
			},
			delete: (keys: string | string[]) =>
				call(task, store, async () => {
					for (const key of [keys].flat()) objects.delete(key);
				}),
			list: ({ cursor = "" }: { cursor?: string }) =>
				call(task, store, async () => {
					const keys = [...objects.keys()].filter((key) => key > cursor).sort();
					const page = keys.slice(0, 7).map((key) => ({
						key,
						uploaded: new Date((objects.get(key)?.uploaded ?? 0) * 1000),
					}));
					return { objects: page, truncated: keys.length > 7, cursor: page.at(-1)?.key };
				}),
		} as unknown as R2Bucket;
	}

	/** For the timer, or for the request of a client `who`. */
	function bindings(task: Task, who?: string): App.Env {
		return Object.fromEntries(
			all.flatMap((store) => {
				const name = store.name.toUpperCase();
				return [
					[`PROJECT_${name}`, { max_bytes: 150_000, ...store.limits, removed: [...store.removed] }],
					[`DB_${name}`, database(task, store, who)],
					[`BUCKET_${name}`, bucket(task, store)],
				];
			}),
		);
	}

	async function send(task: Task, store: Store, path: string, body?: Uint8Array<ArrayBuffer>): Promise<Reply> {
		const request = new Request(`https://cache.test/${store.name}/${path}`, {
			method: body ? "PUT" : "GET",
			body,
			headers: body && { "Content-Length": String(body.length) },
		});
		const ctx = { waitUntil() {} } as unknown as ExecutionContext;
		const removed = [...store.removed];
		// Some write without a farm, as before there was one.
		const who = pick(["ci", ...MEMBERS].filter((name) => !removed.includes(name)));
		const identify: Identify = async () => ({
			...{ name: "test", access: "write", who, writer: who === "ci" ? "" : who },
			...(who === "bob" && { maxRequestsDay: BOBS_DAY, maxRowsDay: BOBS_DAY }),
		});
		task.over = false;
		const response = await app.serve(request, bindings(task, who), ctx, identify, () =>
			!calm && chance(0.5) ? 0.0001 : 1,
		);
		const writer = response.headers.get("X-Stockhand-Writer") ?? "";
		if (removed.includes(writer)) fail("a result of a removed member was served or kept");
		const bytes = new Uint8Array(await response.arrayBuffer());
		task.stored = undefined;
		if (response.status === 503 ? !task.faulted : ![200, 404, 409, 507].includes(response.status)) {
			fail(`${request.method} ${path.slice(0, 3)} answered ${response.status}: ${new TextDecoder().decode(bytes)}`);
		}
		return { status: response.status, bytes };
	}

	/** An action was run: its files go up, then its result. Now and then a client forgets a file. */
	async function build(task: Task, store: Store): Promise<void> {
		const [start, epoch] = [now, store.epoch];
		const files = Array.from({ length: 1 + below(3) }, () => pick(store.hashes));
		const trees = chance(0.4) ? [pick([...store.trees.keys()])] : [];
		const needed = [...new Set([...files, ...trees, ...trees.flatMap((hash) => store.trees.get(hash) ?? [])])];
		let complete = true;
		for (const hash of needed.sort(() => random() - 0.5)) {
			const sent = !chance(0.05) && (await send(task, store, `cas/${hash}`, store.files.get(hash))).status === 200;
			complete &&= sent;
		}
		const body = actionResult(files, trees, String(random()));
		store.bodies.set(body.toBase64(), needed);
		const action = pick(store.actions);
		const { status } = await send(task, store, `ac/${action}`, body);
		const sound = !task.faulted && epoch === store.epoch && now - start < DAY && !store.everRemoved.size;
		// The clock may be set back by 2 seconds.
		if (status === 200 && sound && !((store.used.get(action) ?? 0) >= Math.floor((start - 2) / DAY))) {
			fail("a result was taken or kept, and is not marked as used");
		}
		if (status === 409 && complete && !task.faulted && epoch === store.epoch && now - start < DAY) {
			fail("a result was refused though all its files were sent within a day");
		}
	}

	/** A build that hits: the result, then its files, soon or much later. */
	async function read(task: Task, store: Store): Promise<void> {
		// From before the request: counting it may take long after the result was read.
		const [until, epoch] = [now + DAY, store.epoch];
		const result = await send(task, store, `ac/${pick(store.actions)}`);
		if (result.status !== 200) return;
		const files = store.bodies.get(result.bytes.toBase64());
		if (!files) return fail("a result came back changed");
		if (epoch !== store.epoch) return;
		for (const hash of files) store.promised.set(hash, until);
		for (const hash of files) {
			task.faulted = false;
			const { status } = await fetchFile(task, store, hash);
			// A tenth above the limit, files are refused too, but they must still be there.
			if (status === 507 && task.over) continue;
			if (status !== 200 && !task.faulted && now < until && epoch === store.epoch) {
				fail(`a file of a result served within a day answered ${status}`);
			}
		}
	}

	async function fetchFile(task: Task, store: Store, hash: string): Promise<Reply> {
		const file = await send(task, store, `cas/${hash}`);
		if (file.status === 200 && (await sha256(file.bytes)) !== hash) fail("a file came back changed");
		return file;
	}

	/** A download of a file that eviction would take next. */
	async function fetchCold(task: Task, store: Store): Promise<void> {
		const [coldest] = [...store.used]
			.filter(([hash]) => store.files.has(hash))
			.sort((a, b) => a[1] - b[1] || random() - 0.5);
		if (coldest) await fetchFile(task, store, coldest[0]);
	}

	async function trespass(task: Task, store: Store): Promise<void> {
		const other = pick(all.filter((one) => one !== store));
		const path = chance(0.5) ? `cas/${pick(other.hashes)}` : `ac/${pick(other.actions)}`;
		if ((await send(task, store, path)).status === 200) fail("one project served what another stored");
	}

	const empty = (task: Task, store: Store) =>
		call(task, store, () => batch(store, [{ sql: "UPDATE state SET emptying = 1", args: [] }]));

	/** Others use the cache too: from below the limit of the month or of the day to more than a tenth above it, or back. */
	const spend = (task: Task, store: Store) => {
		const column = pick(["requests", "rows"] as const);
		const used = Math.floor((store.limits[`max_${column}`] * (25 + below(12))) / 30);
		const month = { sql: `UPDATE state SET ${column} = ?1`, args: [used] };
		const day = {
			sql: `INSERT INTO usage (who, day, ${column}) VALUES ('*', ?1, ?2)
				ON CONFLICT DO UPDATE SET ${column} = excluded.${column}`,
			args: [Math.floor(now / DAY), Math.floor(used / 10)],
		};
		return call(task, store, () => batch(store, [chance(0.5) ? month : day]));
	};

	/** A person removes a member, or lets them back in. */
	function change(store: Store) {
		store.removed = store.removed.length ? [] : [pick(MEMBERS)];
		for (const name of store.removed) store.everRemoved.add(name);
	}

	/** Starts a task, or lets one go on, until it next waits for a store or ends. */
	async function step(task: Task, job?: () => Promise<unknown>): Promise<void> {
		running = task;
		await new Promise<void>((paused) => {
			task.paused = paused;
			if (!job) return task.resume?.();
			tasks.add(task);
			job()
				.catch((error) => {
					if (!task.faulted) fail(String(error));
				})
				.finally(() => {
					tasks.delete(task);
					task.paused();
				});
		});
	}
	const newTask = (): Task => ({ paused: () => {}, slow: chance(0.2), faulted: false, over: false });

	const { log, error } = console;
	console.log = () => {};
	// The timer reports its errors here, and so does a read that finds an object missing.
	console.error = (line: string) => {
		const expected = /"over_budget":true|"confirmed":"!"/.test(line);
		if (!running?.faulted && !expected) fail(line);
	};
	try {
		for (const store of all) {
			for (const table of ["files", "results", "state", "usage", "disagreements", "clock"])
				await store.db.exec(`DELETE FROM ${table}`);
			await store.db.exec("INSERT INTO state DEFAULT VALUES");
			await store.db.exec("INSERT INTO clock VALUES (0)");
			store.bucket.clear();
			store.bucket.set(FOREIGN, { bytes: new Uint8Array(1), uploaded: 0 });
			store.promised.clear();
			store.bodies.clear();
			store.used.clear();
			store.emptying = false;
			store.results.clear();
			store.usage.clear();
			store.everRemoved.clear();
			store.removed = [];
			store.state = { requests: 0, rows: 0 };
			// A few dozen requests, writes and large uploads, or none of them too many.
			store.limits = {
				max_requests: chance(0.5) ? 1e9 : 100_000,
				max_rows: chance(0.5) ? 1e9 : 100_000,
				max_puts: chance(0.5) ? 1e9 : 60,
			};
		}
		for (let i = 0; i < steps && !failure; i++) {
			advance(now + (chance(0.005) ? below(4 * DAY) : chance(0.02) ? below(12 * HOUR) : below(600)));
			const store = pick(all);
			if (tasks.size < 4 || (tasks.size < 16 && chance(0.2))) {
				const task = newTask();
				const roll = random();
				if (roll < 0.35) await step(task, () => build(task, store));
				else if (roll < 0.6) await step(task, () => read(task, store));
				else if (roll < 0.75) await step(task, () => fetchCold(task, store));
				else if (roll < 0.78) await step(task, () => trespass(task, store));
				else if (roll < 0.8) await step(task, () => empty(task, store));
				else if (roll < 0.83) await step(task, () => spend(task, store));
				else if (roll < 0.84) change(store);
				else await step(task, () => app.tick(bindings(task)));
				continue;
			}
			const task = pick([...tasks]);
			if (task.slow && chance(0.97)) continue;
			if (chance(0.003)) tasks.delete(task);
			else await step(task);
		}
		// Let every task end, wait a quiet day, and run the timer once.
		calm = true;
		while (tasks.size && !failure) await step(pick([...tasks]));
		advance(now + 25 * HOUR);
		const last = newTask();
		if (!failure) await step(last, () => app.tick(bindings(last)));
		while (tasks.size && !failure) await step(last);
		for (const store of all) {
			const { results } = await store.db
				.prepare("SELECT key FROM files WHERE key IS NOT NULL ORDER BY key")
				.all<{ key: string }>();
			if (!store.bucket.has(FOREIGN)) fail("the sweep took an object that is not the cache's");
			if ([...store.results.values()].some(({ writer }) => store.removed.includes(writer))) {
				fail("a removed member's results are still there after a quiet day");
			}
			const keys = [...store.bucket.keys()].filter((key) => key !== FOREIGN).sort();
			if (String(results.map((row) => row.key)) !== String(keys)) fail("after a quiet day the bucket holds a stray");
		}
		return failure;
	} finally {
		Object.assign(console, { log, error });
	}
}
