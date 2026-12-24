import { createLocalJWKSet, errors, type JWTPayload, type JWTVerifyGetKey, jwtVerify } from "jose";
import { sha256 } from "./cache";

const GITLAB = "https://gitlab.com";
/** Without all of these, a tag, a merge request, a fork or a pipeline started by hand could write. */
const WRITE_NEEDS = ["project_id", "ref_path", "ref_type", "ref_protected", "pipeline_source"];
const KEYS_MAX_AGE = 3600_000;
const KEYS_PAUSE = 10_000;

/** A CI job gets `access` when its ID token has every one of `claims`. */
export interface CiRule {
	issuer: string;
	claims: Record<string, string>;
	access: "read" | "write";
}

export interface Config {
	max_bytes?: number;
	max_puts?: number;
	readers?: { name: string; sha256: string }[];
	ci_rules?: CiRule[];
}

export interface Identity {
	name: string;
	access: "read" | "write";
}

/** `audience` is what an ID token for this project must be made for, null if the Worker does not know its host. */
export type Identify = (request: Request, config: Config, audience: string | null) => Promise<Identity | null>;

/** Who sent this request, or null. Throws when only GitLab's keys could tell. */
export const identify: Identify = async (request, config, audience) => {
	const token = password(request.headers.get("Authorization"));
	if (!token) return null;
	const hash = await sha256(new TextEncoder().encode(token));
	const reader = config.readers?.find((reader) => reader.sha256 === hash);
	if (reader) return { name: reader.name, access: "read" };
	return config.ci_rules ? identifyJob(token, config.ci_rules, audience) : null;
};

/** The only place that may answer "write". */
async function identifyJob(token: string, rules: CiRule[], audience: string | null): Promise<Identity | null> {
	const wrong = audience ? rules.map(mistake).find(Boolean) : "set HOST to this Worker's host name";
	if (wrong) {
		console.error(JSON.stringify({ kind: "config", error: `CI is refused: ${wrong}` }));
		return null;
	}
	const claims = await verify(token);
	// Compared here, since jose also takes a list that has our audience among others.
	if (claims?.aud !== audience) return null;
	const matches = rules.filter((rule) => Object.entries(rule.claims).every(([name, value]) => claims[name] === value));
	if (!matches.length) return null;
	return { name: `job ${claims.job_id}`, access: matches.some(({ access }) => access === "write") ? "write" : "read" };
}

/** What is wrong with a rule. A mistake must never make a rule wider. */
function mistake({ issuer, claims, access }: CiRule): string | undefined {
	if (issuer !== GITLAB) return `ci_rules: issuer must be ${GITLAB}`;
	if (access !== "read" && access !== "write") return "ci_rules: access must be read or write";
	const values = Object.values(claims ?? {});
	if (!values.length || values.some((value) => typeof value !== "string")) {
		return "ci_rules: claims must name at least one claim, each with a string";
	}
	const missing = access === "write" && WRITE_NEEDS.find((name) => !Object.hasOwn(claims, name));
	return missing ? `ci_rules: a write rule needs the claim ${missing}` : undefined;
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
	if (Date.now() - tried < KEYS_PAUSE) return;
	// Without keys, jobs that arrive together each ask: a Worker's requests cannot wait for one another's fetch.
	if (keys) tried = Date.now();
	try {
		const init: RequestInit = { redirect: "manual", signal: AbortSignal.timeout(5000) };
		const response = await fetch(`${GITLAB}/oauth/discovery/keys`, init);
		if (!response.ok) throw new Error(`status ${response.status}`);
		keys = createLocalJWKSet(await response.json());
		fetched = Date.now();
	} catch (error) {
		console.error(JSON.stringify({ kind: "keys", error: String(error) }));
	}
	tried = Date.now();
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
