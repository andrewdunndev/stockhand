// Writes the few protobuf messages the tests send.

const text = (value: string) => new TextEncoder().encode(value);

export function field(number: number, ...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const length = parts.reduce((sum, part) => sum + part.length, 0);
	const head = [number * 8 + 2];
	let rest = length;
	for (; rest > 127; rest = Math.floor(rest / 128)) head.push((rest % 128) + 128);
	return join(new Uint8Array([...head, rest]), ...parts);
}

export function join(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

const digest = (hash: string) => field(1, text(hash));

export const actionResult = (files: string[], trees: string[] = [], note = "") =>
	join(
		...files.map((hash) => field(2, field(1, text("out")), field(2, digest(hash)))),
		...trees.map((hash) => field(3, field(1, text("dir")), field(3, digest(hash)))),
		field(5, text(note)),
	);

/** A Tree whose root and one child hold the files. `name` is the first file's, to make a tree as large as needed. */
export function tree(files: string[], name = "file"): Uint8Array<ArrayBuffer> {
	const nodes = files.map((hash, i) => field(1, field(1, text(i ? "file" : name)), field(2, digest(hash))));
	return join(field(1, ...nodes.slice(0, 1)), field(2, ...nodes.slice(1)));
}
