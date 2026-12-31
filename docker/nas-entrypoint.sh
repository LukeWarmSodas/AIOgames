#!/bin/bash
# Starts the backend and the frontend. If either one dies the container exits,
# so Docker's restart policy recovers both rather than leaving half an app up.
#
# "import-mongo" as the first argument copies an old MongoDB library into SQLite
# instead: docker compose run --rm aiogames import-mongo
set -u

SQLITE_PATH="${SQLITE_PATH:-/data/db/aiogames.db}"
export SQLITE_PATH
db_folder="$(dirname "$SQLITE_PATH")"
mkdir -p "$db_folder"
read -r mount_type mount_target mount_root < <(findmnt -n -o FSTYPE,TARGET,FSROOT -T "$db_folder")

# The library must outlive the container. Without a volume of its own the folder
# is part of the container, or sits in a nameless volume (64 hex digits) that
# Docker drops or replaces along with it.
if [ "$mount_target" = "/" ] || [[ "$mount_root" =~ /volumes/[0-9a-f]{64}/_data ]]; then
  echo "[entrypoint] $db_folder is not on a volume, so your library would be lost with this container."
  echo "[entrypoint] Add one to the compose file, e.g. \"- db:/data/db\" (see docker-compose.nas.yml), then start again."
  exit 1
fi
case "$mount_type" in
  nfs* | cifs | smb*)
    echo "[entrypoint] $db_folder is on a network share ($mount_type), which can corrupt a SQLite database."
    echo "[entrypoint] Put it on a disk of this machine instead."
    exit 1
    ;;
esac

if [ "${1:-}" = "import-mongo" ]; then
  shift
  cd /srv/web && exec node --disable-warning=ExperimentalWarning scripts/import-mongo.mjs "$@"
fi

# An update from the MongoDB version. Starting empty would rescan the library
# and look up every game again, so wait for the import.
if [ -n "${MONGODB_URI:-}" ] && [ ! -f "$SQLITE_PATH" ]; then
  echo "[entrypoint] AIOgames now keeps its library in SQLite, and yours has not been imported from MongoDB yet."
  echo "[entrypoint] Stop this container and run: docker compose run --rm aiogames import-mongo"
  echo "[entrypoint] To start with an empty library instead, remove MONGODB_URI from stack.env."
  exit 1
fi

# Only has to match between the two processes below, so a fresh one per start is fine.
export INTERNAL_API_SECRET="${INTERNAL_API_SECRET:-$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')}"

# Older stacks set this to a path inside a separate JDownloader container. Here
# it would be an unmounted folder, and downloads would vanish with the container.
if [ -n "${JD2_DOWNLOAD_ROOT:-}" ] && [ ! -d "$JD2_DOWNLOAD_ROOT" ]; then
  echo "[entrypoint] JD2_DOWNLOAD_ROOT=$JD2_DOWNLOAD_ROOT does not exist here; using LIBRARY_DOWNLOAD_ROOT=${LIBRARY_DOWNLOAD_ROOT:-unset}"
  unset JD2_DOWNLOAD_ROOT
fi

# The timeout stops a running DataNodes relay download from holding up shutdown.
(cd /srv/backend && exec uvicorn app.main:app --host 127.0.0.1 --port 8000 --timeout-graceful-shutdown 3) &
(cd /srv/web && PORT=3000 HOSTNAME=0.0.0.0 exec node --disable-warning=ExperimentalWarning server.js) &

trap 'kill $(jobs -p) 2>/dev/null; wait; exit 0' TERM INT
wait -n
code=$?
echo "[entrypoint] a service exited with code $code; stopping the container"
kill $(jobs -p) 2>/dev/null
wait
exit 1
