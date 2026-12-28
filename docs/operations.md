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
| `max_puts`, uploads of files over 16 KiB | Those uploads. Smaller files and results are still stored | Next month or day, or with a higher number |
| `max_requests` | Uploads and result lookups. Files can be downloaded until 110% of the number, so that a build gets the files of a result it already has | Next month or day, or with a higher number |
| `max_rows`, rows written to D1 | Uploads, and lookups of results that were last used before today, since their use must be written down. What was used today is still served | Next month or day, or with a higher number |
| 1.5 GB in D1, fixed | All uploads. The message is `the cache is full` | When an hourly run has made room |

The last three also hold for each day (UTC), at a tenth of the month. A reader or a farm member can have
[a lower limit for the day](reference.md#project-settings), which stops only them. There is no limit for a
day on `max_bytes`. The hourly run may always delete, so it can pass `max_rows`.

To raise a limit, change the number in the project's JSON and deploy. A project that is `full` opens
with the next hourly run.

An hourly run makes room when a project uses more than 90% of `max_bytes`. The 1.5 GB is measured
only by the first run of each day (UTC), so a very large first fill can pass it until the next day.
Making room deletes the entries that were unused the longest until 80% is left. It never deletes
what was used today or yesterday (UTC), so a project whose builds of 2 days do not fit needs a
higher `max_bytes`.

`max_requests` counts only requests with a valid token, by a sample of one in 1,000. Rows are counted
by a sample too: the more rows a request writes, the likelier it is counted, and one that writes over
1,000 always is. Both numbers are right to a few percent for a month, and rougher for a day.
`/<project>/usage` [shows them](reference.md#usage).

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
  build uses it: 100,000 files used daily write about 6 million rows a month, more than the default
  `max_rows` of 5 million. `max_rows` bounds what requests write; the hourly run's deletes come on top.
- A refused request is billed too, about 0.32 USD a million past the included ones. That holds
  without a token as well, and no `max_` setting stops it. [A rule in front](#keep-strangers-off-the-bill)
  does.
- Every request, also a refused one, writes at least one event to the Workers log. The plan includes
  50 GB of [log data](https://developers.cloudflare.com/observability/pricing/) a month, then each
  GB costs 0.25 USD. To save this, set `invocation_logs` to `false` in `wrangler.jsonc`.

### Keep strangers off the bill

Cloudflare bills [only requests that reach the Worker](https://developers.cloudflare.com/workers/platform/pricing/).
Two [WAF custom rules](https://developers.cloudflare.com/waf/custom-rules/) in front of it, made in the
dashboard of your domain, can stop the others. Both have the action **Block**.

1. Always on: it lets only requests through that carry a long random value in a header. Make the value
   with `openssl rand -hex 32`, and put this in the rule's expression editor:

   ```
   http.host eq "cache.example.com" and not (http.request.method in {"GET" "PUT"} and any(http.request.headers["x-door"][*] == "<value>"))
   ```

2. Kept ready, but off: `http.host eq "cache.example.com"`. Turn it on when a flood comes through all
   the same, for example because the value leaked. While it is on, builds go on without the cache.

Turn the first rule on before the host name exists. Strangers find a new name within minutes, probably from
the public log of certificates: a name made for a trial got hundreds of requests from them at once.

Give Bazel the value before you turn the first rule on. On your own machine, put this line into
`user.bazelrc` in the project, and let Git ignore that file. A `~/.bazelrc` would send the value to the
caches of all your projects.

```
build --remote_header=x-door=<value>
```

The project's own `.bazelrc` reads that file with the line `try-import %workspace%/user.bazelrc`.

In CI, keep the value in a masked variable, and add `"--remote_header=x-door=$CACHE_DOOR"` to the
`bazel` commands. If the variable is protected, jobs on other branches do not get it and build without the
cache. Do not use `--remote_cache_header`: Bazel 8.9.0 does not send it to a cache over HTTP.

- The value replaces no token. It opens nothing, it only keeps requests away from the Worker.
- The rule covers `/healthz` too. A monitor must send a GET, not a HEAD, with the same header:
  `curl -H "x-door: <value>" https://cache.example.com/healthz`. So must `curl` for `/usage`.
- To change the value, let the rule accept both for a while: `[*] in {"<old>" "<new>"}`.
- Give each [site in front of the Worker](local.md#in-front-of-a-cloud) a value of its own, so that you can withdraw
  one. The rule then lists them all, as in the line above. A site reads its value only when it starts. To change it, let
  the rule accept both, replace the secret with
  `sudo sh -c 'cat | podman secret create --replace stockhand-door -'`, restart the site, and take the old value out of
  the rule.

CI tests that the newest Bazel and the last 8.x send the header and the login with every request, from the first one
on. The rules themselves were not tried on a live domain, nor whether every plan accepts these expressions.
In the trial of the [next section](#stop-a-flood-without-a-person), the Worker's count did not rise with requests that
such a rule had blocked. After you turn the first rule on, check that
`curl -i https://cache.example.com/healthz` gets a 403 without the header and a 200 with it.

### Stop a flood without a person

`breaker/stockhand-breaker` is a script for a Linux host with systemd, bash 5, curl and jq. Each minute it asks
Cloudflare how many requests reached the Worker in the last 5 minutes and since the month (UTC) began.
Past either bound it trips: it fills a list with every public address, and a rule that you make once
blocks whoever is on the list. Builds then go on without the cache.

- It never opens the cache again. That takes a person.
- While it is tripped, each run checks that the list is full, fills it if not, and fails. So the failed
  unit `stockhand-breaker.service` is the alert: watch it the way you watch your other units.
- Five failed reads in a row trip it too, since it is then blind. That includes a host that has no network
  for five minutes: the block follows when the network is back.

To set it up:

1. In the dashboard, under the account's configurations, make a custom list of the type IP, for example
   `stockhand_stop`, and leave it empty. The Free plan has one list for the whole account. Use it for nothing else: the
   script replaces everything in it.
2. Make a WAF custom rule with the action **Block**, and turn it on. With an empty list it blocks nobody:

   ```
   http.host eq "cache.example.com" and ip.src in $stockhand_stop
   ```

3. Make an account API token with exactly two permissions, Account Filter Lists Edit and Account Analytics
   Read. Who steals it can block or open the cache and read the account's figures, but cannot change a rule
   or a Worker.
4. On the host, in your clone, install the files. Then put the token into `token` with an editor, so that it
   is not in the history of your shell, and your IDs, the Worker's name and the bounds into `env`:

   ```sh
   sudo install -m 755 breaker/stockhand-breaker /usr/local/bin/
   sudo install -m 644 breaker/stockhand-breaker.service breaker/stockhand-breaker.timer /etc/systemd/system/
   sudo install -d /etc/stockhand-breaker
   sudo install -m 644 breaker/env.example /etc/stockhand-breaker/env
   sudo install -m 600 /dev/null /etc/stockhand-breaker/token
   sudoedit /etc/stockhand-breaker/token /etc/stockhand-breaker/env
   ```

   On an image-based Linux, `/usr/local/bin` can be read-only. Then put the script into a directory that
   stays writable, and give its path in `ExecStart=` in the unit and in the commands below.

5. Compare the two counts with the Worker's metrics in the dashboard. A wrong name of the Worker looks like no
   traffic. This changes nothing:

   ```sh
   sudo /usr/local/bin/stockhand-breaker check
   ```

6. Start it: `sudo systemctl daemon-reload && sudo systemctl enable --now stockhand-breaker.timer`.
7. Try it once. Set `MAX_5_MINUTES=1`, send a few requests, and wait until the unit has failed and
   `curl -i https://cache.example.com/healthz` gets a 403. If the rule with the `x-door` header is on, send
   the header too, since that rule gives the same 403 without it. Then set the bound back and open the cache.

The example bounds are 50,000 requests in 5 minutes and 3,000,000 in a month. For the first, take a few
times the most that your builds send in 5 minutes on their busiest day. For the second, stay below the 10
million requests that the plan includes, less what your other Workers use, and well above
what a normal month of yours has. If your projects may use up their `max_requests`, set it above the sum of
those: the example equals the default of one project.

To open the cache again, find out first what sent the requests. Then:

```sh
sudo /usr/local/bin/stockhand-breaker open
```

It empties the list and then removes its mark. If a bound is still passed it says so, and the next run trips
again: raise the bound in `/etc/stockhand-breaker/env` first. The count for the month falls only when the next month
begins. Two hosts may run the breaker side by side. Then open it on each of them, one after the other, since
a host that still has its mark fills the list again.

What it does not do:

- It does not stop the first minutes of a flood. Cloudflare gives no number for how late its counts are, nor
  for how soon a changed list applies everywhere. The trial below has what we saw once.
- It does nothing while its host is down, and nobody is told. Watch the host too.
- It covers only the hostname in the rule. The Worker must not be reachable at another one, such as a
  `workers.dev` address.
- Cloudflare's counts are estimates from samples.
- Its tests run against a copy of Cloudflare's API. It was tried once on a live account, on 2026-12-24, over
  IPv4 and from one place. Cloudflare took the whole list of 735 entries. A burst of 2,000 requests was
  missing from the counts 2 seconds later and complete in them after 62. Blocking and opening each worked
  within 2 seconds, and the Worker did not count the blocked requests. IPv6, other places and the timer itself
  were not tried, so do step 7.

## Refused builds

A build that is refused stays green and warns with the reason. An unreadable `netrc` file, and a
token that expires during a build, end the same way.

On Bazel 9, `--experimental_circuit_breaker_strategy=failure` makes such a build stop asking after
about a dozen errors. The price is that any dozen early errors cost that build the cache.

- Bazel 9 adds one line when it stops asking: `Call not executed due to a high failure rate`.
- Bazel 8 takes the flag, but goes on asking after a refusal. It may add lists of failed transfers
  that repeat the reason. That a token may only read is said only in those lists.

## When two members disagree

A member of the [farm](reference.md#farm) uploaded another result than the one that a different member
had stored. Either the action does not give the same output each time, or one of the two machines is
broken or not honest. The log has a line with `error`, `/usage` counts it, and this shows the last ones,
with the name of the project's database for `<database>`:

```sh
npx wrangler d1 execute <database> --remote --command \
  "SELECT date(day * 86400, 'unixepoch') AS day, hash, first_writer, writer, differs FROM disagreements ORDER BY disagreements.day DESC LIMIT 20"
```

`differs` lists what only one of the two has, cut at 4 KB. The first result stays and is still served.
To find out who is right, build the action on a third machine with `--remote_accept_cached=false`. A
row is deleted after 90 days.

## Remove a farm member

Move the name from `farm` to `removed`, and deploy. From then on nobody gets a result that this member
wrote. The next hourly run deletes them, and builds on main store new ones.

Files that the member sent stay until they are unused. That is safe: a file is asked for by its SHA-256,
and only a result leads to it. Leave the name in `removed`. A name cannot be in both lists, so give someone
who comes back a new one.

With [sites in front of the Worker](local.md#in-front-of-a-cloud), deploy the Worker first. Each site then stops
serving the member's results within 5 minutes of use. After that, change `farm` and `removed` in the settings of each
site too, and restart it.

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
