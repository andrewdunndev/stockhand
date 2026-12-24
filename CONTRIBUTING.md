# Contributing to stockhand

stockhand is a personal project at an early stage: the design is not settled, so
open an issue before writing code.

Issues and merge requests: https://gitlab.com/dunn.dev/stockhand

## Development environment

`mise install` provides Node at the pinned version.

```
npm ci --ignore-scripts
npm run lint        # biome
npm run typecheck   # wrangler types and tsc
npm test            # vitest, inside the Workers runtime
```

Run `npm run check` (all three) before opening a merge request.

## Conventions

- Errors say what to do next, not only what went wrong.
- Comments are sparse and explain why, never history.
- Tests assert something that fails when the behavior breaks; check a new test
  by breaking the code under it.
