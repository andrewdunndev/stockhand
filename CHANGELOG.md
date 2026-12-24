# Changelog

## 0.1.0

- Files and results over Bazel's HTTP protocol, per project, with read tokens.
- Hourly timer: size caps, eviction by last use, emptying, and a sweep for strays that
  touches only keys of the form stockhand writes.
- CI identity: GitLab ID tokens, checked against each project's `ci_rules`.
- `max_requests`: a monthly limit on a project's requests, counted by sample.
- An unknown key in a project's JSON is an error that names the key.
- `/healthz`: the version, and red when a timer is late or a project is missing or misconfigured.
