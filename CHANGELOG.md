# Changelog

## Unreleased

- Files and results over Bazel's HTTP protocol, per project, with read tokens.
- Hourly timer: size caps, eviction by last use, emptying, and a sweep for strays.
- CI identity: GitLab ID tokens, checked against each project's `ci_rules`.
- `max_requests`: a monthly limit on a project's requests, counted by sample.
