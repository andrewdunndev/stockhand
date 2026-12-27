//! Writes the few protobuf messages the tests send, as `test/messages.ts`.

fn number(mut rest: usize) -> Vec<u8> {
    let mut out = vec![];
    while rest > 127 {
        out.push((rest % 128) as u8 + 128);
        rest /= 128;
    }
    out.push(rest as u8);
    out
}

fn field(name: u8, parts: &[&[u8]]) -> Vec<u8> {
    let bytes = parts.concat();
    let mut out = vec![name * 8 + 2];
    out.extend(number(bytes.len()));
    out.extend(bytes);
    out
}

/// A file by its hash and its size, at which only a site looks.
pub type Sized = (String, usize);

/// A name in field 1 and a digest in field `at`.
fn named(name: &str, at: u8, (hash, size): &Sized) -> Vec<u8> {
    let mut digest = field(1, &[hash.as_bytes()]);
    if *size > 0 {
        digest.push(2 * 8);
        digest.extend(number(*size));
    }
    [field(1, &[name.as_bytes()]), field(at, &[&digest])].concat()
}

/// An ActionResult.
pub fn sized_result(files: &[Sized], trees: &[Sized], note: &str) -> Vec<u8> {
    let files = files.iter().map(|file| field(2, &[&named("out", 2, file)]));
    let trees = trees.iter().map(|tree| field(3, &[&named("dir", 3, tree)]));
    let mut out = files.chain(trees).collect::<Vec<_>>().concat();
    out.extend(field(5, &[note.as_bytes()]));
    out
}

/// An ActionResult that says no sizes.
pub fn action_result(files: &[String], trees: &[String], note: &str) -> Vec<u8> {
    let [files, trees] = [files, trees].map(|all| all.iter().map(|hash| (hash.clone(), 0)).collect::<Vec<_>>());
    sized_result(&files, &trees, note)
}

/// A Tree whose root and one child hold the files. `name` is the first file's, to make a tree as large as needed.
pub fn tree(files: &[Sized], name: &str) -> Vec<u8> {
    let node = |(i, file): (usize, &Sized)| field(1, &[&named(if i == 0 { name } else { "file" }, 2, file)]);
    let nodes: Vec<_> = files.iter().enumerate().map(node).collect();
    let (root, child) = nodes.split_at(1);
    [field(1, &[&root.concat()]), field(2, &[&child.concat()])].concat()
}
