use std::{env, fs, path::Path};

fn main() {
    let out = env::var("OUT_DIR").unwrap();
    fs::create_dir_all(Path::new(&out).join("deep")).unwrap();
    fs::write(Path::new(&out).join("deep/word.txt"), "hello").unwrap();
}
