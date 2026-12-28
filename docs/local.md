# Run it in your own network

The same cache as one program for Linux on x86-64, for example beside your CI runners. It needs no Cloudflare
account: it keeps small files in SQLite and larger ones on disk. The rules, the paths and the answers are those of
the Worker, and the [reference](reference.md) holds for both.

- Only CI jobs on gitlab.com can fill it, as with the Worker. The program must reach
  `https://gitlab.com` for the public keys, once an hour.
- It speaks plain HTTP. Put a proxy with TLS in front, or the tokens cross your network readable.
- It is new, and not run in production yet. CI tests it with the newest Bazel and the last 8.x.

## Start it

You need [Podman](https://podman.io) and systemd. Take `<tag>` from the
[releases](https://gitlab.com/dunn.dev/stockhand/-/releases); v0.2.0 and older have no image.

1. Write `/etc/stockhand/config.json`. A project's settings are those of the README's
   [step 3](../README.md#install), and its step 2 makes the token and the hash.

   ```json
   {
     "host": "cache.example.com",
     "projects": {
       "my-app": {
         "max_bytes": 200000000000,
         "readers": [{ "name": "ann", "sha256": "<hash>" }],
         "ci_rules": [
           { "issuer": "https://gitlab.com", "access": "read", "claims": { "project_id": "123" } },
           { "issuer": "https://gitlab.com", "access": "write", "claims": { "project_id": "123",
             "ref_path": "refs/heads/main", "ref_type": "branch", "ref_protected": "true",
             "pipeline_source": "push" } }
         ]
       }
     }
   }
   ```

   The file holds no secret. The program runs as user 65532, so make it readable:
   `sudo chmod 644 /etc/stockhand/config.json`.

2. Write `/etc/containers/systemd/stockhand.container`:

   ```ini
   [Container]
   Image=registry.gitlab.com/dunn.dev/stockhand:<tag>
   Volume=/etc/stockhand/config.json:/etc/stockhand/config.json:ro,Z
   Volume=stockhand:/data:U
   PublishPort=127.0.0.1:8080:8080
   ReadOnly=true
   DropCapability=all
   NoNewPrivileges=true
   HealthCmd=["/stockhand","health","/etc/stockhand/config.json"]

   [Service]
   Restart=always

   [Install]
   WantedBy=multi-user.target
   ```

   `:U` gives the volume to the program's user. Without it the program ends and says that it cannot use `/data`.

3. Start it, and ask for its health:

   ```sh
   sudo systemctl daemon-reload
   sudo systemctl start stockhand
   curl -i --retry 5 --retry-connrefused http://127.0.0.1:8080/healthz
   ```

4. Put your proxy in front. With Caddy this is all, if it has a certificate for the name:

   ```
   cache.example.com {
     reverse_proxy 127.0.0.1:8080
   }
   ```

   For a name that only your network knows, add the line `tls internal`: Caddy then makes the certificate itself. Every
   machine that uses the cache must trust Caddy's authority. With Fedora's package that is the file
   `/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt`.

Then [check](../README.md#check-that-it-works) and [use](../README.md#use-it) it as the README says.

Bazel does not use the machine's list of trusted authorities. With a private one, as from `tls internal`, it warns
`General OpenSslEngine problem` and builds without the cache. Name the list in `.bazelrc`, here Fedora's, which
`update-ca-trust` writes:

```
startup --host_jvm_args=-Djavax.net.ssl.trustStore=/etc/pki/ca-trust/extracted/java/cacerts
```

Without a container, download `stockhand-linux-amd64` from the release, make it executable with `chmod +x`, set
`data` to a folder that its user may write to, and run `./stockhand-linux-amd64 serve <file>`. It needs nothing
else on the machine.

## In front of a cloud

The program can also stand in your network in front of a [Worker](../README.md): a site. Results and files then cross
your line to Cloudflare once, and later builds get them from the site. Several sites can share one Worker.

- A site serves a result only when it holds all files of it. What it lacks it gets from the cloud, and it asks about
  each result again once a day.
- Uploads go to the cloud first, at the pace of your line, and the site keeps a copy. The job gets the cloud's answer.
- When the cloud is slow, blocked or gone, builds stay green. The site serves what the cloud confirmed in the last 7
  days, refuses uploads with a 507, and tries the cloud again once a minute. `/healthz` stays green.
- When something was removed from the cloud, or the cloud was emptied, the site hears of it within 5 minutes of use.

To set one up, first [install the Worker](../README.md#install). Then follow the steps above, with these differences:

1. Give the site a name of its own, for example `cache.internal.example.com`, and use that name in your proxy. The
   site must reach the cloud under the cloud's name, so do not let your DNS point that one at the site.
2. In `config.json`, `host` is the name of the cloud, and `upstream` makes it a site:

   ```json
   {
     "host": "cache.example.com",
     "upstream": { "door_file": "/run/secrets/stockhand-door" },
     "projects": { "my-app": { } }
   }
   ```

   `door_file` holds the value of the `x-door` header, if you have
   [a rule in front of the Worker](operations.md#keep-strangers-off-the-bill). Without such a rule, write
   `"upstream": {}`.
3. Take `readers`, `ci_rules`, `farm` and `removed` of each project from the Worker's settings, and change them in both
   places from then on. Give `max_bytes` at least the Worker's number, or the site is full before the cloud is. Leave
   out `max_requests`, `max_rows` and `max_puts`: they would hold here as well.
4. Store the door value as a secret. This waits for the value, then Enter and Ctrl-D. Podman 5.7 and older take it only
   from a pipe, so `cat` reads it:

   ```sh
   sudo sh -c 'cat | podman secret create --replace stockhand-door -'
   ```

   Then add this line under `[Container]` in `stockhand.container`:

   ```ini
   Secret=stockhand-door,uid=65532,mode=0400
   ```

5. In `.bazelrc`, `--remote_cache` names the site: `https://cache.internal.example.com/my-app`. So does the
   `machine` in `netrc`. The `aud` of the CI token keeps the cloud's name. Bazel no longer needs the `x-door` header:
   the site sends its own.
6. The README's checks do not ask the cloud, and pass without one. So look up a result three times too, and read the
   log:

   ```sh
   for i in 1 2 3; do curl -i --netrc "https://cache.internal.example.com/my-app/ac/$(printf %064d 0)"; done
   sudo journalctl -u stockhand | grep '"kind":"cloud"'
   ```

   You want three times 404 `not stored`, and no line from the log. A 401 means that the cloud does not know your token.
   A line `the cloud is away` ends with the reason: `it answered 403` is mostly a wrong door value.
   To correct it, repeat the command of step 4 and run `sudo systemctl restart stockhand`.

What else to know:

- The site has no login of its own. It asks the cloud with the login of the job or person that asks it, so each
  request counts there for them. The first builds at an empty site send about as many requests as without a site.
- It sends only the token of a login on, and refuses one of more than 8192 bytes with a 401. A CI token has about 2000.
- A person that you remove only from the Worker can still read what the site holds and has confirmed that day.
- A lookup waits for the cloud for up to 8 seconds, so keep `--remote_timeout=10s`, and let your proxy wait that long.
  If the files take longer, the action is built, and the next build finds them.
- An upload that the cloud does not take any further for 30 seconds ends with a 507. At most 256 uploads run at once,
  and others wait up to 30 seconds for their turn. Each takes up to 1 MB of memory.
- At most 128 results at once wait for their files. More than that are not kept, and their actions are built. Together
  they take a few MB of memory, and about 1 GB if each names 10,000 files.
- Without a container, let the program open 4096 files: `ulimit -n 4096`, or `LimitNOFILE=4096` in its unit. Each upload
  needs three.
- The site reaches the cloud directly, over HTTPS and never through `HTTPS_PROXY`. The cloud's certificate must come
  from a public authority.

## Settings

The program reads its file once, so restart it after a change. What it cannot start with, it says on stderr, and it
exits with 2. A mistake inside one project stops only that project: it answers 503, `/healthz` turns red, and the
log names the mistake. One in `ci_rules` refuses only the project's CI jobs, and only the log tells.

So check the file before you restart. `stockhand check <file>` starts nothing, names every mistake, those inside the
projects too, and exits with 2 if there is one. With the image:

```sh
sudo podman run --rm --security-opt label=disable -v /etc/stockhand/config.json:/etc/stockhand/config.json:ro \
  registry.gitlab.com/dunn.dev/stockhand:<tag> check /etc/stockhand/config.json
```

It reads the `door_file` too. If you have one, add `--secret stockhand-door,uid=65532,mode=0400` after `--rm`.

| Key | Default | What it is |
| --- | --- | --- |
| `host` | none | The cache's name, without `https://`. CI tokens must be made for it. Without it, every CI job is refused |
| `listen` | `0.0.0.0:8080` | Where it answers |
| `metrics` | off | Where it tells its [metrics](#watch-it) |
| `data` | `/data` | The folder for everything it stores. Only one program can use it at a time |
| `upstream` | off | Makes it [a site in front of a cloud](#in-front-of-a-cloud), at `https://<host>`. Its only key is `door_file`, a file with the value of the `x-door` header: at most 200 ASCII characters without spaces |
| `projects` | none | By name, each with its [project settings](reference.md#project-settings). At least one |

The list of projects has no stores to name: each project gets a folder in `data`.

The program gets GitLab's keys, and nothing else, through a proxy if `HTTPS_PROXY` is set, and minds `NO_PROXY`. `ALL_PROXY` comes
first if both are set. It trusts the public certificate authorities that are built into it, and no others, so a proxy
that opens TLS does not work.

## Limits

- `max_bytes` is 30 GB unless you set it. Take at most 80% of the disk for all projects together: it does not count
  the databases, of up to about 1.5 GB each.
- `max_requests`, `max_rows` and `max_puts` guard a bill, so here they hold only if you set them. Then a day may use
  a tenth, as in the Worker. Where none is set, [`/usage`](reference.md#usage) shows 9007199254740991, and for the
  day a tenth of that.
- `dollars` in `/usage` is what the same use would cost at Cloudflare. Here nobody bills it.
- When the disk is full, uploads get a 507 that says so, or a 503 if even the database cannot write. Builds go on
  without the cache.
- When a project needs room, the hourly run comes early, at most once a minute.

## Watch it

- `/healthz` is as in the [reference](reference.md#healthz). `stockhand health <file>` asks for it and exits with 1
  if it is red.
- The log is on stdout, errors on stderr: `journalctl -u stockhand`. Its [lines](reference.md#log-lines) are the
  Worker's.
- With `"metrics": "0.0.0.0:9090"`, `GET /metrics` on that address answers in Prometheus' format. To reach it from the
  machine itself, add `PublishPort=127.0.0.1:9090:9090` to `stockhand.container`. It names your projects and asks for no
  token, so do not open it to others.
- [`examples/alerts.yml`](../examples/alerts.yml) has alert rules for Prometheus. Put the name of your scrape job in
  place of `stockhand` in the first one.

| Metric | Labels |
| --- | --- |
| `stockhand_project_failed` | `project`: 1 if it has a mistake in its settings, other than in `ci_rules`, or its database cannot be read, else 0. One that fails has none of the next three metrics |
| `stockhand_last_run_timestamp_seconds` | `project` |
| `stockhand_bytes` | `project`, `store`: `blobs` or `db` |
| `stockhand_max_bytes` | `project` |
| `stockhand_answers_total` | `kind`, `method`, `status`, and `project` if the login was valid. `other` stands for any other path or method |
| `stockhand_cloud_requests_total` | Only at a site: what it sent to the cloud, by `project`, `kind`, `method` and `status`. `none` stands for no usable answer. An upload that its client broke off is not counted |
| `stockhand_cloud_away` | Only at a site: 1 while the cloud does not answer, else 0 |

## Upgrade

Read the [changelog](../CHANGELOG.md), change the tag in `stockhand.container`, and run
`sudo systemctl daemon-reload && sudo systemctl restart stockhand`. The program changes its tables by itself when it
starts. An older one does not start on a newer one's data.

A stop lets running requests finish for 8 seconds. A program that is killed loses nothing that it has confirmed. When
the machine loses power, the last few entries may be gone, and are built again.

## Verify a release

Program and image are signed with [cosign](https://docs.sigstore.dev/cosign/system_config/installation/), and so is
their provenance: the record of which commit and which CI job made them. For the image, from v0.5.0 on:

```sh
key=https://gitlab.com/dunn.dev/pipeline/-/raw/main/containers/estate.pub
image=registry.gitlab.com/dunn.dev/stockhand:<tag>
cosign verify --key $key --insecure-ignore-tlog=true $image
cosign verify-attestation --key $key --insecure-ignore-tlog=true --type slsaprovenance1 $image
```

For the program, in the folder where you downloaded it:

```sh
files=https://gitlab.com/api/v4/projects/dunn.dev%2Fstockhand/packages/generic
curl -fsSL -o signature.bundle "$files/stockhand/<tag>/stockhand-linux-amd64.bundle"
curl -fsSL -o provenance.bundle "$files/provenance/<tag>/stockhand-linux-amd64.bundle"
cosign verify-blob --key $key --insecure-ignore-tlog=true --bundle signature.bundle stockhand-linux-amd64
cosign verify-blob-attestation --key $key --insecure-ignore-tlog=true --type slsaprovenance1 \
  --bundle provenance.bundle stockhand-linux-amd64
```

The last two print `Verified OK`. cosign warns about the transparency log, a public record of signatures, because these
are not entered there.

## Empty a project, or remove it

Stop the program, delete the project's folder in `data`, and start it. With the volume from above:

```sh
sudo systemctl stop stockhand
sudo rm -r "$(sudo podman volume inspect stockhand --format '{{.Mountpoint}}')/my-app"
sudo systemctl start stockhand
```

To remove the project, take it out of the settings too. A folder that no setting names stays, and the log names it
at each start.
