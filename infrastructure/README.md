# infrastructure — local development Postgres 15

Local Postgres for Zener, with **two interchangeable
backends**. Pick one; both are pinned to the same image major, same credentials, same
host port, and the same data-persistence contract — they are not both meant to run at
once (both bind `127.0.0.1:15432`, so starting the second while the first is up fails on
the port bind, by design, not a bug).

| Backend | Runtime | Script / entry point | When to use |
|---|---|---|---|
| **`container` (macOS-native)** | Apple's lightweight-VM runtime, [apple/container](https://github.com/apple/container) | `infrastructure/container-postgres.sh` | No Docker Desktop license/overhead, Apple-silicon-native VMs. Requires macOS 15+ on Apple silicon (full networking needs macOS 26; irrelevant here — we only use default network + port publish). |
| **Docker** | Docker Engine / Docker Desktop | `docker compose -f infrastructure/docker-compose.yml ...` | Fallback — CI parity, or a machine without `container` installed. |

`ZENER_STORE_AUTHORITY` accepts only `postgres` (or unset); any other value is refused at startup.

- **Image:** `postgres:15` (exact major tag, never `latest`). PostgreSQL >= 15 is
  required: `src/store/adapters/postgres-schema.ts` uses `unique nulls not distinct`,
  which pre-15 servers refuse.
- **Port:** host `127.0.0.1:15432` → container `5432`, on both backends. Non-default host
  port avoids colliding with any host Postgres; bound to localhost only, never exposed
  beyond this machine.
- **Data:** a named volume survives `stop`/`start` and restarts, on both backends
  (Docker volume `zener_pg15_data` for Docker, `container` volume `zener_pg15_data` for
  `container` — separate namespaces, same name, no collision). Destroyed only by each
  backend's reset/teardown commands.
- **Credentials:** taken from the environment with documented NON-SECRET local-dev
  defaults. Nothing secret is committed here; override in your shell when needed:

  | Variable            | Default (local dev only) |
  |---------------------|--------------------------|
  | `POSTGRES_USER`     | `zener`                   |
  | `POSTGRES_PASSWORD` | `zener_local_dev`         |
  | `POSTGRES_DB`       | `zener`                   |

## Option A — `container` (macOS-native)

### One-time install

`container` needs macOS 15+ on Apple silicon. Homebrew has no prebuilt bottle for this
host's macOS version (only builds from source, which needs the full Swift/Xcode
toolchain), so install the signed Apple installer package instead:

```sh
curl -L -o /tmp/container.pkg \
  https://github.com/apple/container/releases/download/1.4.1/container-1.4.1-installer-signed.pkg
sudo installer -pkg /tmp/container.pkg -target /
```

This step needs an admin password — run it yourself in a terminal you control, not via
an automated agent. After installing, verify:

```sh
container --version
```

### Start / stop / reset

```sh
infrastructure/container-postgres.sh up      # create+start (or resume), wait for ready
infrastructure/container-postgres.sh status   # container list --all
infrastructure/container-postgres.sh stop     # stop, keep data
infrastructure/container-postgres.sh start    # resume a stopped container
infrastructure/container-postgres.sh psql     # interactive psql session
infrastructure/container-postgres.sh logs     # follow logs
infrastructure/container-postgres.sh reset    # DESTROY data, recreate fresh
infrastructure/container-postgres.sh down     # DESTROY container + volume, no recreate
```

`up` starts the `container` system service on first use (`container system start`,
installing the recommended kernel non-interactively) if it isn't already running.

> [!NOTE]
> `container run`'s named volumes are ext4-image-backed and always contain a top-level
> `lost+found` directory, which makes postgres's `initdb` refuse to run directly at the
> mount point (`directory "/var/lib/postgresql/data" exists but is not empty`). Worked
> around by setting `PGDATA=/var/lib/postgresql/data/pgdata` (a subdirectory of the
> mount) in `container-postgres.sh` — nothing you need to do, just why the script sets
> that env var where the Docker Compose file doesn't need to.

### Quick check

```sh
infrastructure/container-postgres.sh psql
# inside psql:
SELECT version();
```

## Option B — Docker Compose

### Start

From the repository root (no absolute local paths in committed docs):

```sh
docker compose -f infrastructure/docker-compose.yml up -d
docker compose -f infrastructure/docker-compose.yml ps   # wait for STATUS "(healthy)"
```

### Stop (keeps data)

```sh
docker compose -f infrastructure/docker-compose.yml stop
```

### Start again after stop

```sh
docker compose -f infrastructure/docker-compose.yml start
```

### Reset (destroy data, fresh cluster on next start)

```sh
docker compose -f infrastructure/docker-compose.yml down -v
docker compose -f infrastructure/docker-compose.yml up -d
```

### Complete teardown (containers + volume + network)

```sh
docker compose -f infrastructure/docker-compose.yml down -v
```

The named volume `zener_pg15_data` is removed by `down -v`; the postgres:15 image stays in
the local Docker image cache (remove separately with `docker rmi postgres:15` if desired).

The service uses `restart: unless-stopped`.

### Quick check

```sh
docker compose -f infrastructure/docker-compose.yml exec postgres \
  psql -U zener -d zener -c "SELECT version();"
```
