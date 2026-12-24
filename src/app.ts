import pkg from "../package.json";
import {
	type Answer,
	condition,
	countRequests,
	getFile,
	getResult,
	LONG_RESULT,
	MAX_RESULT,
	maintain,
	type Project,
	putFile,
	putResult,
	SPENT,
} from "./cache";
import type { Config, Identify } from "./identity";

/** For each project `my-app`: a JSON variable PROJECT_MY_APP, a database DB_MY_APP, a bucket BUCKET_MY_APP. For all: HOST. */
export type Env = Record<string, unknown>;

const ROUTE = /^\/([a-z][a-z0-9-]*)\/(ac|cas)\/([0-9a-f]{64})$/;
const PREFIX = "PROJECT_";
const KEYS = ["max_bytes", "max_puts", "max_requests", "readers", "ci_rules"];
const RUN_OVERDUE = 3 * 3600;
const SAMPLE = 1000;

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
	const unknown = Object.keys(config).find((key) => !KEYS.includes(key));
	if (unknown !== undefined) throw new Error(`${variable} has only the keys ${KEYS.join(", ")}, not ${unknown}`);
	const db = env[`DB_${suffix(name)}`] as D1Database | undefined;
	const bucket = env[`BUCKET_${suffix(name)}`] as R2Bucket | undefined;
	const { max_bytes: maxBytes = 30e9, max_puts: maxPuts = 300_000, max_requests: maxRequests = 3_000_000 } = config;
	if (!db || !bucket) throw new Error(`project ${name}: bind DB_${suffix(name)} and BUCKET_${suffix(name)}`);
	if (![maxBytes, maxPuts, maxRequests].every(Number.isSafeInteger)) {
		throw new Error(`project ${name}: max_bytes, max_puts and max_requests must be whole numbers`);
	}
	return { config, project: { db, bucket, maxBytes, maxPuts, maxRequests } };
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
	const response = respond(request, env, identify, isSampled(random));
	// A client that hangs up must not stop an upload between its object and its row.
	ctx.waitUntil(response);
	return response;
}

async function respond(request: Request, env: Env, identify: Identify, sampled: boolean): Promise<Response> {
	const start = Date.now();
	const line: Line = { method: request.method };
	let answer: Answer;
	try {
		answer = await route(request, env, identify, sampled, line);
	} catch (error) {
		line.error = String(error);
		answer = { status: 503, outcome: "the cache failed on this request, the reason is in the Worker's log" };
	}
	const { body, ...rest } = answer;
	// What a flood is made of: strangers, and a project over its requests. A line for each would cost more than the refusal.
	const flood = answer === SPENT || (!line.who && answer.status < 500);
	if (!flood || sampled) {
		const text = JSON.stringify({ ...line, ...rest, ...(flood && { sampled: SAMPLE }), ms: Date.now() - start });
		if (line.error) console.error(text);
		else console.log(text);
	}
	const headers = new Headers({ "Cache-Control": "private, no-store" });
	if (answer.status === 401) headers.set("WWW-Authenticate", 'Basic realm="stockhand"');
	if (answer.status === 405) headers.set("Allow", "GET, PUT");
	if (body) headers.set("Content-Type", line.project ? "application/octet-stream" : "application/json");
	return new Response(body ?? (answer.status === 200 ? null : `${answer.outcome}\n`), {
		status: answer.status,
		headers,
	});
}

async function route(request: Request, env: Env, identify: Identify, sampled: boolean, line: Line): Promise<Answer> {
	const { pathname } = new URL(request.url);
	if (pathname === "/healthz" && request.method === "GET") return health(env);
	const [, name, kind, hash] = ROUTE.exec(pathname) ?? [];
	if (!name) return { status: 404, outcome: "no such path, use /<project>/ac/<sha256> or /<project>/cas/<sha256>" };
	Object.assign(line, { project: name, kind, hash });
	const put = request.method === "PUT";
	if (!put && request.method !== "GET") return { status: 405, outcome: "only GET and PUT" };

	// An unknown project looks like a bad token, so that names do not leak.
	const opened = open(env, name);
	// From the config: the request's host is the client's word.
	const audience = typeof env.HOST === "string" ? `https://${env.HOST}/${name}` : null;
	const who = opened && (await identify(request, opened.config, audience));
	if (!who) return { status: 401, outcome: "no valid token for this project, check the netrc entry for this host" };
	line.who = who.name;
	const { project } = opened;
	// Only now, or a stranger could use up the project's month.
	if (sampled) {
		await countRequests(project, SAMPLE).catch((error) => {
			console.error(JSON.stringify({ project: name, kind: "count", error: String(error) }));
		});
	}
	if (!put) return kind === "cas" ? getFile(project, hash) : getResult(project, hash);

	if (who.access !== "write") return { status: 403, outcome: "this token may only read" };
	const length = request.headers.get("Content-Length");
	if (!length || !/^\d+$/.test(length)) return { status: 411, outcome: "send a Content-Length" };
	const size = Number(length);
	line.bytes = size;
	if (kind === "cas") return putFile(project, hash, size, request.body);
	if (size > MAX_RESULT) return LONG_RESULT;
	return putResult(project, hash, await request.bytes());
}

/** Red without a project, and when a project's timer has not finished a run for 3 hours. Says nothing about which.
 * A project over its requests is no fault, so it is only counted. */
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
			if ((run.requests ?? 0) < project.maxRequests) console.log(JSON.stringify(line));
			else console.error(JSON.stringify({ ...line, over_budget: true }));
		} catch (error) {
			console.error(JSON.stringify({ project: name, kind: "timer", error: String(error), ms: Date.now() - start }));
		}
	}
}
