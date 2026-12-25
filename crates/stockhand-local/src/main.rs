use std::io::Write;

fn main() -> std::io::Result<()> {
    let tls = rustls::crypto::ring::default_provider().cipher_suites.len();
    writeln!(std::io::stdout(), "SQLite {}, {tls} cipher suites", rusqlite::version())
}
