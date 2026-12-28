# What a change must pass. CI runs the same.
check: lint typecheck rust-lint alerts test

lint:
    npm run lint
    shellcheck -x breaker/stockhand-breaker

typecheck:
    npm run typecheck

rust-lint:
    cargo fmt --check
    cargo clippy --locked --workspace --all-targets --all-features -- -D warnings

alerts:
    promtool test rules examples/alerts_test.yml

# the suite and the race against the Worker, and the breaker's tests
test:
    npm test
    node --test test/breaker.ts

# slow: breaks one rule of the Worker or the breaker at a time
probes:
    node test/probe.ts

# slow: the same for the Rust program, all or only `core`, `site` or `lookup`
rust-probes *only:
    node test/probe.ts rust {{ only }}

# slow: the scripted cases, and the suite against the Rust program
rust-test:
    cargo build --locked --workspace
    cargo test --locked -p stockhand-test
    TARGET=$PWD/target/debug/stockhand-test LOCAL=$PWD/target/debug/stockhand WITHOUT=d1-bill \
      npx vitest run --project http $(ls test/*.test.ts | grep -v worker)

# slow: the race of the Rust program, alone and as a site
race seeds="40" steps="1000":
    cargo run --locked -p stockhand-test --bin race --features small -- {{ seeds }} {{ steps }}
    cargo run --locked -p stockhand-test --bin race --features small -- site {{ seeds }} {{ steps }}

# slow: kills the program in the middle of uploads, with `site` the Rust program as a site
kills *args:
    node test/kill.ts {{ args }}

# slow: real Bazel, by its path, against the Worker, with `site` before it against the Rust program as a site
bazel *args:
    node test/bazel/run.ts {{ args }}
