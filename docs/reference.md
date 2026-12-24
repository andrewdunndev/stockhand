# Reference

How to install and use stockhand is in the [README](../README.md).

## Configuration

Everything stands in `wrangler.jsonc`. Set the variables there and not in the Cloudflare dashboard.
A change takes effect with the next `npx wrangler deploy`.

| Name | Kind | What it is |
| --- | --- | --- |
| `HOST` | text variable | The Worker's host name, without `https://`. CI tokens must be made for it. Without it, every CI job is refused |
| `PROJECT_<NAME>` | JSON variable | One project's settings, below. A text variable or a secret does not work, even if it holds JSON |
| `DB_<NAME>` | D1 binding | The project's own database, with the tables from `migrations/` |
| `BUCKET_<NAME>` | R2 binding | The project's own bucket |

A project's name has lowercase letters, digits and dashes, and starts with a letter. `<NAME>` is
that name in capitals, with `_` for each dash: `my-app` becomes `MY_APP`.

### Project settings

| Key | Default | What it is |
| --- | --- | --- |
| `readers` | none | People who may read: a list of `{ "name", "sha256" }` |
| `ci_rules` | none | CI jobs that may read or write, see [CI rules](#ci-rules) |
| `max_bytes`, `max_puts`, `max_requests` | see [limits](../README.md#limits) | Whole numbers. `max_bytes` is in bytes, the other two are per calendar month in UTC |

Any other key is an error: the project answers 503, `/healthz` turns red, and the log names the key.

### Add a person

Make a token and its hash on that person's computer, as in step 2 of the
[installation](../README.md#install). The hash is the SHA-256 of the token without a line break, in
lowercase hex. Add an entry to `readers` and deploy. To take the access away, delete the entry and
deploy.

`name` appears in the log. The login in `~/.netrc` can be any word; only the password is checked.

### Add a project

1. Create a new database and a new bucket for it.
2. Add its `DB_` and `BUCKET_` bindings to the two lists, and its `PROJECT_` variable to `vars`.
3. Run `npx wrangler d1 migrations apply DB_<NAME> --remote`, then `npx wrangler deploy`.

Its cache is at `https://<HOST>/<project>`, and a token for one project does not open another one
that does not list it.

### CI rules

GitLab gives a job a signed ID token. stockhand checks the signature with the public keys of
gitlab.com and then compares the token's fields, called claims, with the project's rules. A job may
write if a write rule matches, read if only a read rule matches, and is refused if none does.

| Field | Value |
| --- | --- |
| `issuer` | Always `https://gitlab.com` |
| `access` | `read` or `write`. Write includes read |
| `claims` | Claims that the token must have, each with exactly this text. Numbers and `true` are text too: `"123"` |

- Every rule needs the claim `project_id`, since anyone on gitlab.com can make a token for your
  host.
- A write rule also needs `ref_path`, `ref_type`, `ref_protected` and `pipeline_source`. `ref_type`
  must be `branch` and `ref_protected` must be `true`.
- You can add any other text claim that
  [GitLab puts in the token](https://docs.gitlab.com/ci/secrets/id_token_authentication/).
- One wrong rule refuses all CI jobs of the project, so that a mistake never lets more in. The log
  says what is wrong.

The job's `aud` must be exactly `https://<HOST>/<project>`, as text and not as a list.

## Bazel flags

The flags in the README's `.bazelrc`, and why they are there:

| Flag | Why |
| --- | --- |
| `--remote_upload_local_results=false` | Only `--config=main` uploads. A reader's upload is refused, which costs time and prints a warning |
| `--remote_download_outputs=all` | When a file is missing from the cache, the action runs locally without a word. Bazel's default mode has [an open bug](https://github.com/bazelbuild/bazel/issues/33831) that can fail the build in that case |
| `--remote_timeout`, `--remote_retries` | A cache that does not answer holds up the build only for a short time. Uploads get longer |
| `--experimental_circuit_breaker_strategy=failure` | On Bazel 9, a refused build stops asking, see [refused builds](operations.md#refused-builds) |

## Fixed limits

The limits that you can change are in the [README](../README.md#limits). These are in the code:

| What | Limit | Past it |
| --- | --- | --- |
| Results and small files in D1, for each project | 1.5 GB | 507 `the cache is full` until an hourly run has made room. Measured [once a day](operations.md#when-a-limit-is-reached) |
| One result | 1 MiB | 413 |
| Files that one result names | 10,000 | 413 |
| The listing of one output directory | 16 MiB | 413 |

A file of up to 16 KiB is stored in D1, a larger one in R2.

## Answers

The paths are `/<project>/ac/<sha256>` for the result of an action and `/<project>/cas/<sha256>` for
a file, each with GET and PUT. The README explains
[401, 403, 413, 507 and 503](../README.md#when-it-does-not-work). The others:

| Status | Meaning |
| --- | --- |
| 200 | Served, stored, or already there |
| 400 | The bytes do not have the SHA-256 in the path, or the result is not a valid one |
| 404 | `not stored`, or a path that does not exist |
| 405 | A method other than GET and PUT |
| 409 | A result names a file that is not stored. The files must be uploaded first |
| 411 | The upload has no `Content-Length` |

An unknown project gets the same 401 as a wrong token, so that names do not leak.

### /healthz

`GET /healthz` needs no token. It answers 200, or 503 when a project's hourly run has not finished
for over 3 hours, a project is misconfigured, or no project is set. When every project can be read,
the answer is JSON:

| Field | Meaning |
| --- | --- |
| `version` | The version that is deployed |
| `seconds_since_last_run` | Age of the last hourly run, for the project where it is oldest |
| `projects_over_budget` | How many projects have used up `max_requests`. This does not turn it red |

## Log lines

Each line is JSON. [Operations](operations.md#read-the-log) says where to find the log.

A request has `method`, `project`, `kind` (`ac` or `cas`), `hash`, `who`, `bytes`, `status`,
`outcome`, `from` (`d1` or `r2`), `ms`, and `error` if it failed. `who` is a reader's name or `job`
with the job's ID. A line with `"sampled":1000` stands for about 1,000 like it: requests without a
valid token, and those refused past `max_requests`, are logged only once in 1,000.

Other lines by their `kind`:

| `kind` | Meaning |
| --- | --- |
| `timer` | An hourly run for one project, see below |
| `config` | Why CI jobs are refused: a mistake in `ci_rules`, or no `HOST` |
| `keys` | The public keys of gitlab.com could not be fetched |
| `count` | A request could not be counted |

A line with `key` and no `kind` means that a file was missing from the bucket. Its entry is dropped,
and `key` is its name in the bucket.

The `timer` line has the state after the run:

| Field | Meaning |
| --- | --- |
| `r2_bytes`, `puts`, `requests` | What is used, each beside its limit `max_bytes`, `max_puts`, `max_requests` |
| `d1_bytes`, `max_d1_bytes` | What is used in D1, only when the run counted it, and its limit |
| `full` | 1 while the cache takes no uploads because a storage limit is passed |
| `emptying` | 1 while the project is being emptied |
| `deleted` | Results and files that this run deleted |
| `cut` | The run deleted what was last used on this day or before, in days since 1970, or null |
| `strays` | Objects without an entry in the database that the daily cleanup deleted |
| `over_budget` | `true` when `max_requests` is used up |
| `error` | Why the run failed, in place of the fields above |
