# Contributing to stockhand

stockhand is a personal project, so open an issue before writing code.

Issues and merge requests: https://gitlab.com/dunn.dev/stockhand

## Development environment

`mise install` provides Node at the pinned version. For the Rust program you need rustup, which gets the toolchain
of `rust-toolchain.toml`, and a C compiler.

```
npm ci --ignore-scripts
npm run lint        # biome
npm run typecheck   # wrangler types and tsc
npm test            # the suite and the race, then the breaker's tests and the probes
```

The breaker's tests need bash 5, curl and jq. CI also runs `shellcheck -x breaker/stockhand-breaker`.

Run `npm run check` (all three) before opening a merge request, and for Rust:

```
cargo fmt --check
cargo clippy --workspace --all-targets --all-features -- -D warnings
cargo test -p stockhand-test   # the scripted cases
cargo run -p stockhand-test --bin race --features small -- 40 1000   # the race: seeds and steps
cargo run -p stockhand-test --bin race --features small -- site 40 1000   # a site's, with a cloud in memory
node test/probe.ts rust        # breaks one rule of the Rust core at a time
```

`crates/stockhand-core` has the rules of `src/`, file by file and with the same SQL, which `test/sql.test.ts`
compares: change both. `crates/stockhand-local` is the program that ships, and `crates/stockhand-test` never ships.

### The suite

The tests ask a running program over HTTP, so that one suite can test any implementation of the cache.
`TARGET` is the command that starts it, by default `node test/start.ts`: `test/worker.ts` under
`wrangler dev --local`. The suite gives it

- `PORT`, to listen on at 127.0.0.1,
- `STATE`, a folder for its stores, which is empty at first and outlives a restart,
- `KEYS_URL`, where it gets GitLab's keys instead of from gitlab.com.

`test/cloud.test.ts` and `test/site.test.ts` also give the Rust program `CLOUD_URL` and `DOOR_FILE`. Then it is a site
in front of that cloud, and makes its tables itself. The cloud is the Worker behind a proxy that can fail, from
`test/cloud.ts`. The shipped program finds its cloud only by the setting `host`, so `test/local.test.ts` gives
`CLOUD_URL` to `stockhand-test serve <file>`, which is the same program in everything else.

It must stay in the foreground, write its log to stdout or stderr, and have the projects `one`, `two`,
`my-app`, `usage` and `old`, each with stores of its own. The suite makes the tables. Beside the paths of the
cache it answers `POST /test`, with which a test changes settings, stores, clock and chance; `Ask` and
`Told` in `test/worker.ts` describe it. A program that is shipped must not have that path.
`WITHOUT=d1-bill` says that a row written counts as one, and not as D1 bills it.

The Rust program, without the file about the shipped Worker:

```
cargo build --workspace
TARGET=$PWD/target/debug/stockhand-test WITHOUT=d1-bill LOCAL=$PWD/target/debug/stockhand \
  npx vitest run --project http $(ls test/*.test.ts | grep -v worker)
```

`LOCAL` is the program that ships. `test/local.test.ts` asks it about its settings, start, end, timer and metrics,
and is skipped without it.

Two files run inside the Workers runtime instead, since they decide the order of the calls to the stores:
the race test and `test/scripted.test.ts`. Rust has both in `crates/stockhand-test`: `src/bin/race.rs` and
`tests/scripted.rs`. `tests/lookup.rs` does the same for the lookups of a site. `test/worker.test.ts` is about the
shipped Worker's own settings.

CI runs the race for longer. These are its numbers on a merge request; on main it uses `RACE_SEEDS=500`:

```
RACE_SEEDS=100 RACE_STEPS=2000 npm test
```

### A new rule needs a case and a probe

A probe in `test/mutations.ts` breaks the rule, and a test must notice. The race test runs those that need
many requests at once. `node test/probe.ts` runs the others: it changes a copy of the source and runs the
suite there, the scripted cases for those named in `scripted`, or `test/breaker.ts` for those of the breaker.
`node test/probe.ts rust` does the same to the Rust program, the race's mutations included. An edit that does not find
its text there needs another in `rustEdits`. What only a site has is in `siteProbes`
and `lookupProbes`, and `node test/probe.ts rust site` or `rust lookup` runs those alone, `rust core` all others. Those in
`siteMutations` the race of a site must notice too.
One more word runs only those with it in their names.

### Kills

`node test/kill.ts` kills the program 100 times in the middle of uploads. After each kill the stores must
agree, and everything that got a 200 must still be there. It takes any `TARGET` too. `node test/kill.ts site` kills
the Rust program as a site, also while it gets results from its cloud. A number at the end says how many kills.

### Real Bazel

`node test/bazel/run.ts <bazel>...` lets real Bazel build `test/bazel/workspace` against the same
`TARGET`. It needs Linux and a C compiler; CI's `real-bazel` and `rust-bazel` jobs run it.
`node test/bazel/run.ts site <bazel>...` has other rows, for the Rust program as a site: a cloud that dies, is blocked,
trickles or has used up its month. They run on macOS too, and in CI as `rust-bazel-site`.

## Conventions

- Errors say what to do next, not only what went wrong.
- Comments are sparse and explain why, never history.
- Tests assert something that fails when the behavior breaks; check a new test
  by breaking the code under it.
