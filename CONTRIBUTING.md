# Contributing to stockhand

stockhand is a personal project, so open an issue before writing code.

Issues and merge requests: https://gitlab.com/dunn.dev/stockhand

## Development environment

`mise install` provides Node at the pinned version.

```
npm ci --ignore-scripts
npm run lint        # biome
npm run typecheck   # wrangler types and tsc
npm test            # the suite and the race, then the breaker's tests and the probes
```

The breaker's tests need bash 5, curl and jq. CI also runs `shellcheck -x breaker/stockhand-breaker`.

Run `npm run check` (all three) before opening a merge request.

### The suite

The tests ask a running program over HTTP, so that one suite can test any implementation of the cache.
`TARGET` is the command that starts it, by default `node test/start.ts`: `test/worker.ts` under
`wrangler dev --local`. The suite gives it

- `PORT`, to listen on at 127.0.0.1,
- `STATE`, a folder for its stores, which is empty at first and outlives a restart,
- `KEYS_URL`, where it gets GitLab's keys instead of from gitlab.com.

It must stay in the foreground, write its log to stdout or stderr, and have the projects `one`, `two`,
`my-app`, `usage` and `old`, each with stores of its own. The suite makes the tables. Beside the paths of the
cache it answers `POST /test`, with which a test changes settings, stores, clock and chance; `Ask` and
`Told` in `test/worker.ts` describe it. A program that is shipped must not have that path.
`WITHOUT=d1-bill` says that a row written counts as one, and not as D1 bills it.

Two files run inside the Workers runtime instead, since they decide the order of the calls to the stores:
the race test and `test/scripted.test.ts`. Rust has the same scripted cases in
`crates/stockhand-test/tests/scripted.rs`; `cargo test -p stockhand-test` runs them. `test/worker.test.ts`
is about the shipped Worker's own settings.

CI runs the race for longer. These are its numbers on a merge request; on main it uses `RACE_SEEDS=500`:

```
RACE_SEEDS=100 RACE_STEPS=2000 npm test
```

### A new rule needs a case and a probe

A probe in `test/mutations.ts` breaks the rule, and a test must notice. The race test runs those that need
many requests at once. `node test/probe.ts` runs the others: it changes a copy of the source and runs the
suite there, the scripted cases for those named in `scripted`, or `test/breaker.ts` for those of the breaker.

### Kills

`node test/kill.ts` kills the program 100 times in the middle of uploads. After each kill the stores must
agree, and everything that got a 200 must still be there. It takes any `TARGET` too.

### Real Bazel

`node test/bazel/run.ts <bazel>...` lets real Bazel build `test/bazel/workspace` against the same
`TARGET`. It needs Linux and a C compiler; CI's `real-bazel` and `rust-bazel` jobs run it.

## Conventions

- Errors say what to do next, not only what went wrong.
- Comments are sparse and explain why, never history.
- Tests assert something that fails when the behavior breaks; check a new test
  by breaking the code under it.
