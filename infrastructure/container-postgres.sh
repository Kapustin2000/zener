#!/usr/bin/env bash
# Local development Postgres for the Zener harness, using Apple's native
# `container` runtime (https://github.com/apple/container) instead of Docker.
#
# Mirrors infrastructure/docker-compose.yml 1:1 — same image major (postgres:15;
# `unique nulls not distinct` requires >= 15), same
# credentials/env-var names, same host port (127.0.0.1:15432), same data
# persistence contract. Pick ONE backend at a time: both bind host port 15432,
# so running the Docker Compose stack and this script simultaneously will
# fail with a port-in-use error on whichever starts second.
#
# Credentials come from the environment (documented, NON-SECRET local-dev
# defaults below — override by exporting POSTGRES_USER / POSTGRES_PASSWORD /
# POSTGRES_DB). No secret is stored in this file.

set -euo pipefail

NAME="zener-postgres15"
VOLUME="zener_pg15_data"
IMAGE="postgres:15"
HOST_PORT="15432"
PGUSER="${POSTGRES_USER:-zener}"
PGPASSWORD="${POSTGRES_PASSWORD:-zener_local_dev}"
PGDB="${POSTGRES_DB:-zener}"

require_container_cli() {
  if ! command -v container >/dev/null 2>&1; then
    echo "error: 'container' CLI not found. Install it: https://github.com/apple/container/releases" >&2
    echo "       (signed pkg installer; requires sudo. See infrastructure/README.md.)" >&2
    exit 1
  fi
}

ensure_system_running() {
  if ! container system status >/dev/null 2>&1; then
    echo "-> starting container system services (first run may install a kernel)"
    container system start --enable-kernel-install
  fi
}

ensure_volume() {
  if ! container volume inspect "$VOLUME" >/dev/null 2>&1; then
    echo "-> creating named volume: $VOLUME"
    container volume create "$VOLUME"
  fi
}

is_running() {
  container list --quiet 2>/dev/null | grep -qx "$NAME"
}

exists_any_state() {
  container list --all --quiet 2>/dev/null | grep -qx "$NAME"
}

wait_healthy() {
  echo "-> waiting for postgres to accept connections (up to 60s)"
  local tries=0
  until container exec "$NAME" pg_isready -U "$PGUSER" -d "$PGDB" >/dev/null 2>&1; do
    tries=$((tries + 1))
    if [ "$tries" -ge 12 ]; then
      echo "error: postgres did not become ready in time; check: container logs $NAME" >&2
      exit 1
    fi
    sleep 5
  done
  echo "-> postgres is ready"
}

cmd_up() {
  require_container_cli
  ensure_system_running
  ensure_volume
  if is_running; then
    echo "-> $NAME already running"
  elif exists_any_state; then
    echo "-> starting existing container: $NAME"
    container start "$NAME"
  else
    echo "-> creating and starting: $NAME ($IMAGE)"
    # PGDATA is a subdirectory of the mount, not the mount root: apple
    # container's named volumes are ext4-image-backed and always contain a
    # top-level `lost+found` directory, which makes postgres's initdb refuse
    # to initialize directly at the mount point ("directory ... exists but
    # is not empty"). Docker's volume driver has no such artifact, hence
    # docker-compose.yml can mount straight at /var/lib/postgresql/data.
    container run -d --name "$NAME" \
      -p "127.0.0.1:${HOST_PORT}:5432" \
      -e "POSTGRES_USER=${PGUSER}" \
      -e "POSTGRES_PASSWORD=${PGPASSWORD}" \
      -e "POSTGRES_DB=${PGDB}" \
      -e "PGDATA=/var/lib/postgresql/data/pgdata" \
      -v "${VOLUME}:/var/lib/postgresql/data" \
      "$IMAGE"
  fi
  wait_healthy
}

cmd_stop() {
  require_container_cli
  container stop "$NAME"
}

cmd_start() {
  require_container_cli
  container start "$NAME"
  wait_healthy
}

cmd_status() {
  require_container_cli
  container list --all
}

cmd_logs() {
  require_container_cli
  container logs -f "$NAME"
}

cmd_psql() {
  require_container_cli
  container exec -it "$NAME" psql -U "$PGUSER" -d "$PGDB"
}

cmd_reset() {
  require_container_cli
  echo "-> destroying container + volume (data loss): $NAME / $VOLUME"
  container stop "$NAME" >/dev/null 2>&1 || true
  container delete --force "$NAME" >/dev/null 2>&1 || true
  container volume delete "$VOLUME" >/dev/null 2>&1 || true
  cmd_up
}

cmd_down() {
  require_container_cli
  echo "-> full teardown (container + volume, data loss): $NAME / $VOLUME"
  container stop "$NAME" >/dev/null 2>&1 || true
  container delete --force "$NAME" >/dev/null 2>&1 || true
  container volume delete "$VOLUME" >/dev/null 2>&1 || true
}

usage() {
  cat <<EOF
Usage: $(basename "$0") <command>

Commands:
  up       Create (if needed) and start postgres; wait until ready
  stop     Stop the container (keeps data)
  start    Start an already-created, stopped container
  status   Show container state (container list --all)
  logs     Follow container logs
  psql     Open an interactive psql session
  reset    Destroy container + volume, then recreate fresh (DATA LOSS)
  down     Full teardown: stop + delete container + delete volume (DATA LOSS)
EOF
}

case "${1:-}" in
  up) cmd_up ;;
  stop) cmd_stop ;;
  start) cmd_start ;;
  status) cmd_status ;;
  logs) cmd_logs ;;
  psql) cmd_psql ;;
  reset) cmd_reset ;;
  down) cmd_down ;;
  *) usage; exit 1 ;;
esac
