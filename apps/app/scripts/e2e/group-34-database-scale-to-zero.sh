#!/bin/bash
# Scale-to-zero Postgres (main) behind the resident proxy.
# Uses the real scheduler (60s ticks by default; the managed local runner
# uses 5s). Takes 5-8 minutes: idle checks need real minutes.
set -e
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
source "$SCRIPT_DIR/common.sh"

log "=== Database scale to zero (proxy) ==="

require_activator_image

PROJECT=$(api -X POST "$BASE_URL/api/projects" -d '{"name":"e2e-db-scale-to-zero"}')
PROJECT_ID=$(require_field "$PROJECT" '.id' "create project") || fail "Failed to create project"
SESSIONS=""
cleanup() {
  for s in $SESSIONS; do remote "docker rm -f $s > /dev/null 2>&1" || true; done
  api -X DELETE "$BASE_URL/api/projects/$PROJECT_ID" > /dev/null 2>&1 || true
}
trap cleanup EXIT

DB_CREATE=$(api -X POST "$BASE_URL/api/projects/$PROJECT_ID/databases" -d '{"name":"appdb","engine":"postgres"}')
DB_ID=$(require_field "$DB_CREATE" '.database.id' "create database") || fail "Create database failed: $DB_CREATE"
MAIN_ID=$(require_field "$DB_CREATE" '.target.id' "main target") || fail "No main target"
REF=$(json_get "$DB_CREATE" '.target.providerRefJson')
PGUSER=$(echo "$REF" | jq -r 'if type=="string" then fromjson else . end | .username')
PGPASS=$(echo "$REF" | jq -r 'if type=="string" then fromjson else . end | .password')
PGDB=$(echo "$REF" | jq -r 'if type=="string" then fromjson else . end | .database')
HOST="appdb.frost.internal"

status() {
  json_get "$(api "$BASE_URL/api/databases/$DB_ID/branches/$MAIN_ID/runtime")" '.lifecycleStatus'
}

wait_status() {
  local WANT=$1 TRIES=$2
  for _ in $(seq 1 "$TRIES"); do
    [ "$(status)" = "$WANT" ] && return 0
    sleep 1
  done
  return 1
}

SCALE_MINUTE_MS=$(get_server_env_value FROST_SCALE_TO_ZERO_MINUTE_MS)
if ! [[ "$SCALE_MINUTE_MS" =~ ^[0-9]+$ ]] || [ "$SCALE_MINUTE_MS" -lt 1000 ]; then
  SCALE_MINUTE_MS=60000
fi
MINUTE_SEC=$(( (SCALE_MINUTE_MS + 999) / 1000 ))

POLICY_INTERVAL_MS=$(get_server_env_value FROST_DATABASE_POLICY_INTERVAL_MS)
if ! [[ "$POLICY_INTERVAL_MS" =~ ^[0-9]+$ ]] || [ "$POLICY_INTERVAL_MS" -lt 1000 ]; then
  POLICY_INTERVAL_MS=60000
fi
POLICY_INTERVAL_SEC=$(( (POLICY_INTERVAL_MS + 999) / 1000 ))

KEEPALIVE_SLEEP=$(( MINUTE_SEC / 4 ))
[ "$KEEPALIVE_SLEEP" -lt 2 ] && KEEPALIVE_SLEEP=2
[ "$KEEPALIVE_SLEEP" -gt 14 ] && KEEPALIVE_SLEEP=14
if [ "$MINUTE_SEC" -lt 20 ]; then
  KEEPALIVE_STEPS=4
else
  KEEPALIVE_STEPS=6
fi

if [ "$POLICY_INTERVAL_SEC" -lt 20 ]; then
  TXN_SLEEP=$(( MINUTE_SEC + POLICY_INTERVAL_SEC + 3 ))
else
  TXN_SLEEP=$(( MINUTE_SEC + 20 ))
fi
log "Timing config: minute=${MINUTE_SEC}s, policy_tick=${POLICY_INTERVAL_SEC}s, keepalive_sleep=${KEEPALIVE_SLEEP}s, txn_sleep=${TXN_SLEEP}s"

log "Enabling scale to zero on main"
api -X PATCH "$BASE_URL/api/databases/$DB_ID/branches/$MAIN_ID" -d '{"scaleToZeroMinutes":1}' > /dev/null \
  || fail "Enabling scale to zero on main failed"
PROXY="frost-dbproxy-$MAIN_ID"
[ "$(remote "docker inspect -f '{{.State.Running}}' $PROXY 2>/dev/null" || true)" = "true" ] || fail "Proxy not running"
NET=$(remote "docker inspect --format '{{range \$k, \$v := .NetworkSettings.Networks}}{{\$k}} {{end}}' $PROXY" | awk '{print $1}')
[ -n "$NET" ] || fail "Proxy has no network"
log "Proxy $PROXY on $NET"

psql_internal() {
  remote "docker run --rm --network $NET -e PGPASSWORD='$PGPASS' -e PGCONNECT_TIMEOUT=90 postgres:17-alpine psql 'host=$HOST user=$PGUSER dbname=$PGDB sslmode=require' -X -tAc \"$1\""
}

# A long-lived session (like a pooled connection) we can feed statements to.
open_session() {
  local NAME="e2e-dbsession-$(openssl rand -hex 4)"
  SESSIONS="$SESSIONS $NAME"
  remote "docker run -d --name $NAME --network $NET -e PGPASSWORD='$PGPASS' postgres:17-alpine sh -c 'mkfifo /in && (sleep 3600 > /in &) && psql \"host=$HOST user=$PGUSER dbname=$PGDB sslmode=require\" -X -tA < /in > /out 2>&1'" > /dev/null
  echo "$NAME"
}
session_send() { remote "docker exec $1 sh -c 'echo \"$2\" > /in'"; }

log "Test 1: internal TLS connection through the proxy"
[ "$(psql_internal "select ssl from pg_stat_ssl where pid = pg_backend_pid()")" = "t" ] || fail "Internal TLS query failed"
log "Test 1 passed"

log "Test 2: steady short-lived internal connections keep it awake (no idle sessions left)"
for _ in $(seq 1 "$KEEPALIVE_STEPS"); do
  psql_internal "select 1" > /dev/null || fail "Internal query failed"
  sleep "$KEEPALIVE_SLEEP"
done
[ "$(status)" = "active" ] || fail "Slept while used by short-lived internal connections"
log "Test 2 passed"

log "Test 3: an open transaction keeps it awake"
TXN=$(open_session)
session_send "$TXN" "begin; select 'txn-open';"
sleep "$TXN_SLEEP"
[ "$(status)" = "active" ] || fail "Slept with a transaction open"
session_send "$TXN" "commit; select 'txn-done';"
sleep 1
remote "docker exec $TXN cat /out" | grep -q "txn-done" || fail "Transaction session broken: $(remote "docker exec $TXN cat /out")"
remote "docker rm -f $TXN > /dev/null"
log "Test 3 passed"

log "Test 4: sleeps under an idle session"
IDLE=$(open_session)
session_send "$IDLE" "select 'warm';"
wait_status stopped 240 || fail "Did not sleep under an idle session (status $(status))"
[ "$(remote "docker inspect -f '{{.State.Running}}' $PROXY")" = "true" ] || fail "Proxy gone after sleep"
log "Test 4 passed"

log "Test 5: an internal connection wakes it"
START=$(date +%s)
[ "$(psql_internal "select 40 + 2")" = "42" ] || fail "Wake through proxy failed"
log "Test 5 passed (cold query $(( $(date +%s) - START ))s)"
[ "$(status)" = "active" ] || fail "Not active after wake"

log "Test 6: disabling scale to zero hands hostnames back to the database"
api -X PATCH "$BASE_URL/api/databases/$DB_ID/branches/$MAIN_ID" -d '{"scaleToZeroMinutes":null}' > /dev/null \
  || fail "Disabling scale to zero failed"
remote "docker inspect $PROXY > /dev/null 2>&1" && fail "Proxy still present"
[ "$(psql_internal "select 'direct'")" = "direct" ] || fail "Direct connection failed"
log "Test 6 passed"

pass
