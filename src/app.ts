import pkg from "../package.json";
import {
	type Answer,
	condition,
	count,
	epoch,
	getFile,
	getResult,
	LONG_RESULT,
	MAX_RESULT,
	maintain,
	type Project,
	putFile,
	putResult,
	SAMPLE,
	SPENT,
	type Visit,
} from "./cache";
import { type Config, mistakeIn } from "./config";
import type { Identify } from "./identity";
import { usage } from "./usage";

/** For each project `my-app`: a JSON variable PROJECT_MY_APP, a database DB_MY_APP, a bucket BUCKET_MY_APP. For all: HOST. */
export type Env = Record<string, unknown>;

const ROUTE = /^\/([a-z][a-z0-9-]*)\/(?:usage|(ac|cas)\/([0-9a-f]{64}))$/;
const PREFIX = "PROJECT_";
const RUN_OVERDUE = 3 * 3600;

/** One request in 1,000 stands for all of them, in the month's count and in the log of refusals. */
export const isSampled = (random: () => number) => random() * SAMPLE < 1;

const suffix = (name: string) => name.toUpperCase().replaceAll("-", "_");
const projects = (env: Env) =>
	Object.keys(env)
		.filter((key) => key.startsWith(PREFIX))
		.map((key) => key.slice(PREFIX.length).toLowerCase().replaceAll("_", "-"));

/** The one place where a project's name becomes its stores. */
function open(env: Env, name: string): { config: Config; project: Project } | null {
	const variable = PREFIX + suffix(name);
	const config = env[variable] as Config | undefined;
	if (config === undefined) return null;
	if (typeof config !== "object" || !config) throw new Error(`${variable} must be a JSON variable, not text`);
	const mistake = mistakeIn(config);
	if (mistake) throw new Error(`${variable}: ${mistake}`);
	const db = env[`DB_${suffix(name)}`] as D1Database | undefined;
	const bucket = env[`BUCKET_${suffix(name)}`] as R2Bucket | undefined;
	if (!db || !bucket) throw new Error(`project ${name}: bind DB_${suffix(name)} and BUCKET_${suffix(name)}`);
	const { max_bytes: maxBytes = 30e9, max_puts: maxPuts = 300_000, max_requests: maxRequests = 3_000_000 } = config;
	const { max_rows: maxRows = 5_000_000, removed = [] } = config;
	return { config, project: { name, db, bucket, maxBytes, maxPuts, maxRequests, maxRows, removed } };
}

/** For a name from `projects`: its variable is there, so if it does not open, it is not spelled as `open` wants it. */
function openListed(env: Env, name: string): Project {
	const opened = open(env, name);
	if (!opened) throw new Error(`project ${name}: its variable must be named ${PREFIX}${suffix(name)}`);
	return opened.project;
}

type Line = Record<string, unknown>;

export function serve(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
	identify: Identify,
	random: () => number = Math.random,
): Promise<Response> {
	const response = respond(request, env, identify, random);
	// A client that hangs up must not stop an upload between its object and its row.
	ctx.waitUntil(response);
	return response;
}

async function respond(request: Request, env: Env, identify: Identify, random: () => number): Promise<Response> {
	const start = Date.now();
	const sampled = isSampled(random);
	const line: Line = { method: request.method };
	const headers = new Headers({ "Cache-Control": "private, no-store" });
	let answer: Answer;
	try {
		answer = await route(request, env, identify, random, sampled, line, headers);
	} catch (error) {
		line.error = String(error);
		answer = { status: 503, outcome: "the cache failed on this request, the reason is in the cache's log" };
	}
	const { body, ...rest } = answer;
	// What a flood is made of: strangers, and a project over its requests. A line for each would cost more than the refusal.
	const flood = SPENT.includes(answer) || (!line.who && answer.status < 500);
	if (!flood || sampled) {
		const text = JSON.stringify({ ...line, ...rest, ...(flood && { sampled: SAMPLE }), ms: Date.now() - start });
		if (line.error || answer.error) console.error(text);
		else console.log(text);
	}
	if (answer.status === 401) headers.set("WWW-Authenticate", 'Basic realm="stockhand"');
	if (answer.status === 405) headers.set("Allow", line.kind === "usage" ? "GET" : "GET, PUT");
	if (request.method === "PUT" && answer.status === 200) headers.set("X-Stockhand-Outcome", answer.outcome);
	if (answer.writer) headers.set("X-Stockhand-Writer", answer.writer);
	if (answer.confirmed) headers.set("X-Stockhand-Confirmed", answer.confirmed);
	if (body) headers.set("Content-Type", line.hash ? "application/octet-stream" : "application/json");
	return new Response(body ?? (answer.status === 200 ? null : `${answer.outcome}\n`), {
		status: answer.status,
		headers,
	});
}

async function route(
	request: Request,
	env: Env,
	identify: Identify,
	random: () => number,
	sampled: boolean,
	line: Line,
	headers: Headers,
): Promise<Answer> {
	const { pathname } = new URL(request.url);
	if (pathname === "/healthz" && request.method === "GET") return health(env);
	const [, name, kind = "usage", hash] = ROUTE.exec(pathname) ?? [];
	if (!name) {
		const outcome = "no such path, use /<project>/ac/<sha256>, /<project>/cas/<sha256> or /<project>/usage";
		return { status: 404, outcome };
	}
	Object.assign(line, { project: name, kind, hash });
	const get = request.method === "GET";
	if (!get && kind === "usage") return { status: 405, outcome: "only GET" };
	if (!get && request.method !== "PUT") return { status: 405, outcome: "only GET and PUT" };

	// An unknown project looks like a bad token, so that names do not leak.
	const opened = open(env, name);
	// From the config: the request's host is the client's word.
	const audience = typeof env.HOST === "string" ? `https://${env.HOST}/${name}` : null;
	const identity = opened && (await identify(request, opened.config, audience));
	if (!identity) {
		return { status: 401, outcome: "no valid token for this project, check the netrc entry for this host" };
	}
	line.who = identity.name;
	const { who, writer, maxRequestsDay, maxRowsDay } = identity;
	const visit: Visit = { ...opened.project, who, writer, maxRequestsDay, maxRowsDay, random };
	let answer: Answer | undefined;
	try {
		if (kind === "usage") answer = await usage(visit);
		else if (get) answer = await (kind === "cas" ? getFile(visit, hash) : getResult(visit, hash));
		else if (identity.access !== "write") answer = { status: 403, outcome: "this token may only read" };
		else answer = await upload(request, visit, kind, hash, line);
	} finally {
		// Only for a valid identity, or a stranger could use up the project's month.
		if (sampled) {
			const lookup = get && kind !== "usage";
			await count(visit, {
				requests: SAMPLE,
				gets: lookup ? SAMPLE : 0,
				hits: lookup && answer?.status === 200 ? SAMPLE : 0,
				refused: answer?.status === 507 ? SAMPLE : 0,
				agreed: answer?.agreed ? SAMPLE : 0,
			});
		}
	}
	headers.set("X-Stockhand-Epoch", await epoch(visit));
	return answer;
}

async function upload(request: Request, visit: Visit, kind: string, hash: string, line: Line): Promise<Answer> {
	const length = request.headers.get("Content-Length");
	if (!length || !/^\d+$/.test(length)) return { status: 411, outcome: "send a Content-Length" };
	const size = Number(length);
	line.bytes = size;
	if (kind === "cas") return putFile(visit, hash, size, request.body);
	if (size > MAX_RESULT) return LONG_RESULT;
	return putResult(visit, hash, await request.bytes());
}

/** Red without a project, and when a project's timer has not finished a run for 3 hours. Says nothing about which.
 * A project over its requests or rows is no fault, so it is only counted. */
async function health(env: Env): Promise<Answer> {
	const all = await Promise.all(projects(env).map(async (name) => condition(openListed(env, name))));
	if (!all.length) return { status: 503, outcome: `no project is configured, set a JSON variable ${PREFIX}<NAME>` };
	const age = Math.max(...all.map((one) => one.age));
	const status = age > RUN_OVERDUE ? 503 : 200;
	const body = new TextEncoder().encode(
		JSON.stringify({
			version: pkg.version,
			seconds_since_last_run: age,
			projects_over_budget: all.filter((one) => one.spent).length,
		}),
	);
	return { status, outcome: status === 200 ? "healthy" : "timer overdue", body };
}

/** The hourly timer. One project's error does not stop the next. */
export async function tick(env: Env): Promise<void> {
	for (const name of projects(env)) {
		const start = Date.now();
		try {
			const project = openListed(env, name);
			const run = await maintain(project);
			const line = { project: name, kind: "timer", ...run, ms: Date.now() - start };
			const over = (run.requests ?? 0) >= project.maxRequests || (run.rows ?? 0) >= project.maxRows;
			if (!over) console.log(JSON.stringify(line));
			else console.error(JSON.stringify({ ...line, over_budget: true }));
		} catch (error) {
			console.error(JSON.stringify({ project: name, kind: "timer", error: String(error), ms: Date.now() - start }));
		}
	}
}
