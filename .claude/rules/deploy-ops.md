---
paths:
  - "deploy/**"
  - "docker-compose*.yml"
  - "Dockerfile*"
  - ".github/workflows/**"
  - "docs/runbook-production.md"
  - "__tests__/{ingress,deploy-script,backup-script,portal-image}.test.ts"
  - "package.json"
  - "scripts/check-pack.js"
  - "scripts/third-party-notices.js"
  - "__tests__/{container-config,iris-image,check-pack}.test.ts"
  - "docker/**"
---

### TLS Ingress (issue #347)

`deploy/nginx/iris.conf` is a site file for the host's existing nginx (it already owns
443), not a proxy container. The operator fills in `server_name`, the certificate
paths and the two upstream ports (iris-api `127.0.0.1:4000`, portal `127.0.0.1:3000`),
then `nginx -t` and reloads. `/v1/` (REST and WSS) goes to iris-api, the rest to the
portal. No host details in the repo (`repo-hygiene.test.ts`).

- **Overwrite, never append.** `X-Real-IP` and `X-Forwarded-For` are set to
  `$remote_addr`. `$proxy_add_x_forwarded_for` appends to the client's value, and
  BetterAuth (no `trustedProxies`) then trusts nothing and puts everyone in one
  bucket. `createAuth()` pins `ipAddressHeaders: ['x-real-ip']`, so a client-sent
  `X-Forwarded-For` never picks a counter, and pins `disableIpTracking: false` (no IP
  means no rate limit at all). Portal E2E therefore picks its counter with `X-Real-IP`.
  `X-Forwarded-Host` is overwritten too (Next checks server actions against it) and
  `Forwarded` cleared.
- **The portal must be reachable only through the ingress** (loopback bind, never a
  published or public port). In production a request without `X-Real-IP` lands in
  BetterAuth's shared `no-trusted-ip|<path>` bucket (sign-in: 3 per 10s for everyone
  at once), and any local process that reaches the port can name any `X-Real-IP`.
- **`X-Iris-Probe` is cleared.** Behind the proxy every peer is loopback, so a
  forwarded header would claim the healthcheck's extra slot (#342).
- **`add_header` and `proxy_set_header` inherit only into a location with none of
  its own.** The security headers live at server level only; `/v1/` needs
  `Upgrade`/`Connection`, so it repeats every `proxy_set_header`. A test checks each
  location, and nginx's own 429 (`always`).
- **`limit_req_zone` and `map` must be in `http {}`.** A site file is included there,
  so they sit at its top. Their names are global to the host's nginx: everything is
  prefixed `iris_` (a second `$connection_upgrade` fails `nginx -t`).
- **Throttle key is `$iris_client_key`**: IPv4 whole, IPv6 by its /64 (a map over
  the first 8 bytes of `$binary_remote_addr`; nginx's PCRE matches bytes). Keyed on the
  full address, one /64 holder rotates into 2^64 fresh budgets. The test feeds IPv6
  addresses through a test-only realip header (`X-Test-Client`, trusted from `::1`).
- **TLS 1.2 is ECDHE + AEAD only** (`ssl_ciphers`). On a shared 443 the handshake may
  be settled by the host's `default_server` before SNI picks this block, so the
  operator checks that server's `ssl_protocols`/`ssl_ciphers` too.
- **`/v1` (no slash) is a 301 to `/v1/`** from nginx, never proxied. Locations match
  the decoded path, so `/api/%61uth/` gets the auth throttle.
- **Throttles**: `/v1/` 5 r/s per client, burst 20 (an org's 300/min; counts upgrades,
  not messages); `/api/auth/` 10 r/s, burst 20 (BetterAuth's general 100/10s; its
  per-route rules still apply behind it). Reads 75s, above the 30s heartbeat.
- **Test** (`ingress.test.ts`): the template with only ports, upstreams and a
  self-signed cert substituted, in `nginx:1.29-alpine` on `--network host`. Required
  under `CI`, skipped locally without Docker. "Per IP" is shown with `127.0.0.1` vs
  `::1`. The image's OpenSSL refuses TLS 1.1 on its own too, so the TLS check pins the
  outcome, not the `ssl_protocols` line.

### Production Deploy (issue #273)

`deploy-production` (ci.yml) promotes digests; it never builds. Runbook:
`docs/runbook-production.md`. Compose: `docker-compose.production.yml` (iris-api, worker,
portal, postgres; every image pinned by digest, app images only from `${IRIS_IMAGE:?}` /
`${PORTAL_IMAGE:?}`).

- **The security boundary is the protected `v*` tag + the `production` environment's
  tag-only rule and required reviewer**, not the workflow. Without them a collaborator's
  branch workflow could run in `production` and read its secrets. The job runs only on
  a `v*` ref, for a dispatch too (no tag input: an input would let a branch run deploy).
- **`staged-<sha>` is a record, not a boundary**: deploy-staging tags both images
  (`imagetools create`, no rebuild) as its *last* step; anything with `packages: write`
  could move it. Since #440 it is written only after deploy.sh brought the hosted stack up
  healthy on staging (see "Staging runs the hosted stack" below).
- **One directory per release** (`releases/<tag>-<run>-<attempt>/`: compose, settings.env,
  per-release secrets); `shared/secrets/` holds pg_password, master_key, database_url
  (rewritten only if it differs: serving containers mount it). `current` is switched only
  once the new release is healthy (after the gates and the health wait), so a deploy cut
  off mid-way keeps its rollback target. Postgres is recreated only when its pinned digest
  changed (a deliberate upgrade, before the gates, not rolled back);
  rollback runs compose from the previous release's directory (its files, settings,
  images). Compose always runs from a release's **real path**, so bind mounts name that
  release's files; via the `current` link a restart would follow the link.
- **Migrations are forward-only; rollback relies on expand/contract.** `migrateToLatest()`
  succeeds as a no-op when the database has migrations the release does not know and all
  of its own are applied (an older release on a newer schema), and refuses when it also
  has pending ones (branched off before the newer release). Kysely alone throws
  "corrupted migrations" for both.
- **Health**: iris-api `GET /health/ready` -> 200 (unauthenticated, 503 while draining;
  #309). Portal `/api/health` (dynamic, `no-store`): 200 only
  when getAuth() builds, the master key loads and `select 1` answers; 503 with no detail.
  Worker: `probeDatabase()` at startup (exit 3), heartbeat file written per poll and every
  30s during a job (`IRIS_WORKER_HEARTBEAT_FILE`), compose fails it at 180s.
- **Portal image** (`Dockerfile.portal`, context = repo root): Next `output:
  'standalone'` traced from the repo root (`outputFileTracingRoot`), server at
  `apps/portal/server.js`. Its ignore file is `Dockerfile.portal.dockerignore`, which
  only BuildKit reads (the legacy builder ignores it and fails on `apps/`). Keep
  `apps/portal/e2e` and `__tests__` in the context: `next build` type-checks them.
  `next start` (portal E2E) still works with standalone output.
- **The SMTP check is compiled separately**: `scripts/verify-smtp.ts` → tsc CommonJS
  into `/app/verify` (own `{"type":"commonjs"}`), plus `node_modules/nodemailer`
  copied in, since Next bundles nodemailer into chunks and does not trace it. It
  shares `lib/mail.ts` with the portal and has its own 15s timer (nodemailer waits 2
  min on a blackhole).
- **uid 1001 everywhere.** The portal image runs as `portal` (1001) like pwuser, so the
  deploy writes every app secret file once, owned by 1001. `pg_password` is 70.
- **Optional settings reach the containers through the deploy job (#549)**: object storage
  (`IRIS_S3_*` to iris, worker and portal) and managed AI (`IRIS_MANAGED_AI_*` to iris) come
  from the `production` environment. Compose passes each as `${NAME:-}` (empty is unset to
  the services' own readers), the two secret files are always written (empty when unused,
  so the mounts exist), and `settings.env` names a `_FILE` path only when its secret was
  given: a `_FILE` var set without the rest would be a partial config (exit 3).
- **`_FILE` secrets go through `readSecretEnv()`** (src/secret-env.ts): `resolveDatabaseUrl`,
  `resolveKeyring`, `hostedServices`' `BETTER_AUTH_SECRET`, and the portal's
  `BETTER_AUTH_SECRET` / `SMTP_URL`. Do not add another reader.
- **`deploy-script.test.ts`** pushes busybox images to a `registry:2` on a loopback port
  so refs are real digests, and stages release directories as the job does. COPY-only
  Dockerfiles (each RUN is a container: tens of seconds on a loaded WSL daemon) and
  `BUILDX_BUILDER=default` (CI's setup-buildx-action makes a docker-container builder
  current, which would not load the image). The worker uses the production compose
  file's own heartbeat check. Bash reads a script while running it: do not edit
  `deploy.sh` during a run.
- **Every action is pinned to a commit SHA (#359)**, version in a trailing comment;
  Dependabot's github-actions entry updates both. The one floating ref is
  `frankbria/glm-review/.../review.yml@main`, deliberately (check-workflow-calls.yml says
  why); `container-config.test.ts` fails on any other. Staging, like production, refuses to
  deploy without `SSH_KNOWN_HOSTS` (no ssh-keyscan trust-on-first-use), and both deploy jobs
  have `timeout-minutes`. Staging's OAuth client carries only `tag:ci` (#535), and the
  workflow's `tags:` must equal the client's full tag set exactly.
- **Production's `SSH_KEY` is optional (#515).** The production box answers ssh with
  Tailscale SSH, which ignores client keys and authorizes by the tailnet policy, so the
  preflight does not require the key and the deploy step passes `-i` only when it is
  set. The security boundary there is the policy's `ssh` rule for the job's tag
  (`TS_TAGS`), not a key; the host key is still pinned by `SSH_KNOWN_HOSTS`. Staging still
  requires a key.
- **The preflight can't see a repository-level fallback (#515).** `secrets.X`/`vars.X`
  resolve environment, then repository, then organization, so a repository secret named
  `BETTER_AUTH_SECRET` or `SMTP_URL` satisfies the production preflight even when the
  `production` environment lacks its own. No job-side check can tell the scopes apart
  (`GITHUB_TOKEN` can't read secret metadata); keep staging's values in the `staging`
  environment and check the production environment by name before a `v*` tag.
- **A green `review` check is not proof of a review (#565).** The shared workflow tries
  Codex, then Kimi, then the `base_url` model, and keeps the check green when a provider
  rejects the request (quota, credentials). If a later reviewer then reviews, the PR shows
  only that review (a quota failover is in the job summary alone). If the last reviewer
  is rejected, the PR gets "⚠️ Third Party Review did not complete" with the provider's
  message, and when no reviewer reviewed, "Reviewer failover" says "No reviewer produced a
  review for this commit". A real review is a comment headed "Third Party Review —
  <model>". Before merging, read the comments, not the check.
- **No raw ESC byte in a tracked file (#644).** `gh pr diff` refuses to print a diff that
  holds a terminal escape sequence, and the shared workflow's "Fetch the PR diff" step
  (Codex's input) has no `--allow-escape-sequences` yet, so one such byte within three
  lines of a change fails `review / review` in seconds and leaves only the fallback
  reviewers. Write `\x1b` in source; `repo-hygiene.test.ts` fails on the byte itself.
  The workflow-side flag is a patch on #644 for `frankbria/glm-review`.
- **Tag pushes already ran `build`** (`on: push` has no filter); adding
  `workflow_dispatch` leaves push/PR behaviour unchanged.

### Staging runs the hosted stack (issue #440)

`deploy-staging` builds both images, then deploys **those digests** the way
`deploy-production` does: `docker-compose.production.yml` + `deploy/deploy.sh` from a
release directory (`/opt/iris-staging/releases/staging-<sha12>-<run>-<attempt>/`), the
release's secrets from the `staging` environment, `pg_password` / `master_key` generated
once in `shared/secrets/`. Then it proves what the healthchecks stop short of (sandboxed
Chromium in iris *and* the worker, the CLI, both host ports answering), and only then
writes `staged-<sha>`. Container-config tests pin the job's shape and that its secret
files and `_FILE` pointers equal production's.

- **Project name `iris-staging`, not the file's `name: iris-production`.** settings.env
  sets `COMPOSE_PROJECT_NAME='iris-staging'`; deploy.sh copies it into `.env`, and compose
  takes a `.env` `COMPOSE_PROJECT_NAME` over the top-level `name:` (a test runs `docker
  compose config` on it). Containers, network and volumes are `iris-staging-*`, so the
  two stacks cannot collide on one box. Backup/watchdog/retention on staging need their
  `*_COMPOSE_PROJECT=iris-staging` and `DEPLOY_DIR=/opt/iris-staging`.
- **Ports default to 14000 / 13000** (`vars.IRIS_API_PORT || '14000'`): the staging box
  is shared and the token-mode server held 4000. The host's nginx site points there.
- **Preflight**: no box secrets → skip (a fork stays green); box configured but
  `BETTER_AUTH_SECRET`, `SMTP_URL`, `PORTAL_URL` or `SMTP_FROM` missing → fail by name
  before anything is built. A silent skip would leave production nothing to promote.
- **The deploy user must be able to create `/opt/iris-staging`** (or the operator
  creates it once, owned by that user); the job says so when it cannot.
- **The smoke step needs `curl` on the box** (host-loopback checks of both ports).
- `docker-compose.staging.yml` stays as the token-mode reference and what
  `iris-image.test.ts` runs; nothing deploys it.

### Staging's object store (issue #514)

`docker-compose.staging-s3.yml`: SeaweedFS (image pinned exactly as CI's step; a test
compares them), `-s3.config` identities (never anonymous), `127.0.0.1:18333`, volume
`seaweedfs-data`. Runbook "Artifact storage" → "Staging's store".

- **Staging only, through `COMPOSE_FILE`.** deploy-staging copies the file into the
  release and writes `COMPOSE_FILE='docker-compose.yml:docker-compose.staging-s3.yml'` into
  settings.env; deploy.sh copies that into `.env`, so every compose command of the release
  (the gates, the rollback, an operator's) runs both files. deploy-production never copies
  it (a test fails on `staging-s3`, `seaweedfs` or `COMPOSE_FILE` in its job).
- **deploy.sh starts every non-app service before the gates** (`config --services` minus
  iris/worker/portal), not just postgres. The list is a plain assignment so a failing
  `config` stops the script; an empty list would make `up` start the app services too.
  A release without the file drops the store as an orphan (its volume stays).
- **A data service's mounted files live in `shared/`, never in the release.** Compose does
  not recreate a service when only a secret file's *path* changes (the deploy-script test
  saw it keep the first release's mount), so a per-release file would be pruned from under
  it and a restart would fail on the missing bind source. Hence
  `shared/secrets/seaweedfs_s3.json`, rewritten only when it differs (as `database_url`),
  owned by **uid 1000**: the image's entrypoint runs the server as `seaweed` (su-exec), so a
  root-owned 0600 file is unreadable. A local test passes either way when your own uid is
  1000, which hid this until review.
- **The key never leaves the box**: `shared/secrets/s3_secret_access_key` is generated once;
  the identity file and the release's `secrets/s3_secret_access_key` are built from it on
  the box (`printf` is a builtin: no command line holds it). No GitHub secret.
- **The endpoint is the one setting** (`vars.IRIS_S3_ENDPOINT`): with it the job writes the
  bucket (`iris-staging`), key id (`iris-staging`) and `_FILE` pointer; without it the store
  runs and the services are not pointed at it (a partial config exits 3). It must be an
  https origin the browser reaches and SeaweedFS sees unchanged (`artifact-store.ts`
  refuses http except loopback; SigV4 signs host and path), i.e. a host nginx site for a
  name of its own. Set since #711. The worker and the API upload through that same public
  name (a hairpin to the box's global address, which the egress firewall allows), so a
  broken site breaks the jobs as well as the portal's images.
- **Smoke step**: creates the bucket once (`weed shell` `s3.bucket.create`, guarded by
  `s3.bucket.list`, which also confirms it) and requires an unsigned GET to be 403.
- **Managed AI stays iris-only** (#549's decision, kept in #514): the worker runs tenant
  pages and makes no AI call yet.

### Zero-downtime deploys (issue #316)

`deploy.sh` rolls the app services behind the stack's own `proxy` (nginx, digest-pinned, a
**TCP** `stream` proxy: WebSockets and the host nginx's headers pass through). Runbook
"Zero-downtime deploys". `deploy-script.test.ts` holds a request open through the real
proxy across a deploy; `container-config.test.ts` pins the order.

- **Why a proxy in the stack, not the host's nginx**: the host site is the operator's (root,
  `nginx -t` + reload), and deploy-production may not change. The proxy owns the host
  ports; iris and the portal publish nothing, so two of each can run at once.
- **Rolling = compose scale**: `up -d --no-deps --no-recreate --scale <svc>=<n+1>` starts one
  new container per service from the new release and leaves the old (diverged) ones alone.
  New = `ps -aq` after minus before. `wait_healthy` polls the new ids (not `up --wait`,
  which would also wait on the old ones). `docker compose exec <svc>` picks any running
  container, so the smoke step and the runbook's commands still work after a deploy.
- **The switch is a file and a reload**: `shared/proxy/upstreams.conf` names the new
  containers (`server <name>:<port> resolve`, nginx >= 1.27.3 OSS, resolver 127.0.0.11, so
  a restart's new address is followed), plus `server <address>:<port> backup`: nginx
  resolves a new name only after the new worker starts, so the address carries the first
  connections (codex review on #716), written atomically (tmp + mv in the bind-mounted
  directory), `nginx -t`, then `nginx -s reload`. Old workers keep their connections
  (`worker_shutdown_timeout 1h`). `nginx.conf` is a heredoc in deploy.sh, rewritten each
  deploy: production copies a fixed file list, so the config ships inside deploy.sh.
  Files 0644 in a 0755 directory: the proxy runs as uid 101.
- **Drain = no outside connections left**: `open_connections` reads the container's
  `/proc/net/tcp{,6}` for ESTABLISHED on its service port from anything but loopback (its
  own healthcheck). Up to `DEPLOY_DRAIN_TIMEOUT`, then `docker stop` (iris's #309 drain).
  The old worker gets `docker stop -t <drain>` at once, in the background: SIGTERM is
  "stop after the current job".
- **Failure before the switch removes the new containers** (whatever `up --scale` created,
  even when it failed partway) and restores `upstreams.conf.prev` only if this run's
  switch wrote it: the rolling path deletes any older `.prev` first, since it names
  containers long gone (codex review). The serving ones were never touched (no
  previous-directory rollback on this path). Between the reload and `point_current` there
  is no recovery: two local commands, accepted. The cold path (no `upstreams.conf`, or no proxy container: a
  rollback to a pre-#316 release removes it as an orphan) recreates in place as before
  and starts the proxy. Its rollback removes the proxy first when the previous release
  publishes the ports itself (no `proxy` service), and otherwise re-points the proxy at
  the previous release's recreated containers.
- **Orphans go at the switch** (`up --no-deps --remove-orphans proxy`), so staging's store
  still leaves with a release that drops its file.
- **The overlap**: two iris processes share Postgres and the `/data` volumes (SQLite locks)
  and have separate RPC buckets for one drain window (#714). The portal's BetterAuth
  counters are in the database (migration 0023).
- **Staging records it**: deploy-staging runs `scripts/rollout-watch.js` (iris image, host
  network) across deploy.sh and fails a rolling deploy whose held session or fresh
  requests saw a failure. A cold deploy only prints the record.

### Container egress firewall (issue #376)

Compose service `egress` (docker-compose.production.yml) runs `docker/egress-firewall.sh`
from the iris image: `network_mode: host`, `user: '0'`, `cap_drop: ALL` + `NET_ADMIN` and
`NET_RAW` only. Host chain `IRIS-EGRESS-<bridge>`, jumped to from `DOCKER-USER`
(`-i <bridge> ! -o <bridge>`) and `INPUT` (`-i <bridge>`): ESTABLISHED/RELATED and DNS
(53) return, then every non-global IPv4 range is REJECTed (TCP `tcp-reset`). Runbook
"Container egress firewall". `container-config.test.ts` pins it; `iris-image.test.ts` runs
the real script on the CI runner; `deploy-script.test.ts` checks the bridge name and the
probe's rollback.

- **Why host rules, from a container.** The apps hold no capabilities, and per-container
  rules die with the network namespace on every restart. Host rules keyed on the stack's
  bridge cover every app container, a restart and a rollback included, and touch no other
  stack. The service is the deploy applying them: no host step, no script outside the
  release (deploy-production copies a fixed file list, which must not change), and
  `restart: unless-stopped` re-applies after a reboot flushed them.
- **Only `deploy.sh` and the iris image carry it to production.** The script and
  `docker/egress-probe.js` ship in the image (with `iptables`, apt in the runtime stage);
  the service is in the production compose file. Nothing in deploy-production changed.
- **The bridge comes from deploy.sh**, after the data services created the network:
  `docker compose config`'s `name:` + `_default`, the `com.docker.network.bridge.name`
  option or `br-<12 of the id>`, appended to `.env` as `IRIS_EGRESS_BRIDGE`. A network
  with IPv6 is refused (the rules are IPv4 only). Not set on the default network in
  compose: changing an existing network's options means recreating it under the
  serving release, and a rollback's compose file would differ again.
- **`egress` is not a data service**: deploy.sh's list excludes it and starts it on its own
  once the bridge is known, before the gates, so the SMTP check and migrations run behind it.
- **The backend is Docker's own**: the script writes into every one of `iptables-nft` /
  `iptables-legacy` that shows `DOCKER-USER` (both after a migration), and fails by name
  when neither does (Docker's nftables firewall backend has no such chain).
- **Fail closed**: nothing removes the rules (stop, removal, rollback). The loop re-checks
  every 30s with `-C` and re-applies with one `iptables-restore --noflush` (declaring the
  chain empties it). The healthcheck is the same check.
- **Each jump must be first in its chain** (`-S <chain> | sed -n 2p`, codex review): ufw
  puts its jumps atop `INPUT` on reload, and its ACCEPTs (22, 443) would then let the
  containers reach the host. The repair deletes every copy and inserts at 1.
- **Reboot window and pre-#376 rollback are accepted gaps** (runbook): Docker starts the
  apps and `egress` together after a reboot; a rollback to a release without the service
  removes it as an orphan (rules stay until reboot).
- **The probe needs a reset, not just a failure**: `egress-probe.js` passes only on
  `ECONNREFUSED`. A timeout is what a metadata-less host shows with no firewall, and the
  GitHub runner's metadata service answers, which the image test uses as its negative
  control. It runs in iris and the worker (the portal shares the bridge, so the rules).
- **DNS only to the host's non-loopback nameservers** (its `/etc/resolv.conf`, which a
  host-network container sees): Docker's embedded resolver forwards to those from inside
  the container's namespace, and they are often private (a VPS resolver, tailnet DNS); to
  a loopback upstream (systemd-resolved) it forwards from the host's (`ExtServers:
  [host(127.0.0.53)]` in a container's resolv.conf), which needs nothing. A blanket port-53
  exemption let containers reach any private address on 53 (codex review). A daemon.json
  `dns` setting is not read: lookups then fail, loudly, at the SMTP gate.
- **`192.0.0.9` and `192.0.0.10` return before `192.0.0.0/24` is refused**: IANA marks
  them globally reachable (PCP and TURN anycast).
- **Private dependencies are refused by design**: an SMTP relay or object store on a
  private/tailnet address needs a public address or a place on the stack's network.

### Backups (issue #274)

`deploy/backup.sh` (daily, `deploy/systemd/iris-backup.timer`, as root) and
`deploy/restore.sh`; setup, restore and the drill log are in `docs/runbook-production.md`.
The deploy job ships both scripts and the units into each release directory; it never
runs or installs them. The artifact bucket is the next section.

- **Root runs only root-owned files outside the deploy tree.** The unit runs
  `/usr/local/sbin/iris-backup`, a reviewed copy the operator installs; settings,
  recipients, rclone config and the failure hook are in `/etc/iris`, backups in
  `/var/backups/iris`. The deploy user owns `/opt/iris-production`, so a root timer
  running `current/backup.sh` would be a root code path for the deploy key. The script
  finds postgres by compose labels (`docker exec`), not via a release's compose file, and
  checks `State.Running` before the dump and again if it fails, so a container stopping in
  between gets the script's own "no running postgres container" (#570).
- **`age` to public keys only**; the identity stays off the box. No recipients: it
  refuses, it never writes plaintext. The master key is backed up as its own file.
- **Atomic and fail-closed**: `pg_dump | age` into `<name>.tmp` under pipefail, renamed on
  success, the temp file removed by an EXIT trap. Retention runs only after a success:
  per kind the newest `BACKUP_KEEP_MIN` stay whatever their age (clock jumps), the rest
  go once older than `BACKUP_KEEP_DAYS`; both validated (`10#`, >= 1) before anything.
  rclone copies the whole directory (`--include` the two patterns), so a failed copy is
  retried by the next run.
- **Restore replaces the `public` schema in one transaction**: `begin; drop schema public
  cascade; create schema public;` then `pg_restore -f -` (SQL) into `psql`, and `commit`
  only if pg_restore succeeded (`psql --single-transaction` would commit at EOF even
  after pg_restore died). So a dump older than the schema leaves no later tables and the
  dump's `kysely_migration`. The file is decrypted to /dev/null first.
- **The serving-database check compares server identity, not URL text**:
  `system_identifier` from `pg_control_system()` plus `current_database()`, queried on
  both connections inside the container (libpq honours `%69ris`, `?dbname=`, addresses).
  An unreadable `database_url` or an unidentifiable database refuses without `--force`.
  URLs reach the container as files in a 0700 temp dir mounted read-only (`-e` would
  show in `docker inspect`); the password moves to `PGPASSWORD` inside.
- **`pg_dump -Fc` compresses**, so a plaintext marker is absent from an unencrypted dump
  too. The test checks the `PGDMP` magic instead, and the restore checks content.
- **`backup-script.test.ts`**: the Postgres healthcheck uses `-h 127.0.0.1`: the image's
  init-time server listens on the socket only and then restarts, so a socket check goes
  healthy early and the first connection is cut. `age` comes from PATH (CI installs the
  apt package) or the pinned, checksummed release tarball cached in the temp dir. Each
  restore is one container start (~30 s on a loaded WSL daemon).

### Artifact bucket backups (issue #445)

Versions in the bucket plus an off-site copy; runbook "Artifact bucket backups".

- **Everything runs from what the deploy already ships**: `iris admin artifact-versioning
  [--enable]`, `artifact-versions <key>`, `artifact-restore <key> --version-id <id>`,
  `artifact-undelete <key|prefix/>` in the image (they need `IRIS_S3_*` only, no
  database), and the copy in `backup.sh`. A new script would need a deploy-job change.
- **`--version` is taken**: commander gives the program's version for it on any
  subcommand, with exit 0. Hence `--version-id`.
- **Old versions are pruned in code, not by a lifecycle rule**: `pruneVersions()` in the
  daily retention pass (`ARTIFACT_VERSION_DAYS` = 14, the backups' default window). A
  rule's enforcement differs by vendor and cannot be tested; this is the same everywhere.
  A version's age counts from when it **stopped being current** (the write time of the
  version in front of it), not from its own write time: a 60-day-old baseline replaced
  yesterday is one day into its 14.
- **A key's versions can straddle `ListObjectVersions` pages**, and versions and delete
  markers come as two lists. `keyVersions()` carries the page's last key
  (`NextKeyMarker`) into the next page. SeaweedFS timestamps have one-second resolution.
- **Undelete removes all of a key's delete markers** (no copy, history kept; all, because
  entries written within one second cannot be ordered), and the prune deletes spent markers
  only after the versions behind them went (a marker gone first would re-expose a purged
  image if the version's delete failed); restoring an overwrite is a
  `CopyObject` from the version. A purge on a versioned bucket only adds delete markers,
  so "purged" means unreadable at once and gone after the prune.
- **`removeBucket()` (tests) deletes versions first**: a versioned bucket is not empty
  while versions or markers remain.
- **The off-site copy is `rclone sync --backup-dir <remote>/replaced/<stamp>`**: a plain
  sync would empty the copy when the bucket is emptied, a plain copy would keep purged
  images for ever. `replaced/` directories are pruned by their name (a UTC stamp), not by
  `--min-age`: moved files keep their original modification time. `rclone lsf` exits 3
  when `replaced/` does not exist yet. The test's rclone is a stub; the sync has not run
  against a real rclone or bucket. The destination must be unversioned (the runbook says so).

### npm Package (issue #320)

- **Not published yet; install from source.** The npm name `iris-suite` is reserved by the
  owner; its 0.0.1 is an empty placeholder. `version` stays 0.0.1 until the first real release.
- **`npm run build` cleans `dist/` first**, and npm's `prepare` runs it before every pack and
  publish (it ran even with `--ignore-scripts` in npm 10.9 here), so deleted code cannot ship
  as stale output.
- **CI runs `npm run check:pack`** (`scripts/check-pack.js`, rules unit-tested): the
  `npm pack --dry-run` listing must hold every `bin`/`main` target, nothing outside `files`,
  and no `dist/*.js|.d.ts|.js.map` without a `src/*.ts`.
- `better-auth` (and the hosted server code) ships in the CLI package; a CLI-only install pays
  for it. Accepted until the package is published; a split server package is the option then.

### Container Deployment (issue #192)

`Dockerfile`, `.dockerignore`, `docker-compose.staging.yml` and
`docker/healthcheck.js` ship IRIS as a container. These constraints are easy to
break and expensive to rediscover:

- **Base image is `mcr.microsoft.com/playwright:v<version>-noble`**, tracking the
  `playwright` version in package.json. It carries Chromium *and* its system
  libraries, so no `playwright install --with-deps` at build time. Keep the tag in
  step with the library — they are matched pairs. Since 1.65.1 the image ships
  Node 26 while `.nvmrc` and CI stay on 24: the container runs a major ahead of
  the jest suite, and `iris-image.test.ts` is the only check on Node 26. Read the
  Node major from the image config's `NODE_VERSION` build arg before a bump.
- **Three stages, deliberately.** `better-sqlite3` has no prebuilt binary here
  and needs node-gyp, which the Playwright image has no `make` for; the compiler
  goes in a `deps` stage and never reaches the shipped image. That stage runs
  `npm ci --omit=dev --ignore-scripts` then `npm rebuild better-sqlite3`, because
  the full lifecycle fails: `"prepare": "npm run build"` needs TypeScript, which
  `--omit=dev` has just removed.
- **The container binds `0.0.0.0`, the host publishes on `127.0.0.1`.** Docker
  forwards a published port to the container's network interface, not its
  loopback, so a loopback bind inside the container refuses every connection
  while looking healthy. The security boundary is the host-side mapping.
- **`shm_size: 1gb`.** Chromium exhausts Docker's 64 MB default and the crash
  reads as an opaque browser disconnect.
- **Sandboxed Chromium needs `docker/seccomp-chromium.json`.** Every launch goes
  through `launchBrowser()` / `newHardenedContext()` in `src/browser.ts` (#331):
  sandbox on, Playwright's signal handlers off, downloads and service workers
  blocked. A guard test fails on any other `chromium.launch` / `browser.newContext`
  in `src/`. Docker's default seccomp allows `unshare`/`setns`/`clone`-with-namespace
  flags and `chroot` only to a container holding `CAP_SYS_ADMIN` / `CAP_SYS_CHROOT`,
  and compose drops every capability (#332). The profile is Docker's default
  (moby/profiles v0.2.3) plus one rule allowing those four. Do not swap in
  Playwright's published profile: it predates `clone3`, which then gets EPERM, and
  glibc falls back to `clone` only on ENOSYS. The deploy probe launches through the
  factory, so it proves the sandbox on the real host.
- **Runtime hardening lives in `docker-compose.staging.yml` (#332)**: `init`,
  `cap_drop: ALL`, `no-new-privileges`, `read_only` with tmpfs for `/tmp` and
  `/home/pwuser`, memory/CPU/pids limits, `stop_grace_period` above the server's
  5s force-exit. `__tests__/container-config.test.ts` pins each one. Measured in
  this image: ~20 pids for the idle server, ~60 more per browser session.
- **The token is a compose secret file**, `IRIS_CONNECT_TOKEN_FILE`, not an env
  var (`docker inspect` shows env). It is a bind mount, so the host file's owner
  and mode apply: readable by uid 1001, inside a 0700 directory.

- **The image is built and run on every push and PR (#306)**, not only by the staging
  deploy. CI's `build` job builds `iris:ci` and `__tests__/iris-image.test.ts`
  (`IRIS_TEST_IMAGE`, required under CI) runs it from `docker-compose.staging.yml`
  **unchanged** (copied with the seccomp profile and throwaway secrets into a temp project
  directory, image tagged `ghcr.io/frankbria/iris:ci-<pid>` via `IRIS_TAG`): `healthy`,
  sandboxed `launchBrowser()` via `docker exec`, the negative control (Docker's default
  seccomp must fail with "Chromium could not start its sandbox"), `touch /data/probe` as uid
  1001, and no `next`/`react`/`@hugeicons` in the image. The compose file fixes
  `container_name: iris-staging` and `127.0.0.1:4000`, so both must be free.
  `container-config.test.ts` fails when a Dockerfile Playwright tag differs from the
  lockfile's `playwright`, and Dependabot has a `docker` entry: a bump of either alone stays
  red until the other is in the same PR. Locally, without the buildx plugin, build with
  `DOCKER_BUILDKIT=0 docker build -t iris:local .` (BuildKit without buildx fails, and a
  docker-container builder does not load the image).

- **Supply chain (#360).** Every `FROM` in `Dockerfile` and `Dockerfile.portal` is pinned by
  digest (`tag@sha256:…`; Dependabot's docker entry bumps both). CI writes a CycloneDX SBOM per
  image with a digest-pinned Trivy (one image copy, `--timeout 15m`; the default timed out on
  this host), scans the SBOM, fails on a fixable CRITICAL, lists fixable HIGH, and uploads the
  SBOMs as the `image-sboms` artifact. The runtime image has no npm (`rm -rf
  /usr/lib/node_modules/npm …`: nothing uses it at runtime, and the base image's global npm
  carried all the Node.js findings). `/app/THIRD_PARTY_NOTICES.txt` is generated in the deps
  stage by `scripts/third-party-notices.js` from what `npm ci --omit=dev` installed (the root
  lockfile also lists the portal's packages, which are not installed, so it reads installed
  `package.json`s, not lockfile entries).

- **Dependency audit gate (#363).** The last step of CI's `build` job is
  `npm audit --omit=dev --audit-level=high`: a high or critical advisory in a production
  dependency fails the build, and both deploy jobs `need` it. The root lockfile holds the
  portal workspace's dependencies too, so the one command covers both packages. It fails
  closed when the registry's advisory endpoint does not answer (exit 1, "audit endpoint
  returned an error"): re-run the job. Development dependencies are outside it on
  purpose: their advisories come as Dependabot security updates (the `security-updates`
  group), and `npm audit`'s "fix" for several of them is a major downgrade (`jest@25`). A
  fix that a package in between holds back is an `overrides` entry in the root
  `package.json`; an advisory with no fix holds deploys until the dependency is replaced
  or fixed, and the gate is never weakened to get past it (runbook, "When the dependency
  audit fails"). `container-config.test.ts` pins it: the exact command as the build job's
  last line (so no `if:`, `shell:` or `working-directory:` under it), no
  `continue-on-error` or `defaults:`, both deploys with `needs: build` and no status
  function (`always()`) in their `if`, and the portal recorded in the root lockfile. A
  step added after the audit fails that test: put new steps above it.

The healthcheck completes an authenticated JSON-RPC round trip rather than a TCP
open — the socket listens long before the browser layer is usable. It lives in a
file because compose interprets `${...}` in an inline script as its own syntax.

### Public Status Page (issue #317)

Owner decision 2026-11-26: option C. `.github/workflows/status.yml` (schedule `*/5` +
dispatch) runs `scripts/status-probe.js` (plain CommonJS, no dependencies, unit-tested in
`__tests__/status-probe.test.ts` against a real local server) and publishes to GitHub Pages.
Runbook "Status page" has the owner's settings.

- **Off until configured, and safe before.** The `config` job only reads the
  `STATUS_PROBE_URL` **secret**; `publish` (the only job naming `github-pages`, Pages
  actions or Pages permissions) runs only when it is set. Referencing the environment would
  create it, and `configure-pages` fails while Pages is off. A test pins both.
- **A secret, not a variable**: Actions logs are public and secrets are masked; the script
  prints status codes only and the page never shows the URL (#329).
- **History travels in the Actions cache** (`.status-history/status.json`,
  `STATUS_HISTORY_FILE`): `actions/cache/restore` with a per-run key
  (`status-history-<run_id>-<attempt>`) and `restore-keys: status-history-` (newest entry
  wins), `actions/cache/save` right after the probe, before any step that can fail. Reading
  it back from Pages (still the fallback when the cache has nothing, via `configure-pages`'s
  `base_url` and a `?t=` cache-buster) reset and froze it (Dec 13-18 logs: 288, then 2, stuck
  at 48, 69, 77), and the alert streak needs it. Filtered (ISO time, two booleans), capped
  at 288 checks. Nothing is committed. Unreadable everywhere: a fresh history.
- **Probes** are the runbook's "Uptime from outside": `/` 200 or a same-origin redirect to
  `/login`; `/v1/jobs/x` 401 (anything else, 502 included, is down). One retry after 5 s.
- **Red only after `ALERT_AFTER` (3) down checks in a row** (`downStreak`, checks at most
  30 min apart count): the page publishes, then the last step fails the run, so GitHub's
  failed-workflow mail is the alert. A single down check only warns: from Nov 26 to Dec 18
  about 1 check in 8 timed out on both probes from GitHub's runners and the next passed
  (about 30 red runs a day for nothing). Outputs `healthy`, `down_streak`, `alert`.
- **The Pages deploy is retried once after 30 s** (`continue-on-error` and a 3 min `timeout` on `deploy`, then
  `deploy_retry` if its outcome is `failure`; the environment `url` takes either's
  `page_url`): deploy-pages' artifact listing lags the upload ("Found 0 artifact(s)", 13 of
  100 runs on 2026-11-28). A test pins it.
- **Portal link**: `IRIS_STATUS_URL` (https only, `readContacts().status`, malformed throws
  so `/api/health` fails) shows a "Service status" section on `/contact`. Compose passes it
  to the portal; `deploy-staging` and `deploy-production` write it from `vars.IRIS_STATUS_URL`
  when set (production since #515; tests pin both).
