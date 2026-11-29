#!/bin/bash

export SERVER_IP="${SERVER_IP:?SERVER_IP required}"
export API_KEY="${API_KEY:?API_KEY required}"
E2E_PORT="${FROST_PORT:-3000}"
export BASE_URL="http://$SERVER_IP:$E2E_PORT"
export E2E_FAIL_ON_5XX="${E2E_FAIL_ON_5XX:-1}"

if [ -z "${FROST_DATA_DIR:-}" ]; then
  if [ "${E2E_LOCAL:-}" = "1" ]; then
    SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    export FROST_DATA_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)/data"
  else
    export FROST_DATA_DIR="/opt/frost/data"
  fi
fi

api() {
  local FULL_RESPONSE
  local RESPONSE
  local HTTP_CODE
  local REQUEST_ID
  local CURL_EXIT
  local HEADER_FILE=$(mktemp)

  FULL_RESPONSE=$(curl -sS --max-time 30 -D "$HEADER_FILE" -w "\n%{http_code}" -H "X-Frost-Token: $API_KEY" -H "Content-Type: application/json" "$@" 2>&1)
  CURL_EXIT=$?

  REQUEST_ID=$(grep -i "x-request-id:" "$HEADER_FILE" 2>/dev/null | tr -d '\r' | cut -d' ' -f2)
  rm -f "$HEADER_FILE"

  if [ $CURL_EXIT -ne 0 ]; then
    echo "curl failed (exit $CURL_EXIT): $FULL_RESPONSE" >&2
    echo "{}"
    return 1
  fi

  HTTP_CODE=$(echo "$FULL_RESPONSE" | tail -n1)
  RESPONSE=$(echo "$FULL_RESPONSE" | sed '$d')

  if [ "$HTTP_CODE" -ge 400 ] 2>/dev/null; then
    echo "API error (HTTP $HTTP_CODE): $RESPONSE" >&2
    if [ "$HTTP_CODE" = "500" ] && [ -n "$REQUEST_ID" ]; then
      echo "Request ID: $REQUEST_ID" >&2
      echo "--- Server logs for request $REQUEST_ID ---" >&2
      if [ "${E2E_LOCAL:-}" = "1" ]; then
        grep -A 20 "\[$REQUEST_ID\]" /tmp/frost-dev.log 2>/dev/null | head -30 >&2 || echo "(no local log found)" >&2
      elif [ "${E2E_LOCAL_ROOT:-}" = "1" ]; then
        sudo -n journalctl -u frost --no-pager -n 50 2>/dev/null | grep -A 20 "\[$REQUEST_ID\]" | head -30 >&2 || true
      else
        ssh -o StrictHostKeyChecking=no -o LogLevel=ERROR -o ConnectTimeout=5 root@$SERVER_IP \
          "journalctl -u frost --no-pager -n 50 2>/dev/null | grep -A 20 '\[$REQUEST_ID\]'" 2>&1 | head -30 >&2
      fi
      echo "--- End server logs ---" >&2
    fi
  fi
  echo "$RESPONSE"

  if [ "$HTTP_CODE" -ge 500 ] 2>/dev/null && [ "$E2E_FAIL_ON_5XX" = "1" ]; then
    return 1
  fi
}

json_get() {
  local JSON="$1"
  local FIELD="$2"
  local RESULT

  if [ -z "$JSON" ]; then
    echo "json_get: empty input for field '$FIELD'" >&2
    return 1
  fi

  RESULT=$(echo "$JSON" | jq -r "$FIELD" 2>&1)
  if [ $? -ne 0 ]; then
    echo "json_get: jq parse error for '$FIELD'" >&2
    echo "Input was: ${JSON:0:500}" >&2
    return 1
  fi

  echo "$RESULT"
}

require_field() {
  local JSON="$1"
  local FIELD="$2"
  local CONTEXT="${3:-}"
  local VALUE

  VALUE=$(json_get "$JSON" "$FIELD")
  if [ $? -ne 0 ]; then
    [ -n "$CONTEXT" ] && echo "$CONTEXT: " >&2
    return 1
  fi

  if [ "$VALUE" = "null" ] || [ -z "$VALUE" ]; then
    echo "Required field '$FIELD' is null/empty${CONTEXT:+ ($CONTEXT)}" >&2
    echo "Response: ${JSON:0:500}" >&2
    return 1
  fi

  echo "$VALUE"
}

wait_for_deployment() {
  local DEPLOYMENT_ID=$1
  local MAX=${2:-60}
  local MAX_POLLS=$((MAX * 4))
  local RESPONSE
  local STATUS
  for i in $(seq 1 "$MAX_POLLS"); do
    RESPONSE=$(api "$BASE_URL/api/deployments/$DEPLOYMENT_ID")
    STATUS=$(json_get "$RESPONSE" '.status')
    if [ $? -ne 0 ]; then
      echo "  wait_for_deployment: failed to get status for $DEPLOYMENT_ID" >&2
      echo "  Response: $RESPONSE" >&2
      sleep 0.5
      continue
    fi
    if [ "$STATUS" = "running" ]; then
      return 0
    elif [ "$STATUS" = "failed" ]; then
      echo "  Deployment $DEPLOYMENT_ID failed" >&2
      echo "$RESPONSE" | jq >&2 || echo "$RESPONSE" >&2
      return 1
    fi
    sleep 0.5
  done
  echo "  Deployment $DEPLOYMENT_ID timed out (last status: $STATUS)" >&2
  return 1
}

wait_for_service_deployment_id() {
  local SERVICE_ID=$1
  local MAX=${2:-30}
  local INTERVAL=${3:-0.5}
  local DEPLOYS
  local DEPLOY_ID

  for _ in $(seq 1 "$MAX"); do
    DEPLOYS=$(api "$BASE_URL/api/services/$SERVICE_ID/deployments" 2>/dev/null || echo "[]")
    DEPLOY_ID=$(echo "$DEPLOYS" | jq -r '.[0].id // empty' 2>/dev/null || echo "")
    if [ -n "$DEPLOY_ID" ] && [ "$DEPLOY_ID" != "null" ]; then
      echo "$DEPLOY_ID"
      return 0
    fi
    sleep "$INTERVAL"
  done

  return 1
}

remote() {
  if [ "${E2E_LOCAL:-}" = "1" ]; then
    bash -c "$@"
  elif [ "${E2E_LOCAL_ROOT:-}" = "1" ]; then
    sudo -n bash -c "$@"
  else
    ssh -o StrictHostKeyChecking=no -o LogLevel=ERROR -o ConnectTimeout=10 \
      -o ControlMaster=auto -o ControlPersist=120 \
      -o "ControlPath=/tmp/frost-e2e-ssh-%r@%h:%p" \
      root@"$SERVER_IP" "$@"
  fi
}

get_server_env_value() {
  local KEY=$1
  local VAL="${!KEY:-}"
  if [ -n "$VAL" ]; then
    echo "$VAL"
    return 0
  fi
  if [ "${E2E_LOCAL:-}" = "1" ]; then
    return 0
  fi
  remote "grep -s '^${KEY}=' /opt/frost/.env | tail -n 1 | cut -d= -f2-" 2>/dev/null || true
}

# Setup token for POST /api/setup. Uses FROST_SETUP_TOKEN when set (local
# runs), otherwise reads it from the server's .env (written by install.sh).
# Prints nothing when the instance has no token configured.
get_setup_token() {
  if [ -n "${FROST_SETUP_TOKEN:-}" ]; then
    echo "$FROST_SETUP_TOKEN"
    return 0
  fi
  if [ "${E2E_LOCAL:-}" = "1" ]; then
    return 0
  fi
  remote "grep '^FROST_SETUP_TOKEN=' /opt/frost/.env 2>/dev/null | tail -1 | cut -d= -f2-" 2>/dev/null || true
}

# Service host ports are published on 127.0.0.1 only, so curl them from the
# Frost host itself. Usage: service_curl <host-port> [path]
service_curl() {
  local PORT=$1
  local URL_PATH=${2:-/}
  remote "curl -sf --max-time 10 'http://127.0.0.1:$PORT$URL_PATH'"
}

wait_for_network_http_body() {
  local NETWORK_NAME=$1
  local URL=$2
  local EXPECTED=$3
  local MAX=${4:-10}
  local SLEEP_SEC=${5:-1}
  local RESULT=""

  for _ in $(seq 1 "$MAX"); do
    RESULT=$(remote "docker run --rm --network $NETWORK_NAME curlimages/curl -sf $URL" 2>&1 || true)
    if echo "$RESULT" | grep -q "$EXPECTED"; then
      echo "$RESULT"
      return 0
    fi
    sleep "$SLEEP_SEC"
  done

  echo "$RESULT"
  return 1
}

wait_for_postgres_tls_value() {
  local HOST=$1
  local PORT=$2
  local USERNAME=$3
  local PASSWORD=$4
  local DATABASE=$5
  local SQL=$6
  local EXPECTED=$7
  local MAX=${8:-30}
  local CONNECT_TIMEOUT=${9:-10}
  local RESULT=""
  local VALUE=""

  for _ in $(seq 1 "$MAX"); do
    RESULT=$(remote "docker run --rm --add-host=host.docker.internal:host-gateway -e PGPASSWORD='$PASSWORD' postgres:17 psql \"host=$HOST port=$PORT user=$USERNAME dbname=$DATABASE sslmode=require connect_timeout=$CONNECT_TIMEOUT\" -tAc \"$SQL\"" 2>&1 || true)
    VALUE=$(echo "$RESULT" | tr -d '[:space:]')
    if [ "$VALUE" = "$EXPECTED" ]; then
      echo "$VALUE"
      return 0
    fi
    sleep 1
  done

  echo "$RESULT"
  return 1
}

get_default_environment() {
  local PROJECT_ID=$1
  local ENVS=$(api "$BASE_URL/api/projects/$PROJECT_ID/environments")
  json_get "$ENVS" '.[0].id'
}

sanitize_name() {
  echo "$1" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9.-]/-/g' | sed -E 's/-+/-/g' | sed 's/^-//' | sed 's/-$//'
}

get_container_name() {
  local SERVICE_ID=$1
  local DEPLOY_ID=$2
  sanitize_name "frost-${SERVICE_ID}-${DEPLOY_ID}"
}

setup_github_app_settings() {
  local WEBHOOK_SECRET=$1
  api -X PUT "$BASE_URL/api/settings/github/test-credentials" \
    -d "{\"appId\":\"test-app-id\",\"slug\":\"test-app\",\"name\":\"Test App\",\"privateKey\":\"test-private-key\",\"webhookSecret\":\"$WEBHOOK_SECRET\",\"clientId\":\"test-client-id\",\"clientSecret\":\"test-client-secret\"}" > /dev/null \
    || return 1
}

cleanup_github_app_settings() {
  api -X POST "$BASE_URL/api/settings/github/disconnect" > /dev/null || true
}

sign_github_webhook_payload() {
  local PAYLOAD=$1
  local WEBHOOK_SECRET=$2
  local HASH
  local OPENSSL_OUT

  OPENSSL_OUT=$(printf '%s' "$PAYLOAD" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" 2>/dev/null || true)
  HASH=$(echo "$OPENSSL_OUT" | awk '{print $NF}' | tr -d '\r\n')

  if [ -z "$HASH" ] && command -v bun > /dev/null 2>&1; then
    HASH=$(
      PAYLOAD="$PAYLOAD" WEBHOOK_SECRET="$WEBHOOK_SECRET" \
        bun -e "const crypto=require('node:crypto'); const p=process.env.PAYLOAD||''; const s=process.env.WEBHOOK_SECRET||''; process.stdout.write(crypto.createHmac('sha256', s).update(p).digest('hex'));" 2>/dev/null || true
    )
    HASH=$(echo "$HASH" | tr -d '\r\n')
  fi

  if [ "${E2E_DEBUG_WEBHOOK:-0}" = "1" ]; then
    echo "[webhook-debug] openssl_out=$OPENSSL_OUT" >&2
    if [ -z "$HASH" ]; then
      echo "[webhook-debug] WARNING: empty webhook signature hash" >&2
    fi
  fi

  printf 'sha256=%s' "$HASH"
}

send_signed_github_webhook() {
  local EVENT=$1
  local PAYLOAD=$2
  local WEBHOOK_SECRET=$3
  local RETRIES=${4:-3}
  local BACKOFF_SEC=${5:-1}
  local ATTEMPT
  local SIGNATURE
  local RESULT

  for ATTEMPT in $(seq 1 "$RETRIES"); do
    SIGNATURE=$(sign_github_webhook_payload "$PAYLOAD" "$WEBHOOK_SECRET")
    if [ "${E2E_DEBUG_WEBHOOK:-0}" = "1" ]; then
      echo "[webhook-debug] attempt=$ATTEMPT event=$EVENT payload_len=${#PAYLOAD} secret_len=${#WEBHOOK_SECRET} signature=$SIGNATURE" >&2
    fi
    RESULT=$(curl -sS -X POST "$BASE_URL/api/github/webhook" \
      -H "Content-Type: application/json" \
      -H "X-Hub-Signature-256: $SIGNATURE" \
      -H "X-GitHub-Event: $EVENT" \
      --data-raw "$PAYLOAD" 2>&1 || true)
    if [ "${E2E_DEBUG_WEBHOOK:-0}" = "1" ]; then
      echo "[webhook-debug] attempt=$ATTEMPT response=$RESULT" >&2
    fi

    if echo "$RESULT" | grep -q '"error":"Invalid signature"'; then
      if [ "$ATTEMPT" -lt "$RETRIES" ]; then
        setup_github_app_settings "$WEBHOOK_SECRET" > /dev/null || true
        sleep "$BACKOFF_SEC"
        continue
      fi
    fi

    echo "$RESULT"
    return 0
  done

  echo "$RESULT"
  return 0
}

acquire_e2e_lock() {
  local LOCK_NAME=$1
  local MAX_WAIT_SEC=${2:-120}
  local LOCK_DIR="/tmp/frost-e2e-lock-${LOCK_NAME}"
  local ATTEMPT

  for ATTEMPT in $(seq 1 "$MAX_WAIT_SEC"); do
    if mkdir "$LOCK_DIR" 2>/dev/null; then
      echo "$$" > "$LOCK_DIR/pid"
      return 0
    fi
    sleep 1
  done

  echo "Failed to acquire E2E lock '$LOCK_NAME' within ${MAX_WAIT_SEC}s" >&2
  return 1
}

release_e2e_lock() {
  local LOCK_NAME=$1
  local LOCK_DIR="/tmp/frost-e2e-lock-${LOCK_NAME}"
  if [ -d "$LOCK_DIR" ]; then
    rm -rf "$LOCK_DIR"
  fi
}

log() {
  local GROUP=$(basename "$0" .sh | sed 's/group-/G/')
  echo "[$GROUP] $*"
}

fail() {
  log "FAIL: $*"
  echo "--- Recent server logs (last 30 lines) ---" >&2
  if [ "${E2E_LOCAL:-}" = "1" ]; then
    tail -30 /tmp/frost-dev.log 2>/dev/null || echo "(no local log found)" >&2
  elif [ "${E2E_LOCAL_ROOT:-}" = "1" ]; then
    sudo -n journalctl -u frost --no-pager -n 30 2>&1 | tail -30 >&2 || true
  else
    ssh -o StrictHostKeyChecking=no -o LogLevel=ERROR -o ConnectTimeout=5 root@$SERVER_IP \
      "journalctl -u frost --no-pager -n 30" 2>&1 | tail -30 >&2
  fi
  echo "--- End server logs ---" >&2
  exit 1
}

pass() {
  log "PASS"
}

# The wake proxy image Frost uses: FROST_ACTIVATOR_IMAGE, else what a source
# install wrote to /opt/frost/.env. Prints nothing if it isn't available.
find_activator_image() {
  local IMAGE="${FROST_ACTIVATOR_IMAGE:-}"
  if [ -z "$IMAGE" ]; then
    IMAGE=$(remote "grep -s '^FROST_ACTIVATOR_IMAGE=' /opt/frost/.env | tail -n 1 | cut -d= -f2-" || true)
  fi
  if [ -n "$IMAGE" ] && remote "docker image inspect '$IMAGE' > /dev/null 2>&1"; then
    echo "$IMAGE"
  fi
}

# Skips the group when no wake proxy image is available, or fails it when
# E2E_REQUIRE_ACTIVATOR=1 (CI builds the image, so it must run there).
require_activator_image() {
  ACTIVATOR_IMAGE=$(find_activator_image)
  if [ -n "$ACTIVATOR_IMAGE" ]; then
    return 0
  fi
  if [ "${E2E_REQUIRE_ACTIVATOR:-}" = "1" ]; then
    fail "Wake proxy image not available (E2E_REQUIRE_ACTIVATOR=1)"
  fi
  log "Wake proxy image not available; skipping (build apps/activator first)"
  pass
  exit 0
}
