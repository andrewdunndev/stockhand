// The shipped Worker with a test's hands on it. Only run.ts starts this file.
import { type Env, serve } from "../../src/app";
import { identify } from "../../src/identity";

/** What run.ts may ask for with a POST to /test. */
export interface Ask {
	sql?: string;
	/** Objects to overwrite, or with null to delete. */
	objects?: Record<string, string | null>;
	/** Seconds that the Worker's clock runs ahead. */
	ahead?: number;
	/** Forget the requests seen so far, and any hold, count or time ahead. */
	forget?: boolean;
	/** Let this many requests through and hold the others. */
	hold?: number;
	/** Count each request as 1,000, not one in 1,000. */
	count?: boolean;
}
export interface Told {
	rows: Record<string, unknown>[];
	objects: string[];
	/** The Worker's clock, in seconds. */
	now: number;
	/** Every request in the order it arrived; status 0 while it is held or being served. */
	seen: { method: string; path: string; status: number; login: boolean; door: string | null }[];
}

// GitLab's keys come from a stand-in, since nobody else can sign with the real ones.
const realFetch = globalThis.fetch;
let keysUrl = "";
globalThis.fetch = (input, init) =>
	realFetch(input === "https://gitlab.com/oauth/discovery/keys" ? keysUrl : input, init);

let seen: Told["seen"] = [];
let plan: Pick<Ask, "hold" | "count" | "ahead"> = {};

const RealDate = Date;
const ahead = () => RealDate.now() + (plan.ahead ?? 0) * 1000;
globalThis.Date = new Proxy(RealDate, {
	construct: (target, args) => Reflect.construct(target, args.length ? args : [ahead()]),
	get: (target, name) => (name === "now" ? ahead : Reflect.get(target, name)),
});

async function tell(ask: Ask, db: D1Database, bucket: R2Bucket): Promise<Told> {
	if (ask.forget) seen = [];
	const { hold, count, ahead } = ask.forget ? ask : { ...plan, ...ask };
	plan = { hold, count, ahead };
	for (const [key, body] of Object.entries(ask.objects ?? {})) {
		await (body === null ? bucket.delete(key) : bucket.put(key, body));
	}
	const { results: rows } = await db.prepare(ask.sql ?? "SELECT 1").all();
	const objects = (await bucket.list()).objects.map(({ key }) => key);
	return { rows, objects, now: Date.now() / 1000, seen };
}

export default {
	async fetch(request, env, ctx) {
		keysUrl = env.KEYS_URL as string;
		const { pathname } = new URL(request.url);
		if (pathname === "/test") {
			return Response.json(await tell(await request.json(), env.DB_DEMO as D1Database, env.BUCKET_DEMO as R2Bucket));
		}
		const { headers, method } = request;
		// Whether it brought a login, and the header that a rule in front of the Worker would look for.
		const one = { method, path: pathname, status: 0, login: headers.has("Authorization"), door: headers.get("x-door") };
		const place = seen.push(one);
		while (place > (plan.hold ?? Number.POSITIVE_INFINITY)) await new Promise((resolve) => setTimeout(resolve, 20));
		const response = await serve(request, env, ctx, identify, () => (plan.count ? 0 : 1));
		one.status = response.status;
		return response;
	},
} satisfies ExportedHandler<Env>;
