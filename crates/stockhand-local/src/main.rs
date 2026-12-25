use std::io::{Write, stderr, stdout};
use std::process::ExitCode;

fn main() -> ExitCode {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let written = match arguments.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["--version"] => writeln!(stdout(), "stockhand {}", env!("CARGO_PKG_VERSION")).map(|()| 0),
        _ => writeln!(stderr(), "stockhand knows only --version").map(|()| 2),
    };
    written.map_or(ExitCode::FAILURE, ExitCode::from)
}
