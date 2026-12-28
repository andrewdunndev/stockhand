![hero](hero.svg)

# stockhand

[![pipeline](https://gitlab.com/dunn.dev/stockhand/badges/main/pipeline.svg)](https://gitlab.com/dunn.dev/stockhand/-/pipelines)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
![built with GitLab](https://img.shields.io/badge/built_with-GitLab-FC6D26?logo=gitlab)

stockhand is a remote cache for [Bazel](https://bazel.build) that runs in your own Cloudflare account. Your GitLab
CI job on the main branch stores what it built, and every other build downloads it instead of building it again.

![One Worker answers Bazel, keeps results and small files as rows in D1 and larger files as objects in R2, and cleans both up every hour so that they stay under their caps.](diagrams/where-a-request-goes.svg)

To have the cache inside your own network instead, without Cloudflare, run the same rules as
[one program with SQLite and files](docs/local.md). It can also stand in your network
[in front of the Worker](docs/local.md#in-front-of-a-cloud), so that files cross your line to Cloudflare only once.

## Is it for you?

- Only CI jobs on **gitlab.com** can fill the cache, here from a protected main branch. A self-managed GitLab or
  another CI system cannot write to it. People can read with a token, and never write.
- It speaks Bazel's HTTP cache protocol. It has no gRPC and no remote execution.
- Whoever can run code in a job that writes can put any output into the cache, and every reader gets it.
- It is new, and not run in production yet. CI tests it with the newest Bazel and the last 8.x on Cloudflare's local simulator.

## What you need

- A Cloudflare account on the [Workers Paid plan](https://developers.cloudflare.com/workers/platform/pricing/), at
  least 5 USD a month. The Free plan's limits on database size and on the hourly run are too low.
  [What else costs money](docs/operations.md#cost).
- R2 turned on in that account, and a domain on it. Put your cache's name for `cache.example.com` in every example;
  it must not have a CNAME record yet.
- Git, OpenSSL and Node.js; [mise.toml](mise.toml) names the Node version that is tested.

## Install

The examples set up one project, `my-app`. Its name appears in capitals with `_` for `-` in `DB_MY_APP`,
`BUCKET_MY_APP` and `PROJECT_MY_APP`.

1. Get the code, log in, and make the two stores. When Wrangler offers to change your configuration, answer no. Note
   the `database_id` that it prints.
   ```sh
   git clone --branch v0.4.0 https://gitlab.com/dunn.dev/stockhand.git
   cd stockhand
   git switch -c deploy  # your own branch, for your configuration
   npm ci --ignore-scripts
   npx wrangler login
   npx wrangler d1 create my-app-cache
   npx wrangler r2 bucket create my-app-cache
   ```

   Give each project a new bucket and a new database: two projects in one bucket delete each other's files.

2. Make a token for yourself, here `ann`. This puts it in `~/.netrc`, where Bazel looks for it, and prints its
   SHA-256 for the next step.
   ```sh
   TOKEN="$(openssl rand -hex 32)"
   echo "machine cache.example.com login ann password $TOKEN" >> ~/.netrc
   chmod 600 ~/.netrc
   printf %s "$TOKEN" | openssl dgst -sha256 -r | cut -d ' ' -f 1
   ```

3. Paste this into `wrangler.jsonc`, below the line that starts with `"name"`.
   ```jsonc
   "routes": [{ "pattern": "cache.example.com", "custom_domain": true }],
   "d1_databases": [{ "binding": "DB_MY_APP", "database_name": "my-app-cache", "database_id": "<database_id>" }],
   "r2_buckets": [{ "binding": "BUCKET_MY_APP", "bucket_name": "my-app-cache" }],
   "vars": {
     "HOST": "cache.example.com",
     "PROJECT_MY_APP": {
       "readers": [{ "name": "ann", "sha256": "<hash from step 2>" }],
       "ci_rules": [
         { "issuer": "https://gitlab.com", "access": "read", "claims": { "project_id": "123" } },
         { "issuer": "https://gitlab.com", "access": "write", "claims": { "project_id": "123",
           "ref_path": "refs/heads/main", "ref_type": "branch", "ref_protected": "true",
           "pipeline_source": "push" } }
       ]
     }
   },
   ```

   Fill in `cache.example.com` (twice), `<database_id>` and `<hash from step 2>`, and for `123` (twice) your GitLab
   project's ID from **Settings > General**. With these rules, every CI job of that project can read, and only a
   push to protected `main` can write.

4. Create the tables, deploy, and commit your configuration. It holds no secret.
   ```sh
   npx wrangler d1 migrations apply DB_MY_APP --remote
   npx wrangler deploy
   git commit -am "Configure my deployment"
   ```

## Check that it works

The new address can take a few minutes to answer. Ask it for its health, then for a file that does not exist, once
with the token from `~/.netrc` and once with a wrong one:

```sh
curl -i https://cache.example.com/healthz
curl -i --netrc "https://cache.example.com/my-app/cas/$(printf %064d 0)"
curl -i -u "ann:wrong" "https://cache.example.com/my-app/cas/$(printf %064d 0)"
```

1. `/healthz` answers 200 with `"version":"0.4.0"`. A 503 means that no project is set, one is
   misconfigured, or its [hourly run is late](docs/reference.md#healthz).
2. Your token gets 404 `not stored`: the token is right, only the file is missing. A 401 here means that the token,
   its hash or the project's name is wrong.
3. The wrong token gets 401 `no valid token for this project`.

## Use it

Add this to the `.bazelrc` of `my-app`. Only builds with `--config=main` upload.

```
build --remote_cache=https://cache.example.com/my-app
build --remote_upload_local_results=false --remote_download_outputs=all
build --remote_timeout=10s --remote_retries=2
build --experimental_circuit_breaker_strategy=failure
build:main --remote_upload_local_results=true --remote_timeout=60s
```

Add this to its `.gitlab-ci.yml`. The first job fills the cache, the second only reads. Neither needs a stored
secret: GitLab gives each job a token that ends with the job's `timeout`, so keep the timeout short.

```yaml
.cache:
  timeout: 30 minutes
  id_tokens:
    CACHE_TOKEN: { aud: "https://cache.example.com/my-app" }
  before_script:
    - export NETRC="$(mktemp)"; trap 'rm -f "$NETRC"' EXIT
    - echo "machine cache.example.com login ci password $CACHE_TOKEN" > "$NETRC"
build-main:
  extends: .cache
  rules: [{ if: '$CI_PIPELINE_SOURCE == "push" && $CI_COMMIT_BRANCH == "main"' }]
  script: ["bazel build --config=main //..."]
build-merge-request:
  extends: .cache
  rules: [{ if: '$CI_PIPELINE_SOURCE == "merge_request_event"' }]
  script: ["bazel build //..."]
```

After a push to main, run `bazel clean` and `bazel build //...` on your own machine. If it has the same platform and
tools as the CI job, Bazel's last lines count `remote cache hit`.

Build releases with `--remote_accept_cached=false`, so that they contain nothing from the cache. Pin the C
toolchain: Bazel does not notice a different system linker at the same path.

## When it does not work

A build that the cache refuses stays green, builds locally, and warns with the reason. To see more, run `npx
wrangler tail` in your clone and repeat the request. A 401 is [mostly not logged](docs/operations.md#read-the-log).
A mistake in `ci_rules` or a missing `HOST` looks like a 401 to Bazel;
[the log](docs/operations.md#read-the-log) has the reason.

| Warning | Cause | What to do |
| --- | --- | --- |
| 401 `no valid token` | Bazel sent no token, or a wrong or expired one | Check the `netrc` file. In CI, check `aud` and the `project_id` in `ci_rules`, then the log |
| 403 `this token may only read` | A person, or a job that no write rule matches, uploads | Use `--config=main` only in the job on main, and check that main is protected. With a [farm](docs/reference.md#farm), the job's runner must be in it |
| 413 | A file or result is over a [limit](#limits) | Tag the action `no-remote-cache-upload` |
| 507 | A limit is reached, or the cache is being emptied | The message says which, and when it ends. See [limits](docs/operations.md#when-a-limit-is-reached) |
| 503 | The configuration is wrong, or Cloudflare or GitLab failed | Read the log |

## Limits

| What | Limit | Change it |
| --- | --- | --- |
| Files in R2 | 30 GB | `max_bytes` |
| Uploads of files over 16 KiB, a month | 300,000 | `max_puts` |
| Requests with a valid token, a month | 3 million | `max_requests` |
| Rows written to D1, a month | 5 million | `max_rows` |
| One file | 100 MB on a Free or Pro domain | your [domain's Cloudflare plan](https://developers.cloudflare.com/workers/platform/limits/) |

The `max_` settings stand beside `readers` in the project's JSON. The three limits for a month also allow at most a
tenth of it each day. Near a storage limit, the hourly run deletes what was unused the longest. A few
[fixed limits](docs/reference.md#fixed-limits) apply too. To see what is used, and an estimate of the cost, ask
`curl --netrc https://cache.example.com/my-app/usage`.

## Upgrade

Read the [changelog](CHANGELOG.md) first. In your clone, on the branch `deploy`, replace `<tag>` with the new
release's tag, and repeat the `migrations` line for each project's database:

```sh
git fetch --tags
git merge <tag>
npm ci --ignore-scripts
npx wrangler d1 migrations apply DB_MY_APP --remote
npx wrangler deploy
```

## More

- [Reference](docs/reference.md): every setting, answer and log field, and a second project or person.
- [Run it in your own network](docs/local.md): settings, limits, metrics, upgrade.
- [Operations](docs/operations.md): limits, cost, keeping strangers out, stopping a flood, emptying the cache,
  removing a project.
- Help: [open an issue](https://gitlab.com/dunn.dev/stockhand/-/work_items), or report a vulnerability as
  [SECURITY.md](SECURITY.md) says. To change the code, read [CONTRIBUTING.md](CONTRIBUTING.md).
- License: [MIT](LICENSE). [forgehand](https://gitlab.com/dunn.dev/forgehand) is an optional companion project.
