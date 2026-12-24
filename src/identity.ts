import { sha256 } from "./cache";

export interface Config {
	max_bytes?: number;
	max_puts?: number;
	readers?: { name: string; sha256: string }[];
}

export interface Identity {
	name: string;
	access: "read" | "write";
}

export type Identify = (request: Request, config: Config) => Promise<Identity | null>;

/** Who sent this request, or null. */
export const identify: Identify = async (request, config) => {
	const token = password(request.headers.get("Authorization"));
	if (!token) return null;
	const hash = await sha256(new TextEncoder().encode(token));
	const reader = config.readers?.find((reader) => reader.sha256 === hash);
	if (reader) return { name: reader.name, access: "read" };
	// CI goes here: a verified ID token that matches one of the project's rules. It is
	// the only thing that may ever answer "write", so until it exists nobody can.
	return null;
};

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
