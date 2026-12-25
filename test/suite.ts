// What every test file over HTTP shares: a program of its own, a clean start for each case, and a look at the
// stores after it.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect } from "vitest";
import type { Config } from "../src/config.ts";
import { MAIN, sign, start } from "./server.ts";

export const cache = await start();
afterAll(() => cache.stop());

export const text = (value: string) => new TextEncoder().encode(value);
export const small = text;
export const large = (name: string) => text(name.padEnd(20_000, "."));
export const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
export const ACTION = "a".repeat(64);
export const OTHER = "b".repeat(64);
/** Today, in SQL. */
export const DAYS = "unixepoch() / 86400";
export const DAY = 86_400;

// --- Who asks. A login is the value of an Authorization header.

export const basic = (password: string) => `Basic ${btoa(`login:${password}`)}`;
export const reader = (name: string) => ({ name, sha256: sha256(`${name}'s token`) });
/** A person, who may only read. */
export const person = (name: string) => basic(`${name}'s token`);
export const audience = (project = "one") => `https://${cache.plan().host}/${project}`;
export const job = async (claims: object = {}, project = "one") =>
	basic(await sign(cache.now(), { aud: audience(project), job_id: "7", ...MAIN, ...claims }));

const RUNNERS = { ann: 200, bob: 300, cid: 400 };
type Member = keyof typeof RUNNERS;
/** A main job on this member's runner. As GitLab sends it: the runner's ID is a number, all other IDs are strings. */
export const member = (name: Member, project?: string) =>
	job({ job_id: `of ${name}`, runner_id: RUNNERS[name], runner_environment: "self-hosted" }, project);
export const FARM = Object.entries(RUNNERS).map(([member, runner]) => ({ member, runners: [runner] }));

export const CI = { issuer: "https://gitlab.com", claims: { project_id: "42" }, access: "read" } as const;
export const CI_MAIN = { issuer: "https://gitlab.com", claims: MAIN, access: "write" } as const;

// --- What a test does.

/** Changes settings of project one. A key that is undefined goes. */
export async function set(more: Config) {
	const { projects } = cache.plan();
	await cache.ask({ projects: { ...projects, one: { ...projects?.one, ...more } } });
}

export interface Sent {
	/** Who asks: a main job if left out, nobody if null. */
	as?: string | null | Promise<string>;
	body?: Uint8Array<ArrayBuffer>;
	/** 0 is always sampled, the default of 1 never. */
	chance?: number;
	method?: string;
}
/** A path from the root. With a body it is a PUT. */
export async function send(path: string, { as, body, chance = 1, method = body ? "PUT" : "GET" }: Sent = {}) {
	if (chance !== (cache.plan().chance ?? 1)) await cache.ask({ chance });
	const login = as === undefined ? await job({}, path.split("/")[1]) : await as;
	return fetch(cache.base() + path, { method, body, headers: login === null ? {} : { Authorization: login } });
}
export const get = (path: string, sent?: Sent) => send(`/one/${path}`, sent);
export const put = (path: string, body: Uint8Array<ArrayBuffer>, sent?: Sent) =>
	send(`/one/${path}`, { body, ...sent });
export async function store(bytes: Uint8Array<ArrayBuffer>, sent?: Sent): Promise<string> {
	const hash = sha256(bytes);
	expect((await put(`cas/${hash}`, bytes, sent)).status).toBe(200);
	return hash;
}
export const bytes = async (response: Response) => new Uint8Array(await response.arrayBuffer());
export const told = async (response: Response) => [response.status, await response.text()];
/** Deletes objects behind the program's back. */
export const lose = (keys: string[], project = "one") =>
	cache.ask({ project, objects: Object.fromEntries(keys.map((key) => [key, null])) });
export const tick = () => cache.ask({ tick: true });

// --- What a test looks at.

/** Runs statements in one transaction. Returns what the last one found. */
export const sql = async (...statements: string[]) => (await cache.ask({ sql: statements })).rows;
export const keys = async () => (await cache.ask({})).objects;
export const state = async (project = "one") =>
	(await cache.ask({ project, sql: ["SELECT * FROM state"] })).rows[0] as Record<string, number>;
export const hashes = async (table: string) =>
	(await sql(`SELECT hash FROM ${table} ORDER BY hash`)).map((row) => String(row.hash));
export const age = (table: string, hash: string, days: number) =>
	sql(`UPDATE ${table} SET used = ${DAYS} - ${days} WHERE hash = '${hash}'`);
/** Rows of files that nobody sent, each with these bytes. */
export const invent = (hashes: string[], data: Uint8Array = text("")) =>
	sql(`INSERT INTO files (hash, data, size, db, used)
		SELECT value, x'${Buffer.from(data).toString("hex")}', 0, 500, ${DAYS} FROM json_each('${JSON.stringify(hashes)}')`);
/** Begins a statement that has `printf('%064x', i)` from n, for i below `count`. A list would be too long for D1. */
export const numbers = (count: number) =>
	`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ${count})`;
/** Who was counted for a request that was sampled. */
export const counted = async (project = "one") =>
	(await cache.ask({ project, sql: ["SELECT who FROM usage WHERE who <> '*'"] })).rows.map(({ who }) => who);
/** Every row, to compare with later. */
export const dump = (table: string) => sql(`SELECT * FROM ${table}`);
/** The timer's last line about project one. */
export const ran = async () =>
	(await cache.lines()).findLast((line) => line.kind === "timer" && line.project === "one");
/** The log's lines that say an error. */
export const errors = async () => (await cache.lines()).filter((line) => line.error !== undefined);

// --- Before and after each case.

const PROJECTS = ["one", "two", "my-app", "usage", "old"];
const TABLES = ["files", "results", "state", "usage", "disagreements"];
const FOLDER = join(import.meta.dirname, "../migrations");
/** The text of each migration, in order. */
export const MIGRATIONS = readdirSync(FOLDER)
	.sort()
	.map((name) => readFileSync(join(FOLDER, name), "utf8"));
/** Triggers go with their tables. */
export const DROP = TABLES.map((name) => `DROP TABLE IF EXISTS ${name}`);

let cases = 0;
let broken = false;
/** For a case that breaks the stores itself, and leaves them so. */
export const breaksTheStores = () => {
	broken = true;
};

beforeEach(async () => {
	broken = false;
	// The clock may not go back while a program runs, and at noon no case meets midnight.
	const noon = (Math.floor(cache.now() / DAY) + 1.5) * DAY;
	await cache.ask({
		ahead: Math.ceil(noon - Date.now() / 1000),
		chance: 1,
		// Its own, since the program logs a mistake in a project's rules only once.
		host: `cache-${++cases}.test`,
		projects: {
			one: { readers: [reader("ann")], ci_rules: [CI, CI_MAIN] },
			two: { readers: [reader("bob")], ci_rules: [CI, CI_MAIN] },
		},
	});
	for (const project of PROJECTS) {
		const { objects } = await cache.ask({ project, sql: [...DROP, ...MIGRATIONS] });
		if (objects.length) await lose(objects, project);
	}
	Object.assign(cache.gitlab, { answer: cache.gitlab.good, asked: 0 });
	await cache.forget();
});

/** Every file that a result names has a row at least as recently used, and every key has its object. */
afterEach(async () => {
	const wrong: unknown[] = [];
	for (const project of PROJECTS) {
		const { rows, objects } = await cache.ask({
			project,
			sql: [
				`SELECT r.hash AS result, j.value AS file, NULL AS key FROM results r, json_each(r.files) j
				LEFT JOIN files f ON f.hash = j.value WHERE f.hash IS NULL OR f.used < r.used
				UNION ALL SELECT NULL, hash, key FROM files WHERE key IS NOT NULL`,
			],
		});
		wrong.push(...rows.filter(({ key }) => !key || !objects.includes(String(key))));
	}
	if (broken) expect(wrong, "the case says that it breaks the stores").not.toEqual([]);
	else expect(wrong, "results without their files, and keys without an object").toEqual([]);
});
