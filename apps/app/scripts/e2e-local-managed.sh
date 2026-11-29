#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"

PORT="${FROST_PORT:-3301}"
# Separate from a dev server's default wake port so both can run at once.
WAKE_PORT="${FROST_WAKE_PORT:-3391}"
ACTIVATOR_PORT="${FROST_ACTIVATOR_PORT:-3491}"
# Faster scale-to-zero & reconciler checks so idle-sleep e2e finishes quickly.
SCALE_TO_ZERO_MINUTE_MS="${FROST_SCALE_TO_ZERO_MINUTE_MS:-8000}"
SCALE_TO_ZERO_INTERVAL_MS="${FROST_SCALE_TO_ZERO_INTERVAL_MS:-1500}"
DATABASE_POLICY_INTERVAL_MS="${FROST_DATABASE_POLICY_INTERVAL_MS:-1500}"
RECONCILE_INTERVAL_MS="${FROST_RECONCILE_INTERVAL_MS:-2000}"
# Locally built wake proxy (apps/activator/build.sh); groups needing it skip
# when it's missing.
export FROST_ACTIVATOR_IMAGE="${FROST_ACTIVATOR_IMAGE:-frost-activator:dev}"
BATCH_SIZE="${1:-${E2E_BATCH_SIZE:-2}}"
DEV_LOG="${E2E_DEV_LOG:-/tmp/frost-dev.log}"
JWT_SECRET="${FROST_JWT_SECRET:-frost-e2e-$(openssl rand -hex 24)}"
# Known setup token so the setup e2e groups exercise the token check locally.
SETUP_TOKEN="${FROST_SETUP_TOKEN:-frost-e2e-setup-token}"
KEEP_DATA="${E2E_KEEP_DATA:-0}"
KEEP_REPOS="${E2E_KEEP_REPOS:-0}"
API_KEY_RETRIES="${E2E_API_KEY_RETRIES:-60}"
API_KEY_RETRY_SEC="${E2E_API_KEY_RETRY_SEC:-1}"
API_KEY_VERIFY_RETRIES="${E2E_API_KEY_VERIFY_RETRIES:-30}"
API_KEY_VERIFY_RETRY_SEC="${E2E_API_KEY_VERIFY_RETRY_SEC:-1}"
KILL_STALE_PORT="${E2E_KILL_STALE_PORT:-1}"

TEMP_DATA_DIR=0
if [ -n "${FROST_DATA_DIR:-}" ]; then
  DATA_DIR="$FROST_DATA_DIR"
else
  DATA_DIR="$(mktemp -d /tmp/frost-e2e.XXXXXX)"
  TEMP_DATA_DIR=1
fi

cleanup() {
  local STATUS=$?

  if [ -n "${DEV_PID:-}" ] && kill -0 "$DEV_PID" > /dev/null 2>&1; then
    kill "$DEV_PID" > /dev/null 2>&1 || true
    wait "$DEV_PID" > /dev/null 2>&1 || true
  fi

  if [ "$KILL_STALE_PORT" = "1" ] && command -v lsof > /dev/null 2>&1; then
    PORT_PIDS="$(lsof -ti tcp:"$PORT" -sTCP:LISTEN 2>/dev/null || true)"
    if [ -n "$PORT_PIDS" ]; then
      kill $PORT_PIDS > /dev/null 2>&1 || true
    fi
  fi

  if [ "$TEMP_DATA_DIR" -eq 1 ] && [ "$KEEP_DATA" != "1" ] && [ -d "$DATA_DIR" ]; then
    rm -rf "$DATA_DIR"
  fi

  if [ "$KEEP_REPOS" != "1" ] && [ -d "$APP_DIR/repos" ]; then
    rm -rf "$APP_DIR/repos"
  fi

  exit "$STATUS"
}
trap cleanup EXIT

for cmd in curl docker git jq openssl bun; do
  if ! command -v "$cmd" > /dev/null 2>&1; then
    echo "Error: required command '$cmd' not found"
    exit 1
  fi
done

if [ "$KILL_STALE_PORT" = "1" ] && command -v lsof > /dev/null 2>&1; then
  STALE_PIDS="$(lsof -ti tcp:"$PORT" -sTCP:LISTEN 2>/dev/null || true)"
  if [ -n "$STALE_PIDS" ]; then
    echo "Port $PORT already in use; terminating stale process(es): $STALE_PIDS"
    kill $STALE_PIDS > /dev/null 2>&1 || true
    sleep 1
    STALE_PIDS="$(lsof -ti tcp:"$PORT" -sTCP:LISTEN 2>/dev/null || true)"
    if [ -n "$STALE_PIDS" ]; then
      kill -9 $STALE_PIDS > /dev/null 2>&1 || true
      sleep 1
    fi
  fi
fi

if ! (cd "$APP_DIR" && bun --bun next --version > /dev/null 2>&1); then
  echo "Installing dependencies (bun install)..."
  (cd "$REPO_ROOT" && bun install)
fi

mkdir -p "$DATA_DIR"
rm -f "$DEV_LOG"

echo "Preparing local data dir (migrations)..."
(
  cd "$APP_DIR"
  FROST_DATA_DIR="$DATA_DIR" bun run migrate > /dev/null 2>&1
)

echo "========================================"
echo "Managed Local E2E"
echo "========================================"
echo "Port: $PORT"
echo "Data dir: $DATA_DIR"
echo "Max concurrency: $BATCH_SIZE"
echo "Retry failed groups: ${E2E_RETRY_FAILED:-0}"
if [ -n "${E2E_GROUPS:-}" ]; then
  echo "Groups: $E2E_GROUPS"
else
  echo "Group glob: ${E2E_GROUP_GLOB:-group-*.sh}"
fi
if [ -n "${E2E_REPORT_PATH:-}" ]; then
  echo "Report path: $E2E_REPORT_PATH"
fi
echo ""

echo "Starting local Frost dev server..."
(
  cd "$APP_DIR"
  NEXT_TELEMETRY_DISABLED=1 \
    NODE_ENV=development \
    FROST_DATA_DIR="$DATA_DIR" \
    FROST_JWT_SECRET="$JWT_SECRET" \
    FROST_SETUP_TOKEN="$SETUP_TOKEN" \
    FROST_WAKE_PORT="$WAKE_PORT" \
    FROST_ACTIVATOR_PORT="$ACTIVATOR_PORT" \
    FROST_SCALE_TO_ZERO_MINUTE_MS="$SCALE_TO_ZERO_MINUTE_MS" \
    FROST_SCALE_TO_ZERO_INTERVAL_MS="$SCALE_TO_ZERO_INTERVAL_MS" \
    FROST_DATABASE_POLICY_INTERVAL_MS="$DATABASE_POLICY_INTERVAL_MS" \
    FROST_RECONCILE_INTERVAL_MS="$RECONCILE_INTERVAL_MS" \
    FROST_ACTIVATOR_IMAGE="$FROST_ACTIVATOR_IMAGE" \
    bun --bun next dev -p "$PORT"
) > "$DEV_LOG" 2>&1 &
DEV_PID=$!

READY=0
for i in $(seq 1 90); do
  if ! kill -0 "$DEV_PID" > /dev/null 2>&1; then
    echo "Dev server exited early. Logs:"
    tail -n 80 "$DEV_LOG" || true
    exit 1
  fi

  if curl -sf "http://localhost:$PORT/api/health" > /dev/null 2>&1; then
    READY=1
    break
  fi

  sleep 1
done

if [ "$READY" -ne 1 ]; then
  echo "Frost dev server did not become healthy on port $PORT"
  tail -n 80 "$DEV_LOG" || true
  exit 1
fi
echo "✓ Frost dev server is healthy"

echo "Creating API key for test run..."
API_KEY=""
for i in $(seq 1 "$API_KEY_RETRIES"); do
  API_KEY="$(
    cd "$APP_DIR"
    FROST_JWT_SECRET="$JWT_SECRET" \
      FROST_DATA_DIR="$DATA_DIR" \
      bun scripts/create-api-key.ts "e2e-local-$(date +%s)" 2>/dev/null || true
  )"
  API_KEY="$(echo "$API_KEY" | tr -d '\r\n')"
  if [ -n "$API_KEY" ]; then
    break
  fi
  sleep "$API_KEY_RETRY_SEC"
done

if [ -z "$API_KEY" ]; then
  echo "Failed to create API key after $API_KEY_RETRIES attempts (db may not be ready)"
  exit 1
fi

AUTH_CODE=""
for i in $(seq 1 "$API_KEY_VERIFY_RETRIES"); do
  AUTH_CODE="$(
    curl -s -o /dev/null -w "%{http_code}" \
      -H "X-Frost-Token: $API_KEY" \
      "http://localhost:$PORT/api/projects"
  )"
  if [ "$AUTH_CODE" = "200" ]; then
    break
  fi
  sleep "$API_KEY_VERIFY_RETRY_SEC"
done

if [ "$AUTH_CODE" != "200" ]; then
  echo "Generated API key failed auth check after $API_KEY_VERIFY_RETRIES attempts (last HTTP $AUTH_CODE)"
  exit 1
fi
echo "✓ API key created and verified"

echo ""
echo "Running E2E tests..."
FROST_PORT="$PORT" \
FROST_WAKE_PORT="$WAKE_PORT" \
FROST_DATA_DIR="$DATA_DIR" \
FROST_SCALE_TO_ZERO_MINUTE_MS="$SCALE_TO_ZERO_MINUTE_MS" \
FROST_SCALE_TO_ZERO_INTERVAL_MS="$SCALE_TO_ZERO_INTERVAL_MS" \
FROST_DATABASE_POLICY_INTERVAL_MS="$DATABASE_POLICY_INTERVAL_MS" \
FROST_RECONCILE_INTERVAL_MS="$RECONCILE_INTERVAL_MS" \
ADMIN_PASSWORD="e2eTestPassword123" \
FROST_SETUP_TOKEN="$SETUP_TOKEN" \
  "$SCRIPT_DIR/e2e-local.sh" "$API_KEY" "$BATCH_SIZE"

if [ "$KEEP_DATA" = "1" ] && [ -d "$DATA_DIR" ]; then
  echo "Kept local E2E data at $DATA_DIR"
fi
