# Reference

How to install and use stockhand is in the [README](../README.md).

This is written for the Worker. The [program for your own network](local.md) has the same project settings, answers
and log lines, with these differences:

- Its settings stand in one file, and D1 and R2 are SQLite and files. The names stay: `from` is `d1` or `r2`, and
  `r2_bytes` counts the files on disk.
- `max_puts`, `max_requests` and `max_rows` hold only if they are set. A row counts once, not as D1 bills it.
- A `config` line can have a `note` instead of an `error`: a folder that no project uses. `server` lines say why a
  connection could not be taken.
- A full disk is a 507 `the disk is full`.
- In front of a cloud, `"from":"cloud"` in a log line means that the status and the outcome are the cloud's. An upload
  gets a 507 when the cloud gives no usable answer, and a 413 `the cloud takes no file this large` when Cloudflare
  refuses it. [What a site does](local.md#in-front-of-a-cloud).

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
| `farm`, `removed` | none | Whose machines may write, and whose results no longer count, see [Farm](#farm) |
| `max_bytes` | 30 GB | Bytes in R2, a whole number |
| `max_puts`, `max_requests`, `max_rows` | see [limits](../README.md#limits) | Whole numbers, each for a calendar month in UTC. A day may use a tenth, rounded up |

Any other key, also inside `readers` and `farm`, is an error: the project answers 503, `/healthz` turns
red, and the log names the key.

### Add a person

Make a token and its hash on that person's computer, as in step 2 of the
[installation](../README.md#install). The hash is the SHA-256 of the token without a line break, in
lowercase hex. Add an entry to `readers` and deploy. To take the access away, delete the entry and
deploy.

`name` appears in the log and in [`/usage`](#usage). It cannot be `*` or `ci`. To let one person use
less than the project's day, add `"max_requests_day"` with a number. Entries with the same name
share one count. The login in `~/.netrc` can be any word; only the password is checked.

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
| `claims` | Claims that the token must have, each with exactly this text. IDs and `true` are text too: `"123"` |

- Every rule needs the claim `project_id`, since anyone on gitlab.com can make a token for your
  host.
- A write rule also needs `ref_path`, `ref_type`, `ref_protected` and `pipeline_source`. `ref_type`
  must be `branch` and `ref_protected` must be `true`.
- You can add any other text claim that
  [GitLab puts in the token](https://docs.gitlab.com/ci/secrets/id_token_authentication/).
- One wrong rule refuses all CI jobs of the project, so that a mistake never lets more in. The log
  says what is wrong.

The one claim that GitLab sends as a number is `runner_id`. A rule cannot name it; use the farm.

The job's `aud` must be exactly `https://<HOST>/<project>`, as text and not as a list.

### Farm

Without `farm`, any job that a write rule matches may write. With it, the job must also run on a runner
in the list, so that you know whose machine built what:

```jsonc
"farm": [
  { "member": "ann", "runners": [201, 202] },
  { "member": "bob", "runners": [301], "max_requests_day": 100000, "max_rows_day": 200000 }
],
"removed": ["eve"]
```

- `runners` are the runners' IDs in GitLab, as numbers. They must be self-managed runners. A runner
  belongs to one member. A job on any other runner can still read.
- `member` has letters, digits, dots, dashes and underscores. It cannot be `ci`.
- The two limits are for one day. Without them, a member may use the project's whole day.
- An empty list means that nobody may write.

Every result keeps its writer. When another member uploads a result for the same action, stockhand
compares the two: the paths, hashes, sizes, inline contents and executable bits of the files, the directories, the
symlinks and the exit code. If they are the same, the result is confirmed by that member and is not
compared again. If not, [the difference is written down](operations.md#when-two-members-disagree). The upload
gets a 200 either way, and the first result stays. Times, the worker's name, stdout and stderr are not
compared. A result that was stored without a farm has no writer and is not compared.

The results of a member in `removed` count as not stored: nobody gets them, the next upload replaces
them, and the hourly run deletes them. What that member confirmed is open again. [Remove a member](operations.md#remove-a-farm-member) says how.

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
a file, each with GET and PUT, and [`/<project>/usage`](#usage) with GET. The first result for an action
stays: a later one gets a 200 and is not stored. The README explains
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

| Header | On | Meaning |
| --- | --- | --- |
| `X-Stockhand-Epoch` | Every answer to a valid token but a 503, or one of [a site](local.md#in-front-of-a-cloud) whose own store is too slow | Changes when results may have gone that were served before: when `removed` changes, and when an emptying starts or ends. A site's changes only with its own settings and store, not when the cloud is emptied |
| `X-Stockhand-Outcome` | A 200 to an upload | `stored`, or `known` if it was there already. A `known` result may differ from the one that was sent: the first stays |
| `X-Stockhand-Writer` | A result, sent or fetched | The member who stored it. Absent if unknown |
| `X-Stockhand-Confirmed` | The same | The member who confirmed it, or `!` if a different result came. Absent if neither |

### /usage

`GET /<project>/usage` answers anyone with a valid token for that project, also when its limits are
reached. The answer is JSON:

| Field | Meaning |
| --- | --- |
| `r2_bytes`, `r2_objects`, `max_bytes` | What is stored in R2, and the limit |
| `d1_bytes`, `max_d1_bytes` | The size of the database, and the limit. The limit is compared with the size of the entries, so the two differ a little |
| `month` | `requests`, `rows` and `puts` of this month in UTC, each beside its limit. `gets` is how many requests asked for a file or result, `hits` how many of them got it, `refused` how many requests got a 507, `agreed` how many results were confirmed |
| `today` | The limits of a day, the `puts` of today, and in `who` the `requests` and `rows` of each reader, each member, `ci` for all other jobs, and `*` for the whole project |
| `disagreements` | [Differences between members](operations.md#when-two-members-disagree) in the last 90 days |
| `dollars` | An estimate in US dollars, at the list prices of the day in `prices_read`. It ignores what your plan includes, so the bill is mostly lower. `note` says what is left out |

All but the bytes, `r2_objects`, `puts` and `disagreements` are counted by samples, see
[limits](operations.md#when-a-limit-is-reached).

### /healthz

`GET /healthz` needs no token. It answers 200, or 503 when a project's hourly run has not finished
for over 3 hours, a project is misconfigured, or no project is set. When every project can be read,
the answer is JSON:

| Field | Meaning |
| --- | --- |
| `version` | The version that is deployed |
| `seconds_since_last_run` | Age of the last hourly run, for the project where it is oldest |
| `projects_over_budget` | How many projects have used up `max_requests` or `max_rows` for the month. This does not turn it red |

## Log lines

Each line is JSON. [Operations](operations.md#read-the-log) says where to find the log.

A request has `method`, `project`, `kind` (`ac`, `cas` or `usage`), `hash`, `who`, `bytes`, `status`,
`outcome`, `from` (`d1` or `r2`), `ms`, and `error` if it failed. `who` is a reader's name or `job`
with the job's ID. A line with `"sampled":1000` stands for about 1,000 like it: requests without a
valid token, and those refused past a limit on requests, are logged only once in 1,000. A result also has
its `writer`, `confirmed`, and `agreed` when this upload confirmed it. A line with status 200 and an
`error` is a difference between two members.

Other lines by their `kind`:

| `kind` | Meaning |
| --- | --- |
| `timer` | An hourly run for one project, see below |
| `config` | Why CI jobs are refused: a mistake in `ci_rules`, or no `HOST`. The program for your own network logs it at its start, with every other mistake in a project's settings |
| `keys` | The public keys of gitlab.com could not be fetched |
| `count` | Requests or rows could not be counted |
| `fill` | Only at a site: why it could not get or keep what the cloud has. `hash` is the result, or the file of an upload |
| `cloud` | Only at a site: an `error` when the cloud has stopped answering, and a `note` when it answers again |

A line with `key` and no `kind` means that a file was missing from the bucket. Its entry is dropped,
and `key` is its name in the bucket.

The `timer` line has the state after the run:

| Field | Meaning |
| --- | --- |
| `r2_bytes`, `puts`, `requests`, `rows` | What is used, each beside its limit `max_bytes`, `max_puts`, `max_requests`, `max_rows` |
| `d1_bytes`, `max_d1_bytes` | What is used in D1, only when the run counted it, and its limit |
| `full` | 1 while the cache takes no uploads because a storage limit is passed |
| `emptying` | 1 while the project is being emptied |
| `deleted` | Results and files that this run deleted |
| `cut` | The run deleted what was last used on this day or before, in days since 1970, or null |
| `strays` | Objects without an entry in the database that the daily cleanup deleted |
| `over_budget` | `true` when `max_requests` or `max_rows` is used up for the month |
| `error` | Why the run failed, in place of the fields above |
