// The shipped Worker with a test's hands on it. It is never deployed: only start.ts starts it.
import { type Env, serve, tick } from "../src/app";
import type { Config } from "../src/config";
import { identify } from "../src/identity";

/** What a test may ask for with a POST to /test, done in this order. The first four stay until they are set again. */
export interface Ask {
	/** The settings of every project, by its name. */
	projects?: Record<string, Config>;
	/** HOST, or with null none. */
	host?: string | null;
	/** Whole seconds that the program's clock runs ahead, the one in SQL too. */
	ahead?: number;
	/** Stands for every random number. The default of 1 samples nothing. */
	chance?: number;
	/** Whose stores the next two are about: `one` if left out. */
	project?: string;
	/** Objects to write, or with null to delete. */
	objects?: Record<string, string | null>;
	/** Run in one transaction. An entry may hold several statements. */
	sql?: string[];
	/** Runs the timer. */
	tick?: boolean;
	/** Written to the log twice, as a line and as an error: all that was logged before stands before it. */
	mark?: number;
}
export interface Told {
	/** What the last entry of `sql` found. */
	rows: Record<string, unknown>[];
	/** The key of every object. */
	objects: string[];
	/** The program's clock, in seconds. */
	now: number;
}

let plan: Pick<Ask, "projects" | "host" | "ahead" | "chance"> = {};
let keysUrl = "";

// GitLab's keys come from a stand-in, since nobody else can sign with the real ones.
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
	if (input !== "https://gitlab.com/oauth/discovery/keys") throw new Error(`a test may not fetch ${input}`);
	return realFetch(keysUrl, init);
};

const RealDate = Date;
const ahead = () => RealDate.now() + (plan.ahead ?? 0) * 1000;
globalThis.Date = new Proxy(RealDate, {
	construct: (target, args) => Reflect.construct(target, args.length ? args : [ahead()]),
	get: (target, name) => (name === "now" ? ahead : Reflect.get(target, name)),
});

const clocked = (db: D1Database) => ({
	prepare: (sql: string) => db.prepare(sql.replaceAll("unixepoch()", `(unixepoch() + ${plan.ahead ?? 0})`)),
	batch: (statements: D1PreparedStatement[]) => db.batch(statements),
});

const suffix = (project: string) => project.toUpperCase().replaceAll("-", "_");

/** The bindings as a deployed Worker with these settings would have them. */
function world(env: Env): Env {
	const all: Env = { HOST: plan.host ?? undefined };
	for (const [name, value] of Object.entries(env)) {
		if (name.startsWith("DB_")) all[name] = clocked(value as D1Database);
		if (name.startsWith("BUCKET_")) all[name] = value;
	}
	for (const [project, config] of Object.entries(plan.projects ?? {})) all[`PROJECT_${suffix(project)}`] = config;
	return all;
}

async function tell(ask: Ask, env: Env): Promise<Told> {
	const { projects, host, ahead, chance } = { ...plan, ...ask };
	plan = { projects, host, ahead, chance };
	const project = suffix(ask.project ?? "one");
	const db = clocked(env[`DB_${project}`] as D1Database);
	const bucket = env[`BUCKET_${project}`] as R2Bucket;
	for (const [key, body] of Object.entries(ask.objects ?? {})) {
		await (body === null ? bucket.delete(key) : bucket.put(key, body));
	}
	const done = ask.sql?.length ? await db.batch(ask.sql.map((sql) => db.prepare(sql))) : [];
	if (ask.tick) await tick(world(env));
	if (ask.mark !== undefined) {
		for (const write of [console.log, console.error]) write(JSON.stringify({ mark: ask.mark }));
	}
	const objects: string[] = [];
	// R2 gives at most 1,000 at a time.
	for (let cursor: string | undefined, more = true; more; ) {
		const page = await bucket.list({ cursor });
		objects.push(...page.objects.map(({ key }) => key));
		more = page.truncated;
		cursor = page.truncated ? page.cursor : undefined;
	}
	return { rows: (done.at(-1)?.results ?? []) as Told["rows"], objects, now: Date.now() / 1000 };
}

export default {
	async fetch(request, env, ctx) {
		keysUrl = env.KEYS_URL as string;
		if (new URL(request.url).pathname !== "/test") {
			return serve(request, world(env), ctx, identify, () => plan.chance ?? 1);
		}
		try {
			return Response.json(await tell(await request.json(), env));
		} catch (error) {
			return new Response(String(error), { status: 500 });
		}
	},
} satisfies ExportedHandler<Env>;
