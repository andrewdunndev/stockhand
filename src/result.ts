// Finds the files that an ActionResult or a Tree names (Bazel's Remote Execution API v2).
//
// The wire format is read by hand. It is frozen, only one of its six types matters
// here, and we need hashes, not objects. A library would bring a dependency to keep
// current, and either generated code or this same loop over its reader.

/** The bytes are not the message they should be. */
export class Malformed extends Error {}

const HASH = /^[0-9a-f]{64}$/;

/** Every length-delimited field of a message, in order. Throws `Malformed` if it is not a message. */
function* fields(message: Uint8Array): Generator<[field: number, value: Uint8Array]> {
	let at = 0;
	const take = (length: number) => {
		if (at + length > message.length) throw new Malformed("the message ends early");
		at += length;
		return message.subarray(at - length, at);
	};
	const varint = () => {
		let value = 0;
		for (let shift = 0; shift < 70; shift += 7) {
			const [byte] = take(1);
			value += (byte & 127) * 2 ** shift;
			if (byte < 128) return value;
		}
		throw new Malformed("a number is too long");
	};
	while (at < message.length) {
		const tag = varint();
		const field = Math.floor(tag / 8);
		if (field === 0) throw new Malformed("field 0 does not exist");
		if (tag % 8 === 0) varint();
		else if (tag % 8 === 1) take(8);
		else if (tag % 8 === 2) yield [field, take(varint())];
		else if (tag % 8 === 5) take(4);
		else throw new Malformed("unknown wire type");
	}
}

/** Digest: hash = 1. */
function hashOf(digest: Uint8Array): string {
	let hash = "";
	for (const [field, value] of fields(digest)) if (field === 1) hash = new TextDecoder().decode(value);
	if (!HASH.test(hash)) throw new Malformed("a digest has no SHA-256");
	return hash;
}

/** The digest an entry carries. An entry without one names a file nobody could fetch, so it is refused. */
function digestIn(entry: Uint8Array, digestField: number): string[] {
	const hashes = [];
	for (const [field, value] of fields(entry)) if (field === digestField) hashes.push(hashOf(value));
	if (hashes.length === 0) throw new Malformed("an entry has no digest");
	return hashes;
}

/** ActionResult: output_files = 2 (digest = 2), output_directories = 3 (tree_digest = 3), stdout_digest = 6, stderr_digest = 8. */
export function readResult(message: Uint8Array): { files: string[]; trees: string[] } {
	const files: string[] = [];
	const trees: string[] = [];
	for (const [field, value] of fields(message)) {
		if (field === 2) files.push(...digestIn(value, 2));
		else if (field === 3) trees.push(...digestIn(value, 3));
		else if (field === 6 || field === 8) files.push(hashOf(value));
	}
	return { files, trees };
}

/** Tree: root = 1, children = 2, both Directory: files = 1 (digest = 2). */
export function readTree(message: Uint8Array): string[] {
	const files: string[] = [];
	for (const [field, directory] of fields(message)) {
		if (field !== 1 && field !== 2) continue;
		for (const [inner, file] of fields(directory)) if (inner === 1) files.push(...digestIn(file, 2));
	}
	return files;
}
