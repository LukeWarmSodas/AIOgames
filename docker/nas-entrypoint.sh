#!/bin/bash
# Starts the backend and the frontend. If either one dies the container exits,
# so Docker's restart policy recovers both rather than leaving half an app up.
set -u

# Only has to match between the two processes below, so a fresh one per start is fine.
export INTERNAL_API_SECRET="${INTERNAL_API_SECRET:-$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')}"

(cd /srv/backend && exec uvicorn app.main:app --host 127.0.0.1 --port 8000) &
(cd /srv/web && PORT=3000 HOSTNAME=0.0.0.0 exec node server.js) &

trap 'kill $(jobs -p) 2>/dev/null; wait; exit 0' TERM INT
wait -n
code=$?
echo "[entrypoint] a service exited with code $code; stopping the container"
kill $(jobs -p) 2>/dev/null
wait
exit 1
