# Changelog

## 0.7.0

Nothing changes for a user. The version follows forgehand and its libvirt plugin, and some libraries are updated.

## 0.6.0

Nothing changes for a user. The version follows forgehand and its libvirt plugin, and some libraries are updated.

## 0.5.0

- The breaker refuses a name in its `env` that it does not know, and then counts and blocks nothing. Before you install
  the new script, take out every name that is not in [`env.example`](breaker/env.example). A user unit
  keeps its `STATE_DIRECTORY`. Then run the breaker's [`check`](docs/operations.md#stop-a-flood-without-a-person).
- `stockhand check <file>` names every mistake in the settings of the program for your own network, and starts nothing.
  [How to run it](docs/local.md#settings).
- That program has a new metric, `stockhand_project_failed`. Until now, a project that failed only dropped out of the
  metrics.
- Alert rules for Prometheus, in [`examples/alerts.yml`](examples/alerts.yml).
- The container image has signed provenance, as the program has since 0.3.0.
  [How to check a release](docs/local.md#verify-a-release).

## 0.4.0

- A 200 to an upload has `X-Stockhand-Outcome`: `stored`, or `known` if it was there already.
- The program for your own network can stand in front of the Worker, with the new setting `upstream`. It serves what it
  holds, gets the rest from the cloud, and passes uploads on. [How to set it up](docs/local.md#in-front-of-a-cloud).
- That program reads up to 2 GB of an upload that it refuses, so that Bazel sees the reason. Until now it was 100 MB.
- The program's database moves to version 3 when it starts, with or without `upstream`. After that, v0.3.0 does not
  start on its data.
- The Worker has no new migration. Upgrade it before you set up a site: an older one does not send the header above,
  and the site then does not hold the results that its jobs upload until a later build asks for them.
- A site in front of a cloud has not run in production yet.

## 0.3.0

- The same cache as one program for your own network, with SQLite and files instead of Cloudflare: a static binary
  and a container image for Linux on x86-64. [How to run it](docs/local.md).
- `breaker/`: a timer on a Linux host that blocks the cache for everyone when too many requests reach the
  Worker, until a person opens it. [How to set it up](docs/operations.md#stop-a-flood-without-a-person).

## 0.2.0

Run the `migrations` line of the [upgrade](README.md#upgrade) before you deploy. Everything stored stays.

- The first result for an action stays. Until now, a later one replaced it.
- `max_rows`: a monthly limit on the rows written to D1, 5 million by default. A project with more than
  about 80,000 files in daily use needs a higher number.
- `max_requests`, `max_rows` and `max_puts` also hold for each day, at a tenth of the month. If one
  day of yours needs more, raise the number before you upgrade.
- `max_requests_day` for one reader.
- `farm`: only jobs on listed runners write, each result keeps its writer, and results of two members
  for the same action are compared.
- `removed`: the results of a farm member are no longer served, and are deleted.
- `GET /<project>/usage`: what is used beside its limits, today's use by person, and an estimate of the
  cost.
- Answers have `X-Stockhand-Epoch`, and results `X-Stockhand-Writer` and `X-Stockhand-Confirmed`.
- An unknown key inside a reader is now an error, and a reader cannot be named `*` or `ci`.
- `projects_over_budget` in `/healthz` and `over_budget` in the log also count `max_rows`.
- How to keep strangers off the bill with a rule in front of the Worker.

## 0.1.0

- Files and results over Bazel's HTTP protocol, per project, with read tokens.
- Hourly timer: size caps, eviction by last use, emptying, and a sweep for strays that
  touches only keys of the form stockhand writes.
- CI identity: GitLab ID tokens, checked against each project's `ci_rules`.
- `max_requests`: a monthly limit on a project's requests, counted by sample.
- An unknown key in a project's JSON is an error that names the key.
- `/healthz`: the version, and red when a timer is late or a project is missing or misconfigured.
