// A cloud for a site to stand in front of: the real Worker, and before it a proxy that sees every request and fails as
// it is told. And a site before that, which is the program under test.
import { createHash, generateKeyPairSync, sign as signBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import {
	createServer,
	type IncomingHttpHeaders,
	type OutgoingHttpHeaders,
	request,
	type ServerResponse,
} from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { start, temporary, WORKER } from "./server.ts";

const HOST = "127.0.0.1";

export interface Seen {
	method: string;
	path: string;
	headers: IncomingHttpHeaders;
	/** Of the request. */
	bytes: number;
}

/** What the proxy does instead of handing on what the Worker says. */
export interface Fault {
	/** Only to requests with this method, whose path ends so, and with this login. */
	method?: string;
	path?: string;
	login?: string;
	/** Answers this itself, and does not ask the Worker. */
	answer?: { status: number; headers?: OutgoingHttpHeaders; body?: string | Uint8Array };
	/** Makes another body of the answer's: a shorter, a longer or a wrong one. */
	change?: (body: Buffer) => Buffer;
	/** Sends nothing more, but keeps the connection: before the head, or after half of the body. */
	stall?: "head" | "body";
	/** The same, and closes it. */
	close?: "head" | "body";
	/** Milliseconds before the head. */
	wait?: number;
	/** Milliseconds between two pieces of the body. */
	trickle?: number;
	/** The bytes of a piece, else one. */
	piece?: number;
	/** Gives its `answer` before it has read the request's body, and then reads on or closes the connection. */
	early?: "read" | "close";
	/** After a part of the request's body it reads no more, or closes the connection. */
	within?: "stall" | "close";
	/** Milliseconds after each piece of the request's body. */
	slow?: number;
}

/** The epoch that the proxy's own answers have if they are to look like the Worker's. */
export const EPOCH = { "X-Stockhand-Epoch": "e1" };

export async function startCloud() {
	const worker = await start(WORKER);
	const seen: Seen[] = [];
	let faults: Fault[] = [];

	const proxy = createServer(async (incoming, outgoing) => {
		const { method = "", url: path = "", headers } = incoming;
		const now =
			faults.find((fault) => {
				const { path: end = "", login = headers.authorization } = fault;
				return (fault.method ?? method) === method && path.endsWith(end) && login === headers.authorization;
			}) ?? {};
		if (now.early) {
			seen.push({ method, path, headers, bytes: 0 });
			outgoing.writeHead(now.answer?.status ?? 0, now.answer?.headers).end(now.answer?.body);
			if (now.early === "close") setTimeout(() => incoming.socket.destroy(), 100);
			else incoming.on("error", () => {}).resume();
			return;
		}
		const chunks: Buffer[] = [];
		try {
			for await (const chunk of incoming) {
				chunks.push(chunk);
				if (now.within === "close") return void incoming.socket.destroy();
				if (now.within === "stall") return void (await new Promise((resolve) => incoming.socket.on("close", resolve)));
				if (now.slow) await new Promise((resolve) => setTimeout(resolve, now.slow));
			}
		} catch {
			return; // The site has broken it off.
		}
		const sent = Buffer.concat(chunks);
		seen.push({ method, path, headers, bytes: sent.length });
		if (now.stall === "head") return;
		if (now.close === "head") return void outgoing.destroy();
		if (now.wait) await new Promise((resolve) => setTimeout(resolve, now.wait));
		const { answer } = now;
		const {
			status,
			headers: named,
			body,
		} = answer
			? { headers: {}, ...answer, body: Buffer.from(answer.body ?? "") }
			: await pass(method, path, headers, sent);
		outgoing.writeHead(status, named);
		await give(outgoing, now.change ? now.change(body) : body, now);
	});

	async function pass(method: string, path: string, headers: IncomingHttpHeaders, sent: Buffer) {
		const { promise, resolve, reject } = Promise.withResolvers<{
			status: number;
			headers: OutgoingHttpHeaders;
			body: Buffer;
		}>();
		const passed = request(worker.base() + path, {
			method,
			headers: { ...headers, connection: "close" },
			agent: false,
		});
		passed.on("error", reject).on("response", async (response) => {
			const chunks: Buffer[] = [];
			for await (const chunk of response) chunks.push(chunk);
			const { connection, "keep-alive": _, "content-length": __, "transfer-encoding": ___, ...rest } = response.headers;
			resolve({ status: response.statusCode ?? 0, headers: rest, body: Buffer.concat(chunks) });
		});
		passed.end(sent);
		return promise;
	}

	async function give(outgoing: ServerResponse, body: Buffer, { stall, close, trickle, piece = 1 }: Fault) {
		if (stall || close) {
			outgoing.write(body.subarray(0, body.length / 2), () => close && outgoing.destroy());
			return;
		}
		if (trickle !== undefined) {
			for (let at = 0; at < body.length; at += piece) {
				outgoing.write(body.subarray(at, at + piece));
				await new Promise((resolve) => setTimeout(resolve, trickle));
			}
			return void outgoing.end();
		}
		outgoing.end(body);
	}

	await new Promise<void>((resolve) => proxy.listen(0, HOST, resolve));
	return {
		worker,
		url: `http://${HOST}:${(proxy.address() as AddressInfo).port}`,
		/** Every request in the order it arrived, once it was there as a whole. */
		seen,
		/** From now on. The first that fits a request holds. */
		fail(...next: Fault[]) {
			faults = next;
		},
		connections: promisify(proxy.getConnections.bind(proxy)),
		/** Breaks off all connections. */
		drop: () => proxy.closeAllConnections(),
		async stop() {
			proxy.close();
			proxy.closeAllConnections();
			await worker.stop();
		},
	};
}

/** The program under test as a site in front of `url`, with this in its door file. */
export async function startSite(url: string, door?: string) {
	const env: Record<string, string> = { CLOUD_URL: url };
	if (door !== undefined) {
		env.DOOR_FILE = join(temporary(), "door");
		writeFileSync(env.DOOR_FILE, door);
	}
	return start(undefined, env);
}

// --- A server whose certificate nobody else has signed.

const der = (tag: number, ...parts: (Buffer | string)[]) => {
	const body = Buffer.concat(parts.map((part) => Buffer.from(part)));
	const { length } = body;
	const size = length < 128 ? [length] : [0x82, length >> 8, length & 255];
	return Buffer.concat([Buffer.of(tag, ...size), body]);
};
const hex = (text: string) => Buffer.from(text, "hex");

/** A certificate for 127.0.0.1 until 2049, right in all but who signed it. */
function certificate() {
	const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const algorithm = der(0x30, hex("06092a864886f70d01010b0500")); // sha256WithRSAEncryption
	const name = der(0x30, der(0x31, der(0x30, hex("0603550403"), der(0x0c, "nobody"))));
	const names = der(0x30, hex("0603551d11"), der(0x04, der(0x30, der(0x87, Buffer.of(127, 0, 0, 1)))));
	const content = der(
		0x30,
		...[hex("a003020102"), hex("020101"), algorithm, name],
		der(0x30, der(0x17, "200101000000Z"), der(0x17, "491231235959Z")),
		...[name, publicKey.export({ type: "spki", format: "der" }), der(0xa3, der(0x30, names))],
	);
	const signature = der(0x03, Buffer.of(0), signBytes("sha256", content, privateKey));
	const cert = der(0x30, content, algorithm, signature).toString("base64");
	return {
		cert: `-----BEGIN CERTIFICATE-----\n${cert.replace(/.{64}/g, "$&\n")}\n-----END CERTIFICATE-----\n`,
		key: privateKey.export({ type: "pkcs8", format: "pem" }),
	};
}

/** It answers any request with an epoch. */
export async function startImpostor() {
	const seen: string[] = [];
	const { cert, key } = certificate();
	const server = createTlsServer({ cert, key }, (incoming, outgoing) => {
		seen.push(`${incoming.method} ${incoming.url}`);
		outgoing.writeHead(200, EPOCH).end("false");
	});
	await new Promise<void>((resolve) => server.listen(0, HOST, resolve));
	const stop = () => {
		server.close();
		server.closeAllConnections();
	};
	return { url: `https://${HOST}:${(server.address() as AddressInfo).port}`, cert, seen, stop };
}

export const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
