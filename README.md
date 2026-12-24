![hero](hero.svg)

# stockhand

[![pipeline](https://gitlab.com/dunn.dev/stockhand/badges/main/pipeline.svg)](https://gitlab.com/dunn.dev/stockhand/-/pipelines)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
![built with GitLab](https://img.shields.io/badge/built_with-GitLab-FC6D26?logo=gitlab)

A Bazel remote cache on Cloudflare: one Worker, files in R2, index in D1.

**Not usable yet.** The design is still being worked out. The repository holds an
empty Worker that answers `GET /healthz` and nothing else.

A companion to [forgehand](https://gitlab.com/dunn.dev/forgehand).

## Development

`mise install` provides Node at the pinned version.

```
npm ci --ignore-scripts
npm run check    # lint, typecheck and test, as CI runs them
```

## License

[MIT](LICENSE)
