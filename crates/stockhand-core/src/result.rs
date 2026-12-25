//! Finds the files that an ActionResult or a Tree names (Bazel's Remote Execution API v2).
//!
//! The wire format is read by hand. It is frozen, only one of its six types matters here, and we need hashes, not
//! objects.

use std::collections::{BTreeSet, HashSet};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;

/// The bytes are not the message they should be.
#[derive(Debug)]
pub struct Malformed(pub &'static str);
type Result<T> = std::result::Result<T, Malformed>;

const VARINT: u64 = 0;
const BYTES: u64 = 2;

pub fn is_hash(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Every field of one wire type, in order, each with its number.
struct Fields<'a> {
    rest: &'a [u8],
    wanted: u64,
}

fn fields(message: &[u8]) -> Fields<'_> {
    Fields {
        rest: message,
        wanted: BYTES,
    }
}

impl<'a> Fields<'a> {
    fn take(&mut self, length: u64) -> Result<&'a [u8]> {
        let length = usize::try_from(length).unwrap_or(usize::MAX);
        let (taken, rest) = self
            .rest
            .split_at_checked(length)
            .ok_or(Malformed("the message ends early"))?;
        self.rest = rest;
        Ok(taken)
    }

    fn varint(&mut self) -> Result<u64> {
        let mut value = 0;
        for shift in (0..70).step_by(7) {
            let byte = self.take(1)?.first().copied().unwrap_or_default();
            // The tenth byte has room for one bit. Bazel's parser ignores the others.
            if shift == 63 && byte != 1 {
                break;
            }
            value |= u64::from(byte & 127) << shift;
            if byte < 128 {
                return Ok(value);
            }
        }
        Err(Malformed("a number is too long"))
    }

    fn field(&mut self) -> Result<Option<(u64, &'a [u8])>> {
        while !self.rest.is_empty() {
            let tag = self.varint()?;
            // Bazel's parser would cut it to 32 bits, and see a field that we do not.
            if tag > 0xffff_ffff {
                return Err(Malformed("a tag is too long"));
            }
            let field = tag / 8;
            if field == 0 {
                return Err(Malformed("field 0 does not exist"));
            }
            let start = self.rest;
            let value = match tag % 8 {
                VARINT => {
                    self.varint()?;
                    start.get(..start.len() - self.rest.len()).unwrap_or_default()
                }
                1 => self.take(8)?,
                BYTES => {
                    let length = self.varint()?;
                    self.take(length)?
                }
                5 => self.take(4)?,
                _ => return Err(Malformed("unknown wire type")),
            };
            if tag % 8 == self.wanted {
                return Ok(Some((field, value)));
            }
        }
        Ok(None)
    }
}

impl<'a> Iterator for Fields<'a> {
    type Item = Result<(u64, &'a [u8])>;
    fn next(&mut self) -> Option<Self::Item> {
        self.field().transpose()
    }
}

struct Digest {
    hash: String,
    size: u64,
}

/// Digest: hash = 1, size_bytes = 2.
fn digest_of(digest: &[u8]) -> Result<Digest> {
    let hash = last_text(digest, 1)?;
    if !is_hash(&hash) {
        return Err(Malformed("a digest has no SHA-256"));
    }
    let size = number(digest, 2)?;
    Ok(Digest { hash, size })
}

/// The digest an entry carries. An entry without one names a file nobody could fetch, so it is refused.
fn digests_in(entry: &[u8], digest_field: u64) -> Result<Vec<Digest>> {
    let mut digests = vec![];
    for field in fields(entry) {
        let (field, value) = field?;
        if field == digest_field {
            digests.push(digest_of(value)?);
        }
    }
    if digests.is_empty() {
        return Err(Malformed("an entry has no digest"));
    }
    Ok(digests)
}

/// The last value of a text field, or ''. Refuses what is not UTF-8, as Bazel does, and keeps a byte order mark: two
/// names that differ must not look alike.
fn last_text(message: &[u8], wanted: u64) -> Result<String> {
    let mut found = "";
    for field in fields(message) {
        let (field, value) = field?;
        if field == wanted {
            found = std::str::from_utf8(value).map_err(|_| Malformed("a text is not UTF-8"))?;
        }
    }
    Ok(found.into())
}

/// The last value of a number field, or 0.
fn number(message: &[u8], wanted: u64) -> Result<u64> {
    let mut found = 0;
    let numbers = Fields {
        rest: message,
        wanted: VARINT,
    };
    for field in numbers {
        let (field, bytes) = field?;
        if field == wanted {
            found = bytes
                .iter()
                .rev()
                .fold(0, |sum: u64, byte| sum << 7 | u64::from(byte & 127));
        }
    }
    Ok(found)
}

#[derive(Default)]
pub struct Read {
    pub files: Vec<String>,
    pub trees: Vec<String>,
    pub paths: Vec<String>,
    /// One line for each thing that another run of the action must repeat.
    pub outputs: Vec<String>,
}

/// ActionResult: output_files = 2 (path = 1, digest = 2, is_executable = 4, contents = 5), output_directories = 3
/// (path = 1, tree_digest = 3), exit_code = 4, stdout_digest = 6, stderr_digest = 8. Symlinks (path = 1, target = 2)
/// stand in output_file_symlinks = 10, output_directory_symlinks = 11 and output_symlinks = 12, and may stand in two
/// of them.
pub fn read_result(message: &[u8]) -> Result<Read> {
    let mut read = Read::default();
    let mut paths = BTreeSet::new();
    let mut seen = HashSet::new();
    let mut add = |line: String| {
        if seen.insert(line.clone()) {
            read.outputs.push(line);
        }
    };
    add(format!("exit code {}", number(message, 4)? as i32));
    // With the size: at 0, Bazel makes an empty file and never looks at the hash.
    let contents = |digests: &[Digest]| {
        let each = digests
            .iter()
            .map(|Digest { hash, size }| format!("{hash}, {size} bytes"));
        each.collect::<Vec<_>>().join(", ")
    };
    let mut output = |entry: &[u8], what: String| -> Result<()> {
        let path = last_text(entry, 1)?;
        add(format!("{path}: {what}"));
        paths.insert(path);
        Ok(())
    };
    for field in fields(message) {
        let (field, value) = field?;
        match field {
            2 => {
                let digests = digests_in(value, 2)?;
                read.files.extend(digests.iter().map(|digest| digest.hash.clone()));
                // Bazel may take a file from here, and then does not check it against the hash.
                let mut inline = String::new();
                for field in fields(value) {
                    let (inner, bytes) = field?;
                    if inner == 5 {
                        inline = match bytes {
                            [] => String::new(),
                            _ => format!(", inline {}", STANDARD.encode(bytes)),
                        };
                    }
                }
                let kind = if number(value, 4)? != 0 { "executable" } else { "file" };
                output(value, format!("{kind} {}{inline}", contents(&digests)))?;
            }
            3 => {
                let digests = digests_in(value, 3)?;
                read.trees.extend(digests.iter().map(|digest| digest.hash.clone()));
                output(value, format!("directory {}", contents(&digests)))?;
            }
            6 | 8 => read.files.push(digest_of(value)?.hash),
            10..=12 => output(value, format!("symlink to {}", last_text(value, 2)?))?,
            _ => {}
        }
    }
    read.paths = paths.into_iter().collect();
    sort(&mut read.paths);
    Ok(read)
}

/// As JavaScript sorts, so that both programs write the same.
fn sort(texts: &mut [String]) {
    texts.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
}

/// Lines that only one of two results has, each with whose it is: as JSON of at most 4 KB, or None if there are none.
pub fn difference(first: &Read, later: &Read) -> Option<String> {
    let only = |one: &Read, other: &Read, whose: &'static str| {
        let others: HashSet<&String> = other.outputs.iter().collect();
        let lines = one.outputs.iter().filter(|line| !others.contains(line));
        lines.map(|line| (cut(line), whose)).collect::<Vec<_>>()
    };
    let mut lines = only(first, later, "first");
    lines.extend(only(later, first, "later"));
    lines.sort_by_cached_key(|(line, whose)| format!("{line},{whose}").encode_utf16().collect::<Vec<_>>());
    if lines.is_empty() {
        return None;
    }
    let mut json = String::new();
    for (line, whose) in lines {
        let one = serde_json::Value::from(vec![line, whose.into()]).to_string();
        let more = match json.strip_suffix(']') {
            Some(before) => format!("{before},{one}]"),
            None => format!("[{one}]"),
        };
        if more.len() > 4096 {
            break;
        }
        json = more;
    }
    Some(json)
}

/// The first 500 characters, as JavaScript counts them.
fn cut(line: &str) -> String {
    let mut length = 0;
    let fits = |char: &char| {
        length += char.len_utf16();
        length <= 500
    };
    line.chars().take_while(fits).collect()
}

/// Tree: root = 1, children = 2, both Directory: files = 1 (digest = 2).
pub fn read_tree(message: &[u8]) -> Result<Vec<String>> {
    let mut files = vec![];
    for field in fields(message) {
        let (field, directory) = field?;
        if field != 1 && field != 2 {
            continue;
        }
        for field in fields(directory) {
            let (inner, file) = field?;
            if inner == 1 {
                files.extend(digests_in(file, 2)?.into_iter().map(|digest| digest.hash));
            }
        }
    }
    Ok(files)
}
