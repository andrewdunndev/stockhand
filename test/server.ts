// Starts and stops the program under test, and stands in for GitLab. TARGET is the command to start, and is given
// PORT, STATE (a folder that outlives a restart) and KEYS_URL.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, type JWTHeaderParameters, SignJWT } from "jose";
import type { Ask, Told } from "./worker.ts";

const HOST = "127.0.0.1";
/** The Worker under `wrangler dev`. */
export const WORKER = `node ${join(import.meta.dirname, "start.ts")}`;
const TARGET = process.env.TARGET ?? WORKER;

const running = new Set<ChildProcess>();
/** With its process group, so that nothing it started goes on. Always as hard as a crash. */
function kill(child: ChildProcess) {
	if (!running.delete(child)) return;
	try {
		process.kill(-(child.pid as number), "SIGKILL");
	} catch {
		// It has ended by itself.
	}
}
const folders = new Set<string>();
function leaveNothing() {
	for (const child of running) kill(child);
	for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
}
process.on("exit", leaveNothing);
// Vitest ends a file this way when another one was red, and lets nobody call process.exit.
process.once("SIGTERM", () => {
	leaveNothing();
	process.kill(process.pid, "SIGTERM");
});

/** An empty folder that goes when this process ends. */
export function temporary(): string {
	const folder = mkdtempSync(join(tmpdir(), "stockhand-"));
	folders.add(folder);
	return folder;
}

export async function until<T>(what: string, look: () => Promise<T | undefined | false>, seconds = 60): Promise<T> {
	for (const end = Date.now() + seconds * 1000; Date.now() < end; ) {
		const found = await look();
		if (found) return found;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`waited ${seconds} s in vain: ${what}`);
}

export const freePort = () =>
	new Promise<number>((resolve) => {
		const probe = createTcpServer().listen(0, HOST, () => {
			const { port } = probe.address() as AddressInfo;
			probe.close(() => resolve(port));
		});
	});

/** What a process holds in memory, in bytes. */
export function memory(pid: number) {
	const status = `/proc/${pid}/status`;
	if (existsSync(status)) return Number(/VmRSS:\s+(\d+)/.exec(readFileSync(status, "utf8"))?.[1]) * 1024;
	return Number(execFileSync("ps", ["-o", "rss=", "-p", `${pid}`], { encoding: "utf8" })) * 1024;
}

export type Line = Record<string, unknown>;
export interface Program {
	base: string;
	pid: number;
	/** All that it wrote. */
	output: () => string;
	/** Every JSON object that it wrote on a line of its own. */
	lines: Line[];
	stop: () => Promise<void>;
	/** Asks it to end. Returns its exit code. */
	end: () => Promise<number | null>;
}

/** Runs a server until it answers. */
export async function launch(command: string[], port: number, env: Record<string, string>): Promise<Program> {
	const base = `http://${HOST}:${port}`;
	const [name, ...args] = command;
	const child = spawn(name, args, {
		detached: true, // its own process group
		env: { ...process.env, ...env },
		stdio: ["pipe", "pipe", "pipe"],
	});
	child.on("error", (error) => {
		output += error;
	});
	if (child.pid) running.add(child);
	let output = "";
	const lines: Line[] = [];
	for (const stream of [child.stdout, child.stderr]) {
		let rest = "";
		stream.setEncoding("utf8").on("data", (data: string) => {
			output += data;
			const parts = (rest + data).split("\n");
			rest = parts.pop() ?? "";
			for (const part of parts) {
				try {
					lines.push(JSON.parse(part.slice(part.indexOf("{"), part.lastIndexOf("}") + 1)));
				} catch {
					// Not one of ours.
				}
			}
		});
	}
	await until("the program answers", async () => {
		if (!child.pid || child.exitCode !== null) throw new Error(`the program ended:\n${output.slice(-3000)}`);
		return fetch(`${base}/healthz`).catch(() => undefined);
	});
	const stop = async () => {
		kill(child);
		await until("the program is gone", () =>
			fetch(base).then(
				() => false,
				() => true,
			),
		);
	};
	const end = async () => {
		child.kill("SIGTERM");
		await until("the program ends", async () => child.exitCode !== null || child.signalCode !== null, 15);
		running.delete(child);
		return child.exitCode;
	};
	return { base, pid: child.pid as number, output: () => output, lines, stop, end };
}

// --- GitLab's stand-in: a key made here, and the key set.

const pair = await generateKeyPair("RS256", { extractable: true });
export const { privateKey, publicKey } = pair;
/** No `alg`, so that only the program's own list of algorithms can refuse another one. */
export const jwk = { ...(await exportJWK(publicKey)), kid: "k1", use: "sig" };
export const keySet = (...keys: object[]) => JSON.stringify({ keys });

/** What GitLab says about a push to protected main. */
export const MAIN = {
	project_id: "42",
	ref_path: "refs/heads/main",
	ref_type: "branch",
	ref_protected: "true",
	pipeline_source: "push",
};
/** `now` is the time of whoever checks the token, in seconds. */
export const sign = (
	now: number,
	claims: object,
	header: Partial<JWTHeaderParameters> = {},
	key: CryptoKey | Uint8Array = privateKey,
) =>
	new SignJWT({ iss: "https://gitlab.com", iat: Math.floor(now), exp: Math.floor(now) + 600, ...claims })
		.setProtectedHeader({ alg: "RS256", kid: "k1", ...header })
		.sign(key);

const FOLDER = join(import.meta.dirname, "../migrations");
/** The text of each migration, in order. */
export const MIGRATIONS = readdirSync(FOLDER)
	.sort()
	.map((name) => readFileSync(join(FOLDER, name), "utf8"));

/**
 * The program, its log, its stores and GitLab's keys, all for one test file. The stores have no tables yet. `env` is
 * for this program alone.
 */
export async function start(target = TARGET, env: Record<string, string> = {}) {
	const state = temporary();
	const good = (response: ServerResponse): unknown => response.end(keySet(jwk));
	/** GitLab's side: how it answers, and how often it was asked. */
	const gitlab = { good, answer: good, asked: 0 };
	const keys = createServer((_request, response) => {
		gitlab.asked++;
		// A client may ask again by itself when a connection that it used before breaks.
		response.setHeader("Connection", "close");
		gitlab.answer(response);
	});
	await new Promise<void>((resolve) => keys.listen(0, HOST, resolve));
	const KEYS_URL = `http://${HOST}:${(keys.address() as AddressInfo).port}/`;

	let plan: Pick<Ask, "projects" | "host" | "ahead" | "chance"> = {};
	let program: Program;
	const run = async () => {
		const port = await freePort();
		program = await launch(target.split(" "), port, { PORT: `${port}`, STATE: state, KEYS_URL, ...env });
		await ask({});
	};

	async function ask(question: Ask): Promise<Told> {
		const { projects, host, ahead, chance } = { ...plan, ...question };
		plan = { projects, host, ahead, chance };
		const response = await fetch(`${program.base}/test`, {
			method: "POST",
			body: JSON.stringify({ ...plan, ...question }),
		});
		if (!response.ok) throw new Error(`/test: ${await response.text()}`);
		return (await response.json()) as Told;
	}

	let marks = 0;
	let read = 0;
	const cache = {
		gitlab,
		/** Where its stores are. */
		state,
		ask,
		/** The settings as they were asked for last. */
		plan: () => plan,
		/** The program's clock, in seconds. */
		now: () => Date.now() / 1000 + (plan.ahead ?? 0),
		base: () => program.base,
		pid: () => program.pid,
		output: () => program.output(),
		/** What was logged since `forget`. */
		async lines(): Promise<Line[]> {
			const mark = ++marks;
			await ask({ mark });
			const there = async () => program.lines.filter((line) => line.mark === mark).length === 2;
			await until("the log is read", there, 10).catch((error) => {
				throw new Error(`${error.message}, the program's last words:\n${program.output().slice(-3000)}`);
			});
			return program.lines.slice(read).filter((line) => line.mark === undefined);
		},
		async forget() {
			await cache.lines();
			read = program.lines.length;
		},
		/**
		 * What breaks the invariant: every file that a result names has a row at least as recently used, and every
		 * key has its object.
		 */
		async broken(project = "one") {
			const { rows, objects } = await ask({
				project,
				sql: [
					`SELECT r.hash AS result, j.value AS file, NULL AS key FROM results r, json_each(r.files) j
					LEFT JOIN files f ON f.hash = j.value WHERE f.hash IS NULL OR f.used < r.used
					UNION ALL SELECT NULL, hash, key FROM files WHERE key IS NOT NULL`,
				],
			});
			return rows.filter(({ key }) => !key || !objects.includes(String(key)));
		},
		/** A crash, and a new process with the same stores and settings. Only here may the clock go back. */
		async restart(ahead = plan.ahead) {
			await program.stop();
			plan.ahead = ahead;
			await run();
			await cache.forget();
		},
		async stop() {
			await program.stop();
			keys.closeAllConnections();
			keys.close();
		},
	};
	await run();
	return cache;
}
