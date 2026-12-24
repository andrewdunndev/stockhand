import pkg from "../package.json";
import {
	type Answer,
	getFile,
	getResult,
	MAX_RESULT,
	maintain,
	type Project,
	putFile,
	putResult,
	sinceLastRun,
} from "./cache";
import type { Config, Identify } from "./identity";

/** For each project `my-app`: a JSON variable PROJECT_MY_APP, a database DB_MY_APP, a bucket BUCKET_MY_APP. For all: HOST. */
export type Env = Record<string, unknown>;

const ROUTE = /^\/([a-z][a-z0-9-]*)\/(ac|cas)\/([0-9a-f]{64})$/;
const PREFIX = "PROJECT_";
const RUN_OVERDUE = 3 * 3600;

const suffix = (name: string) => name.toUpperCase().replaceAll("-", "_");
const projects = (env: Env) =>
	Object.keys(env)
		.filter((key) => key.startsWith(PREFIX))
		.map((key) => key.slice(PREFIX.length).toLowerCase().replaceAll("_", "-"));

/** The one place where a project's name becomes its stores. */
function open(env: Env, name: string): { config: Config; project: Project } | null {
	const config = env[PREFIX + suffix(name)] as Config | undefined;
	if (!config) return null;
	const db = env[`DB_${suffix(name)}`] as D1Database | undefined;
	const bucket = env[`BUCKET_${suffix(name)}`] as R2Bucket | undefined;
	const { max_bytes: maxBytes = 30e9, max_puts: maxPuts = 300_000 } = config;
	if (!db || !bucket) throw new Error(`project ${name}: bind DB_${suffix(name)} and BUCKET_${suffix(name)}`);
	if (!Number.isSafeInteger(maxBytes) || !Number.isSafeInteger(maxPuts)) {
		throw new Error(`project ${name}: max_bytes and max_puts must be whole numbers`);
	}
	return { config, project: { db, bucket, maxBytes, maxPuts } };
}

type Line = Record<string, unknown>;

export function serve(request: Request, env: Env, ctx: ExecutionContext, identify: Identify): Promise<Response> {
	const response = respond(request, env, identify);
	// A client that hangs up must not stop an upload between its object and its row.
	ctx.waitUntil(response);
	return response;
}

async function respond(request: Request, env: Env, identify: Identify): Promise<Response> {
	const start = Date.now();
	const line: Line = { method: request.method };
	let answer: Answer;
	try {
		answer = await route(request, env, identify, line);
	} catch (error) {
		line.error = String(error);
		answer = { status: 503, outcome: "the cache could not reach its storage or GitLab's keys, try again later" };
	}
	const { body, ...rest } = answer;
	console.log(JSON.stringify({ ...line, ...rest, ms: Date.now() - start }));
	const headers = new Headers({ "Cache-Control": "private, no-store" });
	if (answer.status === 401) headers.set("WWW-Authenticate", 'Basic realm="stockhand"');
	if (answer.status === 405) headers.set("Allow", "GET, PUT");
	if (body) headers.set("Content-Type", line.project ? "application/octet-stream" : "application/json");
	return new Response(body ?? (answer.status === 200 ? null : `${answer.outcome}\n`), {
		status: answer.status,
		headers,
	});
}

async function route(request: Request, env: Env, identify: Identify, line: Line): Promise<Answer> {
	const { pathname } = new URL(request.url);
	if (pathname === "/healthz" && request.method === "GET") return health(env);
	const [, name, kind, hash] = ROUTE.exec(pathname) ?? [];
	if (!name) return { status: 404, outcome: "no such path, use /<project>/ac/<sha256> or /<project>/cas/<sha256>" };
	Object.assign(line, { project: name, kind });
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
	if (!put) return kind === "cas" ? getFile(project, hash) : getResult(project, hash);

	if (who.access !== "write") return { status: 403, outcome: "this token may only read" };
	const length = request.headers.get("Content-Length");
	if (!length || !/^\d+$/.test(length)) return { status: 411, outcome: "send a Content-Length" };
	const size = Number(length);
	line.bytes = size;
	if (kind === "cas") return putFile(project, hash, size, request.body);
	if (size > MAX_RESULT) return { status: 413, outcome: `a result may have ${MAX_RESULT} bytes` };
	return putResult(project, hash, await request.bytes());
}

/** Red when a project's timer has not finished a run for 3 hours. Says nothing about which. */
async function health(env: Env): Promise<Answer> {
	const ages = await Promise.all(
		projects(env).map(async (name) => {
			const opened = open(env, name);
			return opened ? sinceLastRun(opened.project) : 0;
		}),
	);
	const age = Math.max(0, ...ages);
	const status = age > RUN_OVERDUE ? 503 : 200;
	const body = new TextEncoder().encode(JSON.stringify({ version: pkg.version, seconds_since_last_run: age }));
	return { status, outcome: status === 200 ? "healthy" : "timer overdue", body };
}

/** The hourly timer. One project's error does not stop the next. */
export async function tick(env: Env): Promise<void> {
	for (const name of projects(env)) {
		const start = Date.now();
		try {
			const opened = open(env, name);
			if (!opened) continue;
			const run = await maintain(opened.project);
			console.log(JSON.stringify({ project: name, kind: "timer", ...run, ms: Date.now() - start }));
		} catch (error) {
			console.error(JSON.stringify({ project: name, kind: "timer", error: String(error), ms: Date.now() - start }));
		}
	}
}
