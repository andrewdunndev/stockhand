use std::process::ExitCode;

use stockhand_local::outside::World;
use stockhand_local::program;

fn main() -> ExitCode {
    program::main(World::default())
}
