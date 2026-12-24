# Operations

How to install and use stockhand is in the [README](../README.md).

## Read the log

`npx wrangler tail`, run in your clone, shows the log from now on. Cloudflare also keeps it for 7
days: in the dashboard, open the Worker and its observability page.

- A refusal without a valid token is logged only once in 1,000, so a single 401 mostly leaves no
  line.
- A mistake in `ci_rules` and a missing `HOST` are logged as `"kind":"config"`, once each time
  Cloudflare starts a copy of the Worker. Search the dashboard for it, or start `tail`, deploy again
  and repeat the CI job.
- Every 503 has a line with `error`, except when `/healthz` finds an hourly run late or no project.

The [reference](reference.md#log-lines) explains every field.

## When a limit is reached

A refused upload gets a 507 that says which limit it was and when it ends. Builds go on without the
part that is refused.

| Limit | What stops | When it ends |
| --- | --- | --- |
| `max_bytes`, storage in R2 | Uploads of files over 16 KiB that do not fit. If the project is over the limit, all uploads | When an hourly run has made room, or with a higher number |
| `max_puts`, uploads of files over 16 KiB | Those uploads. Smaller files and results are still stored | Next month, or with a higher number |
| `max_requests` | Uploads and result lookups. Files can be downloaded until 110% of the number, so that a build gets the files of a result it already has | Next month, or with a higher number |
| 1.5 GB in D1, fixed | All uploads. The message is `the cache is full` | When an hourly run has made room |

To raise a limit, change the number in the project's JSON and deploy. A project that is `full` opens
with the next hourly run.

An hourly run makes room when a project uses more than 90% of `max_bytes`. The 1.5 GB is measured
only by the first run of each day (UTC), so a very large first fill can pass it until the next day.
Making room deletes the entries that were unused the longest until 80% is left. It never deletes
what was used today or yesterday (UTC), so a project whose builds of 2 days do not fit needs a
higher `max_bytes`.

`max_requests` counts only requests with a valid token, by a sample of one in 1,000. The number is
right to a few percent.

## Cost

Prices are Cloudflare's, as of December 2026, and can change.

- The [Workers Paid plan](https://developers.cloudflare.com/workers/platform/pricing/) includes 10
  million requests a month for the whole account. Keep the sum of all projects' `max_requests` below
  that, less what your other Workers use.
- [R2](https://developers.cloudflare.com/r2/pricing/) charges for storage and operations.
  `max_bytes` and `max_puts` bound the storage and the uploads.
- [D1](https://developers.cloudflare.com/d1/platform/pricing/) charges for storage and for rows
  written. The plan includes 5 GB and 50 million rows a month for the whole account. Past them, a GB
  costs 0.75 USD a month and a million rows 1 USD. Each file writes about two rows on every day that a
  build uses it: 100,000 files used daily write about 6 million rows a month. No `max_` setting
  limits the rows.
- A refused request is billed too, about 0.32 USD a million past the included ones. That holds
  without a token as well, and no `max_` setting stops it.
- Every request, also a refused one, writes at least one event to the Workers log. The plan includes
  50 GB of [log data](https://developers.cloudflare.com/observability/pricing/) a month, then each
  GB costs 0.25 USD. To save this, set `invocation_logs` to `false` in `wrangler.jsonc`.

Only a rule in front of the Worker stops a flood of requests. Have one ready: in the dashboard of
your domain, make a [WAF custom rule](https://developers.cloudflare.com/waf/custom-rules/) that
blocks requests to the cache's host name, and leave it off until you need it. While it is on, builds
go on without the cache.

## Refused builds

A build that is refused stays green and warns with the reason. An unreadable `netrc` file, and a
token that expires during a build, end the same way.

On Bazel 9, `--experimental_circuit_breaker_strategy=failure` makes such a build stop asking after
about a dozen errors. The price is that any dozen early errors cost that build the cache.

- Bazel 9 adds one line when it stops asking: `Call not executed due to a high failure rate`.
- Bazel 8 takes the flag, but goes on asking after a refusal. It may add lists of failed transfers
  that repeat the reason. That a token may only read is said only in those lists.

## Empty the cache

Do this after bad or stolen writes, and after you restored a project's database. With the name of
the project's database for `<database>`:

```sh
npx wrangler d1 execute <database> --remote --command "UPDATE state SET emptying = 1"
```

Reads miss and uploads get a 507 at once. The next hourly run deletes everything and opens the cache
again. Its log line then has `"emptying":0`; if it still has 1, a later run goes on.

## The daily cleanup

Once a day, a run deletes files in the bucket that the database does not name, for example from an
upload that broke off. It waits until they are a day old. It touches only names of the form that
stockhand gives its files, a SHA-256, a slash and a UUID. Other data in the bucket stays, but is not
counted in `max_bytes`. Still give each project a bucket of its own: another project's files have
the same form, and would be deleted.

## Remove a project

Keep this order. Without its variable the hourly run skips the project, and what is left in the
bucket goes on costing money.

1. Set its `readers` and `ci_rules` to `[]` and deploy, or builds fill it again.
2. [Empty it](#empty-the-cache), and wait until the bucket is empty. Files of uploads that broke off
   go with the daily cleanup, so this can take two days.
3. Delete its `PROJECT_` variable and its two bindings from `wrangler.jsonc`, and deploy.
4. Delete the database and the bucket, here those of the README's example:

   ```sh
   npx wrangler d1 delete my-app-cache
   npx wrangler r2 bucket delete my-app-cache
   ```
