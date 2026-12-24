pub static TABLE: [u8; 65536] = [7; 65536];
pub static WORD: &str = include_str!(concat!(env!("OUT_DIR"), "/deep/word.txt"));

#[test]
fn has_a_word() {
    assert_eq!(WORD, "hello");
}
