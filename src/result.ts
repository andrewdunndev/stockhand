// Finds the files that an ActionResult or a Tree names (Bazel's Remote Execution API v2).
//
// The wire format is read by hand. It is frozen, only one of its six types matters
// here, and we need hashes, not objects. A library would bring a dependency to keep
// current, and either generated code or this same loop over its reader.

/** The bytes are not the message they should be. */
export class Malformed extends Error {}

const HASH = /^[0-9a-f]{64}$/;

const BYTES = 2;
const VARINT = 0;

/** Every field of one wire type, in order. Throws `Malformed` if it is not a message. */
function* fields(message: Uint8Array, wanted = BYTES): Generator<[field: number, value: Uint8Array]> {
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
			// The tenth byte has room for one bit. Bazel's parser ignores the others.
			if (shift === 63 && byte !== 1) break;
			value += (byte & 127) * 2 ** shift;
			if (byte < 128) return value;
		}
		throw new Malformed("a number is too long");
	};
	while (at < message.length) {
		const tag = varint();
		// Bazel's parser would cut it to 32 bits, and see a field that we do not.
		if (tag > 0xffffffff) throw new Malformed("a tag is too long");
		const field = Math.floor(tag / 8);
		if (field === 0) throw new Malformed("field 0 does not exist");
		const start = at;
		if (tag % 8 === VARINT) {
			varint();
			if (wanted === VARINT) yield [field, message.subarray(start, at)];
		} else if (tag % 8 === 1) take(8);
		else if (tag % 8 === BYTES) {
			const value = take(varint());
			if (wanted === BYTES) yield [field, value];
		} else if (tag % 8 === 5) take(4);
		else throw new Malformed("unknown wire type");
	}
}

interface Digest {
	hash: string;
	size: bigint;
}

/** Digest: hash = 1, size_bytes = 2. */
function digestOf(digest: Uint8Array): Digest {
	let hash = "";
	for (const [field, value] of fields(digest)) if (field === 1) hash = text(value);
	if (!HASH.test(hash)) throw new Malformed("a digest has no SHA-256");
	return { hash, size: number(digest, 2) };
}

/** The digest an entry carries. An entry without one names a file nobody could fetch, so it is refused. */
function digestsIn(entry: Uint8Array, digestField: number): Digest[] {
	const digests = [];
	for (const [field, value] of fields(entry)) if (field === digestField) digests.push(digestOf(value));
	if (digests.length === 0) throw new Malformed("an entry has no digest");
	return digests;
}

/** Refuses what is not UTF-8, as Bazel does, and keeps a byte order mark: two names that differ must not look alike. */
function text(value: Uint8Array): string {
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value);
	} catch {
		throw new Malformed("a text is not UTF-8");
	}
}

/** The last value of a number field, or 0. */
function number(message: Uint8Array, wanted: number): bigint {
	let found = 0n;
	for (const [field, bytes] of fields(message, VARINT)) {
		if (field === wanted) found = bytes.reduceRight((sum, byte) => sum * 128n + BigInt(byte & 127), 0n);
	}
	return found;
}

export interface Result {
	files: string[];
	trees: string[];
	paths: string[];
	/** One line for each thing that another run of the action must repeat. */
	outputs: string[];
}

/**
 * ActionResult: output_files = 2 (path = 1, digest = 2, is_executable = 4, contents = 5), output_directories = 3 (path = 1,
 * tree_digest = 3), exit_code = 4, stdout_digest = 6, stderr_digest = 8. Symlinks (path = 1, target = 2) stand in
 * output_file_symlinks = 10, output_directory_symlinks = 11 and output_symlinks = 12, and may stand in two of them.
 */
export function readResult(message: Uint8Array): Result {
	const files: string[] = [];
	const trees: string[] = [];
	const paths = new Set<string>();
	const outputs = new Set([`exit code ${BigInt.asIntN(32, number(message, 4))}`]);
	// With the size: at 0, Bazel makes an empty file and never looks at the hash.
	const contents = (digests: Digest[]) => digests.map(({ hash, size }) => `${hash}, ${size} bytes`).join(", ");
	const output = (entry: Uint8Array, what: string) => {
		let path = "";
		for (const [field, value] of fields(entry)) if (field === 1) path = text(value);
		paths.add(path);
		outputs.add(`${path}: ${what}`);
	};
	for (const [field, value] of fields(message)) {
		if (field === 2) {
			const digests = digestsIn(value, 2);
			files.push(...digests.map(({ hash }) => hash));
			// Bazel may take a file from here, and then does not check it against the hash.
			let inline = "";
			for (const [inner, bytes] of fields(value)) {
				if (inner === 5) inline = bytes.length ? `, inline ${bytes.toBase64()}` : "";
			}
			output(value, `${number(value, 4) ? "executable" : "file"} ${contents(digests)}${inline}`);
		} else if (field === 3) {
			const digests = digestsIn(value, 3);
			trees.push(...digests.map(({ hash }) => hash));
			output(value, `directory ${contents(digests)}`);
		} else if (field === 6 || field === 8) files.push(digestOf(value).hash);
		else if (field >= 10 && field <= 12) {
			let target = "";
			for (const [inner, bytes] of fields(value)) if (inner === 2) target = text(bytes);
			output(value, `symlink to ${target}`);
		}
	}
	return { files, trees, paths: [...paths].sort(), outputs: [...outputs] };
}

/** Lines that only one of two results has, each with whose it is: as JSON of at most 4 KB, or null if there are none. */
export function difference(first: Result, later: Result): string | null {
	const only = (one: Result, other: Result, whose: string) => {
		const others = new Set(other.outputs);
		return one.outputs.filter((line) => !others.has(line)).map((line) => [line.slice(0, 500), whose]);
	};
	const lines = [...only(first, later, "first"), ...only(later, first, "later")].sort();
	if (!lines.length) return null;
	let json = "";
	for (let count = 1; count <= lines.length; count++) {
		const more = JSON.stringify(lines.slice(0, count));
		if (new TextEncoder().encode(more).length > 4096) break;
		json = more;
	}
	return json;
}

/** Tree: root = 1, children = 2, both Directory: files = 1 (digest = 2). */
export function readTree(message: Uint8Array): string[] {
	const files: string[] = [];
	for (const [field, directory] of fields(message)) {
		if (field !== 1 && field !== 2) continue;
		for (const [inner, file] of fields(directory)) {
			if (inner === 1) files.push(...digestsIn(file, 2).map(({ hash }) => hash));
		}
	}
	return files;
}
