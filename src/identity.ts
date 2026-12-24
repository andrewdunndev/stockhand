import { createLocalJWKSet, errors, type JWTPayload, type JWTVerifyGetKey, jwtVerify } from "jose";
import { sha256 } from "./cache";
import type { CiRule, Config } from "./config";

const GITLAB = "https://gitlab.com";
/** Without all of these, a tag, a merge request, a fork or a pipeline started by hand could write. */
const WRITE_NEEDS = ["project_id", "ref_path", "ref_type", "ref_protected", "pipeline_source"];
const KEYS_MAX_AGE = 3600_000;
const KEYS_PAUSE = 10_000;
const KEYS_TIMEOUT = 5000;
const KEYS_AT_ONCE = 4;
const KEYS_LOOK = 100;

export interface Identity {
	/** For the log. */
	name: string;
	access: "read" | "write";
	/** Whose day its requests count in: a reader, a farm member, or `ci` for any other job. */
	who: string;
	/** The farm member who writes, or ''. */
	writer: string;
	maxRequestsDay?: number;
	maxRowsDay?: number;
}

/** `audience` is what an ID token for this project must be made for, null if the Worker does not know its host. */
export type Identify = (request: Request, config: Config, audience: string | null) => Promise<Identity | null>;

/** Who sent this request, or null. Throws when only GitLab's keys could tell. */
export const identify: Identify = async (request, config, audience) => {
	const token = password(request.headers.get("Authorization"));
	if (!token) return null;
	const hash = await sha256(new TextEncoder().encode(token));
	const reader = config.readers?.find((reader) => reader.sha256 === hash);
	if (reader) {
		const { name, max_requests_day: maxRequestsDay } = reader;
		return { name, access: "read", who: name, writer: "", maxRequestsDay };
	}
	return config.ci_rules ? identifyJob(token, config.ci_rules, config.farm, audience) : null;
};

/** The mistakes already logged: once is enough, and strangers could ask for more. */
const told = new Set<string>();

/** The only place that may answer "write". */
async function identifyJob(
	token: string,
	rules: CiRule[],
	farm: Config["farm"],
	audience: string | null,
): Promise<Identity | null> {
	const wrong = audience ? rules.map(mistake).find(Boolean) : "set HOST to this Worker's host name";
	if (wrong) {
		const error = `CI is refused for ${audience ?? "every project"}: ${wrong}`;
		if (!told.has(error)) console.error(JSON.stringify({ kind: "config", error }));
		told.add(error);
		return null;
	}
	const claims = await verify(token);
	// Compared here, since jose also takes a list that has our audience among others.
	if (claims?.aud !== audience) return null;
	const matches = rules.filter((rule) => Object.entries(rule.claims).every(([name, value]) => claims[name] === value));
	if (!matches.length) return null;
	// GitLab sends this ID as a number, unlike all others.
	const runner = claims.runner_environment === "self-hosted" ? (claims.runner_id as number) : Number.NaN;
	const member = farm?.find(({ runners }) => runners.includes(runner));
	const writes = matches.some(({ access }) => access === "write") && (!farm || member);
	return {
		...{ name: `job ${claims.job_id}`, access: writes ? "write" : "read" },
		...{ who: member?.member ?? "ci", writer: member?.member ?? "" },
		...{ maxRequestsDay: member?.max_requests_day, maxRowsDay: member?.max_rows_day },
	};
}

/** What is wrong with a rule. A mistake must never make a rule wider. */
function mistake({ issuer, claims, access, ...rest }: CiRule): string | undefined {
	const [unknown] = Object.keys(rest);
	if (unknown) return `ci_rules: a rule has only issuer, claims and access, not ${unknown}`;
	if (issuer !== GITLAB) return `ci_rules: issuer must be ${GITLAB}`;
	if (access !== "read" && access !== "write") return "ci_rules: access must be read or write";
	// Anyone on gitlab.com can get a token for our audience, so every rule must name its project.
	const needs = access === "write" ? WRITE_NEEDS : ["project_id"];
	const missing = needs.find((name) => !Object.hasOwn(claims ?? {}, name));
	if (missing) return `ci_rules: a ${access} rule needs the claim ${missing}`;
	if (Object.values(claims).some((value) => typeof value !== "string")) return "ci_rules: each claim must be a string";
	if (access === "write" && (claims.ref_type !== "branch" || claims.ref_protected !== "true")) {
		return 'ci_rules: a write rule needs ref_type "branch" and ref_protected "true"';
	}
}

async function verify(token: string): Promise<JWTPayload | null> {
	try {
		const options = { algorithms: ["RS256"], issuer: GITLAB, requiredClaims: ["exp"] };
		return (await jwtVerify(token, gitlabKey, options)).payload;
	} catch (error) {
		if (error instanceof errors.JOSEError) return null;
		throw error;
	}
}

let keys: JWTVerifyGetKey | undefined;
let fetched = 0;
let tried = 0;
/** The fetches under way. */
let asking: { since: number }[] = [];

/** The key that signed a token: from memory, or fetched if ours are old or lack it. */
const gitlabKey: JWTVerifyGetKey = async (header, token) => {
	if (keys && Date.now() - fetched < KEYS_MAX_AGE) {
		try {
			return await keys(header, token);
		} catch (error) {
			if (!(error instanceof errors.JWKSNoMatchingKey)) throw error;
		}
	}
	await fetchKeys();
	if (!keys) throw new Error("GitLab's keys are not reachable");
	return keys(header, token);
};

/** Pauses between tries, so that wrong tokens cannot make us ask each time. Old keys stay if GitLab is down. */
async function fetchKeys(): Promise<void> {
	const now = Date.now();
	if (now - tried < KEYS_PAUSE) return;
	// Without keys, a few requests may ask at once: in a Worker they cannot await one another's fetch.
	if (keys) tried = now;
	// By age, since a request that is cut off never takes its own entry out.
	asking = asking.filter(({ since }) => now - since < KEYS_TIMEOUT);
	if (asking.length >= KEYS_AT_ONCE) {
		// Bazel opens many connections at once, and may drop the cache after a few errors. So look, on
		// this request's own timer, until one of the others has the keys or has failed.
		const before = tried;
		while (!keys && tried === before && Date.now() - now < KEYS_TIMEOUT) {
			await new Promise((resolve) => setTimeout(resolve, KEYS_LOOK));
		}
		return;
	}
	const mine = { since: now };
	asking.push(mine);
	try {
		const init: RequestInit = { redirect: "manual", signal: AbortSignal.timeout(KEYS_TIMEOUT) };
		const response = await fetch(`${GITLAB}/oauth/discovery/keys`, init);
		if (!response.ok) throw new Error(`status ${response.status}`);
		keys = createLocalJWKSet(await response.json());
		fetched = Date.now();
	} catch (error) {
		console.error(JSON.stringify({ kind: "keys", error: String(error) }));
	}
	tried = Date.now();
	asking = asking.filter((one) => one !== mine);
}

/** The password of a Basic header. Bazel sends base64 for netrc, and base64url for a login in the URL. */
function password(header: string | null): string | null {
	const encoded = /^Basic +([\w+/=-]+)$/i.exec(header ?? "")?.[1];
	if (!encoded) return null;
	try {
		const login = atob(encoded.replaceAll("-", "+").replaceAll("_", "/"));
		return login.includes(":") ? login.slice(login.indexOf(":") + 1) : null;
	} catch {
		return null;
	}
}
