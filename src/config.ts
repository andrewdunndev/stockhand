/** A CI job gets `access` when its ID token has every one of `claims`. */
export interface CiRule {
	issuer: string;
	claims: Record<string, string>;
	access: "read" | "write";
}

export interface Config {
	max_bytes?: number;
	max_puts?: number;
	max_requests?: number;
	max_rows?: number;
	readers?: { name: string; sha256: string; max_requests_day?: number }[];
	ci_rules?: CiRule[];
	farm?: { member: string; runners: number[]; max_requests_day?: number; max_rows_day?: number }[];
	removed?: string[];
}

const KEYS = ["max_bytes", "max_puts", "max_requests", "max_rows", "readers", "ci_rules", "farm", "removed"];
/** A member's name goes into a header, and '!' and '*' mean something in the database. */
const MEMBER = /^[A-Za-z0-9][\w.-]*$/;
/** Whose requests the database counts under names of its own. */
const TAKEN = ["*", "ci"];

/** What is wrong with a project's settings, if anything. `ci_rules` are checked where they are used. */
export function mistakeIn(config: Config): string | undefined {
	return (
		unknownKey("it", config, KEYS) ??
		notWhole("", config, KEYS.slice(0, 4)) ??
		["readers", "farm", "removed"]
			.filter((key) => !Array.isArray(config[key as keyof Config] ?? []))
			.map((key) => `${key} must be a list`)[0] ??
		mistakeInReaders(config.readers ?? []) ??
		mistakeInFarm(config.farm ?? [], config.removed ?? [])
	);
}

function mistakeInReaders(readers: NonNullable<Config["readers"]>): string | undefined {
	for (const reader of readers) {
		const wrong =
			unknownKey("a reader", reader, ["name", "sha256", "max_requests_day"]) ??
			notWhole("readers: ", reader, ["max_requests_day"]);
		if (wrong) return wrong;
		if (typeof reader.name !== "string" || !reader.name) return "readers: each needs a name";
		if (TAKEN.includes(reader.name)) return `readers: ${reader.name} is taken, use another name`;
	}
}

function mistakeInFarm(farm: NonNullable<Config["farm"]>, removed: string[]): string | undefined {
	const members = new Set<string>();
	const runners = new Set<number>();
	for (const one of farm) {
		const wrong =
			unknownKey("a farm member", one, ["member", "runners", "max_requests_day", "max_rows_day"]) ??
			notWhole("farm: ", one, ["max_requests_day", "max_rows_day"]);
		if (wrong) return wrong;
		if (!isMember(one.member)) return badName("farm", one.member);
		if (members.has(one.member)) return `farm: ${one.member} is there twice, list all runners in one entry`;
		if (removed.includes(one.member)) return `${one.member} is in farm and in removed, take the name out of one`;
		members.add(one.member);
		if (!Array.isArray(one.runners) || !one.runners.every(Number.isSafeInteger)) {
			return `farm: runners of ${one.member} must be a list of runner IDs, as numbers without quotes`;
		}
		for (const runner of one.runners) {
			if (runners.has(runner)) return `farm: runner ${runner} is there twice, it can belong to one member only`;
			runners.add(runner);
		}
	}
	const wrong = removed.find((name) => !isMember(name));
	return wrong === undefined ? undefined : badName("removed", wrong);
}

const isMember = (name: unknown) => typeof name === "string" && MEMBER.test(name) && !TAKEN.includes(name);
const badName = (key: string, name: unknown) =>
	`${key}: ${JSON.stringify(name)} cannot be a member, use letters, digits, dots, dashes and underscores, and not ci`;

function unknownKey(what: string, value: object, known: string[]): string | undefined {
	if (typeof value !== "object" || !value) return `${what} must be a JSON object`;
	const unknown = Object.keys(value).find((key) => !known.includes(key));
	return unknown === undefined ? undefined : `${what} has only the keys ${known.join(", ")}, not ${unknown}`;
}

function notWhole(where: string, value: object, keys: string[]): string | undefined {
	const wrong = keys.find((key) => {
		const number = (value as Record<string, unknown>)[key];
		return number !== undefined && !Number.isSafeInteger(number);
	});
	return wrong && `${where}${wrong} must be a whole number`;
}
