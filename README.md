![hero](hero.svg)

# stockhand

[![pipeline](https://gitlab.com/dunn.dev/stockhand/badges/main/pipeline.svg)](https://gitlab.com/dunn.dev/stockhand/-/pipelines)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
![built with GitLab](https://img.shields.io/badge/built_with-GitLab-FC6D26?logo=gitlab)

A Bazel remote cache on Cloudflare: one Worker, files in R2, index in D1.

**Not usable yet.** There is no release. CI runs Bazel 9.4.0 and 8.9.0 against it with
the flags below, on local storage.

A companion to [forgehand](https://gitlab.com/dunn.dev/forgehand).

## Setup

With the cache at `cache.example.com` and a project `my-app`, the Worker has two
variables: `HOST` is `cache.example.com`, and `PROJECT_MY_APP` is JSON like this.

```json
{"readers": [{"name": "ann", "sha256": "<SHA-256 of her token, in hex>"}],
 "ci_rules": [
  {"issuer": "https://gitlab.com", "access": "read", "claims": {"project_id": "123"}},
  {"issuer": "https://gitlab.com", "access": "write", "claims": {"project_id": "123",
   "ref_path": "refs/heads/main", "ref_type": "branch", "ref_protected": "true",
   "pipeline_source": "push"}}]}
```

The project's `.bazelrc`:

```
build --remote_cache=https://cache.example.com/my-app
build --remote_upload_local_results=false --remote_download_outputs=all
build --remote_timeout=10s --remote_retries=2
build --experimental_circuit_breaker_strategy=failure
build:main --remote_upload_local_results=true --remote_timeout=60s
```

A person's `~/.netrc`, with mode 600. Such a token can never write:

```
machine cache.example.com login ann password <token>
```

The GitLab job on main. It stores no secret; its ID token lasts as long as the job's
`timeout:`, or the project's job timeout without one, so set it short:

```yaml
build:
  rules: [{if: $CI_PIPELINE_SOURCE == "push" && $CI_COMMIT_BRANCH == "main"}]
  timeout: 30 minutes
  id_tokens:
    CACHE_TOKEN: {aud: "https://cache.example.com/my-app"}
  script:
    - export NETRC="$(mktemp)"; trap 'rm -f "$NETRC"' EXIT
    - echo "machine cache.example.com login ci password $CACHE_TOKEN" > "$NETRC"
    - bazel build --config=main //...
```

Limits:

- `max_bytes` (30 GB), `max_puts` (300,000 large uploads a month) and `max_requests`
  (3 million a month) can stand in a project's JSON. Past one, an upload gets a
  507 that says which limit it was and when it ends, and what is stored is still served.
  Past `max_requests` lookups get it too, and builds go on without the cache until the next
  month or a number above the count in the timer's log line. That count is a sample, right
  to a few percent.
- Cloudflare's paid plan includes 10 million requests a month for the whole account. Keep
  the sum of all projects' `max_requests` below that, less what your other Workers use.
- A refused request is still billed, about $0.32 a million, and so is one without a
  token. Only a rule in front of the Worker stops a flood; keep one ready.
- `--experimental_circuit_breaker_strategy=failure` makes a refused build stop asking
  after about a dozen errors. The price: any dozen early errors cost that build the cache.
  This needs Bazel 9. Bazel 8 takes the flag, but goes on asking after a refusal.
- A refused build stays green and warns once with the reason: no valid token, a token that
  may only read, or the limit that was reached. Bazel 9 adds a line when it stops asking.
  Bazel 8 may add a few lists of failed transfers that repeat the reason; that a
  token may only read is said only there. A netrc file that Bazel cannot read, or a token
  that expires in mid-build, ends the same way.
- Files over 100 MB are not cached; the upload is a warning.
- Keep `--remote_download_outputs=all`. With it, when a file is missing from the
  cache, the action runs locally without a word, and other cache errors only warn.
  Bazel's default mode ran the action again in our tests, but
  [an open bug](https://github.com/bazelbuild/bazel/issues/33831) in it can fail the build.
- Pin the C toolchain. Bazel does not see a different system linker at the same path.
- Build releases with `--remote_accept_cached=false`: whoever can run code in main's
  job can put any output into the cache.

## Operations

To drop all that a project has stored, after bad or stolen writes or when its database was
restored, run this on its database. Reads miss and uploads get a 507 at once; the next
hourly run deletes everything and opens the cache again. Its log line then has `emptying: 0`.

```
npx wrangler d1 execute <database> --remote --command "UPDATE state SET emptying = 1"
```

To remove a project, keep this order. Without its variable the timer skips it, and what is
left in the bucket goes on costing money.

1. Set its `readers` and `ci_rules` to `[]` and deploy, or builds fill it again.
2. Empty it as above, and wait until the bucket is empty. Files whose upload broke off go
   with a daily sweep once they are a day old, so that can take two days.
3. Delete the variable and the two bindings and deploy, then delete the database and bucket.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
