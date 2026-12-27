#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$ROOT"
NAME="zener-test-db-$$"
LABEL="dev.zener.task=zener-test-db"
PORT=''
cleanup() {
  if docker container inspect "$NAME" >/dev/null 2>&1; then
    docker rm -f -v "$NAME"
  else
    echo "No runner container remains: $NAME"
  fi
}
trap cleanup EXIT HUP INT TERM

# Docker assigns an unused host port atomically, avoiding port probing races.
docker run -d --name "$NAME" --label "$LABEL" --tmpfs /var/lib/postgresql/data:rw,size=512m -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=localtest -e POSTGRES_DB=zener -p 127.0.0.1::5432 postgres:15-alpine >/dev/null
PORT=$(docker port "$NAME" 5432/tcp | awk -F: 'NR == 1 { print $NF }')
if [ -z "$PORT" ]; then echo 'Could not determine disposable PostgreSQL port' >&2; exit 1; fi
ready=0
i=0
while [ "$i" -lt 60 ]; do
  if docker exec "$NAME" pg_isready -U postgres -d zener >/dev/null 2>&1; then ready=1; break; fi
  i=$((i + 1))
  sleep 1
done
if [ "$ready" -ne 1 ]; then echo 'Disposable PostgreSQL did not become ready' >&2; exit 1; fi

ZENER_DATABASE_URL="postgresql://postgres:localtest@127.0.0.1:$PORT/zener" DATABASE_URL="postgresql://postgres:localtest@127.0.0.1:$PORT/zener" ZENER_PG_HOST= ZENER_PG_PORT= ZENER_PG_USER= ZENER_PG_PASSWORD= ZENER_PG_DATABASE= npm test -- "$@"
