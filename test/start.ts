// Runs test/worker.ts for the suite, on PORT, with its stores in STATE and GitLab's keys at KEYS_URL.
// SOURCE names a changed copy of this repository to run instead.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const PROJECTS = ["one", "two", "my-app", "usage", "old"];

export const WRANGLER = join(ROOT, "node_modules/.bin/wrangler");
/** Tells nobody that it runs, and asks nobody anything. */
export const QUIET = {
	CI: "true",
	WRANGLER_SEND_METRICS: "false",
	WRANGLER_HIDE_BANNER: "true",
	CLOUDFLARE_CF_FETCH_ENABLED: "false",
};

/** Writes the settings of a Worker with a pair of stores for each project. Returns the arguments that name them. */
export function configure(folder: string, main: string, vars: object, projects = PROJECTS): string[] {
	const shipped = JSON.parse(readFileSync(join(ROOT, "wrangler.jsonc"), "utf8"));
	const names = projects.map((name) => [name, name.toUpperCase().replaceAll("-", "_")]);
	const config = {
		...{ ...shipped, $schema: undefined, main, vars },
		d1_databases: names.map(([name, suffix]) => ({
			...{ binding: `DB_${suffix}`, database_name: name, database_id: name },
			migrations_dir: join(ROOT, "migrations"),
		})),
		r2_buckets: names.map(([name, suffix]) => ({ binding: `BUCKET_${suffix}`, bucket_name: name })),
	};
	const path = join(folder, "wrangler.json");
	writeFileSync(path, JSON.stringify(config));
	return ["--config", path, "--persist-to", join(folder, "stores")];
}

/** The arguments of a Worker that runs here. */
export const dev = (port: string, args: string[]) => ["dev", "--local", "--ip", "127.0.0.1", "--port", port, ...args];

if (import.meta.main) {
	const { PORT = "8787", STATE = "", KEYS_URL, SOURCE = ROOT } = process.env;
	const args = dev(PORT, configure(STATE, join(SOURCE, "test/worker.ts"), { KEYS_URL }));
	const child = spawn(WRANGLER, args, {
		cwd: STATE,
		env: { ...process.env, ...QUIET },
		stdio: ["ignore", "inherit", "inherit"],
	});
	child.on("exit", (code) => process.exit(code ?? 1));
	// The runner holds the other end. When it dies in any way, nothing may stay behind.
	process.stdin.on("end", () => child.kill()).resume();
}
