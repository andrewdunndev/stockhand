//! Writes the few protobuf messages the tests send, as `test/messages.ts`.

fn field(number: u8, parts: &[&[u8]]) -> Vec<u8> {
    let bytes = parts.concat();
    let mut out = vec![number * 8 + 2];
    let mut rest = bytes.len();
    while rest > 127 {
        out.push((rest % 128) as u8 + 128);
        rest /= 128;
    }
    out.push(rest as u8);
    out.extend(bytes);
    out
}

/// A name in field 1 and a digest in field `at`.
fn named(name: &str, at: u8, hash: &str) -> Vec<u8> {
    let digest = field(1, &[hash.as_bytes()]);
    [field(1, &[name.as_bytes()]), field(at, &[&digest])].concat()
}

/// An ActionResult.
pub fn action_result(files: &[String], trees: &[String], note: &str) -> Vec<u8> {
    let files = files.iter().map(|hash| field(2, &[&named("out", 2, hash)]));
    let trees = trees.iter().map(|hash| field(3, &[&named("dir", 3, hash)]));
    let mut out = files.chain(trees).collect::<Vec<_>>().concat();
    out.extend(field(5, &[note.as_bytes()]));
    out
}

/// An ActionResult with one file, and its size.
pub fn sized_result(hash: &str, size: usize) -> Vec<u8> {
    let mut digest = field(1, &[hash.as_bytes()]);
    digest.push(2 * 8);
    let mut rest = size;
    while rest > 127 {
        digest.push((rest % 128) as u8 + 128);
        rest /= 128;
    }
    digest.push(rest as u8);
    field(2, &[&field(1, &[b"out"]), &field(2, &[&digest])])
}

/// A Tree whose root and one child hold the files. `name` is the first file's, to make a tree as large as needed.
pub fn tree(files: &[String], name: &str) -> Vec<u8> {
    let node = |(i, hash): (usize, &String)| field(1, &[&named(if i == 0 { name } else { "file" }, 2, hash)]);
    let nodes: Vec<_> = files.iter().enumerate().map(node).collect();
    let (root, child) = nodes.split_at(1);
    [field(1, &[&root.concat()]), field(2, &[&child.concat()])].concat()
}
