#!/usr/bin/env bash
set -euo pipefail

PORT="${PORT:-8080}"
if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
    echo "Invalid PORT: $PORT" >&2
    exit 1
fi

sed "s/__PORT__/${PORT}/g" /etc/nginx/openbeavs.conf.template > /tmp/nginx.conf
nginx -e /dev/stderr -t -c /tmp/nginx.conf

UVICORN_PID=""
NGINX_PID=""

cleanup() {
    if [ -n "$NGINX_PID" ] && kill -0 "$NGINX_PID" 2>/dev/null; then
        kill -TERM "$NGINX_PID" 2>/dev/null || true
    fi
    if [ -n "$UVICORN_PID" ] && kill -0 "$UVICORN_PID" 2>/dev/null; then
        kill -TERM "$UVICORN_PID" 2>/dev/null || true
    fi
}
trap cleanup TERM INT

/app/.venv/bin/uvicorn application_services.main:app \
    --host 127.0.0.1 \
    --port 8010 \
    --no-access-log \
    --proxy-headers \
    --forwarded-allow-ips=127.0.0.1 &
UVICORN_PID=$!

for _ in $(seq 1 150); do
    if ! kill -0 "$UVICORN_PID" 2>/dev/null; then
        wait "$UVICORN_PID"
        exit $?
    fi
    if /app/.venv/bin/python -c "import socket; s=socket.create_connection(('127.0.0.1', 8010), 0.2); s.close()" 2>/dev/null; then
        break
    fi
    sleep 0.2
done

if ! /app/.venv/bin/python -c "import socket; s=socket.create_connection(('127.0.0.1', 8010), 0.5); s.close()" 2>/dev/null; then
    echo "Application Services failed to listen on 127.0.0.1:8010" >&2
    cleanup
    wait "$UVICORN_PID" || true
    exit 1
fi

nginx -e /dev/stderr -c /tmp/nginx.conf -g "daemon off;" &
NGINX_PID=$!

set +e
wait -n "$UVICORN_PID" "$NGINX_PID"
STATUS=$?
set -e
cleanup
wait || true
exit "$STATUS"
