# Contributing to stockhand

stockhand is a personal project, so open an issue before writing code.

Issues and merge requests: https://gitlab.com/dunn.dev/stockhand

## Development environment

`mise install` provides Node at the pinned version.

```
npm ci --ignore-scripts
npm run lint        # biome
npm run typecheck   # wrangler types and tsc
npm test            # vitest, inside the Workers runtime, and then the probes
```

Run `npm run check` (all three) before opening a merge request. CI runs the race test for
longer. These are the numbers CI uses on a merge request; on main it uses `RACE_SEEDS=500`:

```
RACE_SEEDS=100 RACE_STEPS=2000 npm test
```

Each rule of the cache has a mutation in `test/mutations.ts` that breaks it, and a test must notice.
The race test runs those that need many requests at once. `node test/probe.ts` runs the other tests
against the rest. Add one for a new rule.

`node test/bazel/run.ts <bazel>...` lets real Bazel build `test/bazel/workspace` against the
Worker under `wrangler dev`. It needs Linux and a C compiler; CI's `real-bazel` job runs it.

## Conventions

- Errors say what to do next, not only what went wrong.
- Comments are sparse and explain why, never history.
- Tests assert something that fails when the behavior breaks; check a new test
  by breaking the code under it.
