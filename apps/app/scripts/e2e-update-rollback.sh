#!/bin/bash
set -e

SERVER_IP=$1
API_KEY=$2
BROKEN_BRANCH=$3
REPO=$4
MODE=${5:-build}
BASE_URL="http://$SERVER_IP:3000"

if [ -z "$SERVER_IP" ] || [ -z "$API_KEY" ] || [ -z "$BROKEN_BRANCH" ] || [ -z "$REPO" ]; then
  echo "Usage: $0 <server-ip> <api-key> <broken-branch> <repo> [build|migration]"
  echo "Example: $0 1.2.3.4 abc123 frost-e2e-broken-123 elitan/frost build"
  exit 1
fi

if [ "$MODE" != "build" ] && [ "$MODE" != "migration" ]; then
  echo "Mode must be build or migration"
  exit 1
fi

error_handler() {
  echo ""
  echo "!!! ERROR at line $1 !!!"
  echo "Last command exited with status $2"
  echo ""
  echo "=== Debug: Frost health ==="
  curl -sS --max-time 5 "$BASE_URL/api/health" 2>&1 || echo "(health check failed)"
  echo ""
  echo "=== Debug: Recent Frost logs ==="
  ssh -o StrictHostKeyChecking=no -o ConnectTimeout=5 root@$SERVER_IP "journalctl -u frost --no-pager -n 50" 2>&1 || echo "(failed to get logs)"
  echo ""
  echo "=== Debug: Update log ==="
  ssh -o StrictHostKeyChecking=no -o ConnectTimeout=5 root@$SERVER_IP "cat /opt/frost/data/.update-log 2>/dev/null" || echo "(no update log)"
}
trap 'error_handler $LINENO $?' ERR

echo "Testing update rollback on $BASE_URL"
echo "Broken branch: $BROKEN_BRANCH"
echo "Mode: $MODE"

api() {
  local RESPONSE
  local HTTP_CODE
  local CURL_EXIT

  RESPONSE=$(curl -sS --max-time 30 -w "\n%{http_code}" -H "X-Frost-Token: $API_KEY" -H "Content-Type: application/json" "$@" 2>&1) || CURL_EXIT=$?

  if [ -n "$CURL_EXIT" ]; then
    echo "CURL FAILED (exit $CURL_EXIT):" >&2
    echo "$RESPONSE" >&2
    return 1
  fi

  HTTP_CODE=$(echo "$RESPONSE" | tail -n1)
  RESPONSE=$(echo "$RESPONSE" | sed '$d')

  if ! [[ "$HTTP_CODE" =~ ^[0-9]+$ ]]; then
    echo "INVALID HTTP CODE: '$HTTP_CODE'" >&2
    echo "Response: $RESPONSE" >&2
    return 1
  fi

  if [ "$HTTP_CODE" -ge 400 ]; then
    echo "API ERROR (HTTP $HTTP_CODE):" >&2
    echo "$RESPONSE" | jq . 2>/dev/null || echo "$RESPONSE" >&2
    return 1
  fi
  echo "$RESPONSE"
}

remote() {
  ssh -o StrictHostKeyChecking=no -o LogLevel=ERROR root@$SERVER_IP "$@"
}

ensure_remote_sqlite() {
  ssh -o StrictHostKeyChecking=no -o LogLevel=ERROR root@$SERVER_IP bash -s <<'REMOTE'
set -e

if command -v sqlite3 >/dev/null 2>&1; then
  exit 0
fi

systemctl stop apt-daily.service apt-daily-upgrade.service unattended-upgrades.service >/dev/null 2>&1 || true

for attempt in 1 2 3 4; do
  if apt-get -o DPkg::Lock::Timeout=300 update && apt-get -o DPkg::Lock::Timeout=300 install -y sqlite3; then
    exit 0
  fi

  if [ "$attempt" -eq 4 ]; then
    echo "sqlite3 install failed after $attempt attempts"
    break
  fi

  sleep_sec=$((attempt * 10))
  echo "sqlite3 install failed (attempt $attempt/4), retrying in ${sleep_sec}s..."
  sleep "$sleep_sec"
done

exit 1
REMOTE
}

create_broken_update_target() {
  ssh -o StrictHostKeyChecking=no -o LogLevel=ERROR root@$SERVER_IP \
    "BROKEN_BRANCH='$BROKEN_BRANCH' MODE='$MODE' bash -s" <<'REMOTE'
set -e

cd /opt/frost
git config user.email "ci@frost.dev"
git config user.name "Frost CI"

BASE_COMMIT=$(git rev-parse HEAD)
git checkout -B "$BROKEN_BRANCH" "$BASE_COMMIT"

if [ "$MODE" = "build" ]; then
  cat > fail-build.js <<'JS'
console.log("Intentional build failure for e2e test");
process.exit(1);
JS

  bun -e '
    const fs = require("node:fs");
    const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
    pkg.scripts.build = "bun fail-build.js";
    fs.writeFileSync("package.json", `${JSON.stringify(pkg, null, 2)}\n`);
  '

  git add fail-build.js package.json
  git commit -m "Intentionally broken build for e2e rollback test"
else
  LAST_MIGRATION_NUMBER=$(find apps/app/schema -name '*.sql' -exec basename {} \; | sed -n 's/^\([0-9][0-9][0-9]\)-.*$/\1/p' | sort -n | tail -n1)
  NEXT_MIGRATION_NUMBER=$(printf "%03d" $((10#$LAST_MIGRATION_NUMBER + 1)))
  MIGRATION_FILE="apps/app/schema/${NEXT_MIGRATION_NUMBER}-migration-restore-fail.sql"

  cat > "$MIGRATION_FILE" <<'SQL'
PRAGMA foreign_keys = OFF;
INSERT OR REPLACE INTO settings (key, value) VALUES ('migration_restore_probe', 'mutated');
THIS IS NOT VALID SQL;
SQL

  git add "$MIGRATION_FILE"
  git commit -m "Intentionally broken migration for e2e rollback test"
fi

# update.sh checks out the tag named by the update marker (v99.99.99)
git tag -f v99.99.99 HEAD
git checkout -f "$BASE_COMMIT"
git reset --hard "$BASE_COMMIT"
REMOTE
}

echo ""
echo "=== Recording current version ==="
CURRENT_VERSION=$(api "$BASE_URL/api/health" | jq -r '.version')
echo "Current version: $CURRENT_VERSION"

if [ "$CURRENT_VERSION" = "null" ] || [ -z "$CURRENT_VERSION" ]; then
  echo "Failed to get current version"
  exit 1
fi

echo ""
echo "=== Preparing local broken update target ==="
create_broken_update_target

echo ""
echo "=== Copying current update.sh to server ==="
scp -o StrictHostKeyChecking=no -o LogLevel=ERROR "$(dirname "$0")/../../../update.sh" root@$SERVER_IP:/opt/frost/update.sh

echo ""
echo "=== Verifying self-update units ==="
# install.sh creates frost-update.service (runs /opt/frost/update.sh --apply)
# and a frost.service ExecStartPre hook that only enqueues it.
remote "test -f /etc/systemd/system/frost-update.service && \
  grep -q 'frost-update.service' /etc/systemd/system/frost.service && \
  ! grep -q 'raw.githubusercontent.com' /etc/systemd/system/frost.service"

echo ""
echo "=== Ensuring sqlite3 is installed ==="
ensure_remote_sqlite

if [ "$MODE" = "migration" ]; then
  echo ""
  echo "=== Writing migration restore sentinel ==="
  remote "sqlite3 /opt/frost/data/frost.db \"INSERT OR REPLACE INTO settings (key, value) VALUES ('migration_restore_probe', 'before'); DELETE FROM _migrations WHERE name LIKE '%migration-restore-fail.sql';\""
fi

echo ""
echo "=== Faking available update in settings ==="
remote "sqlite3 /opt/frost/data/frost.db \"INSERT OR REPLACE INTO settings (key, value) VALUES ('update_available', '99.99.99');\""

echo ""
echo "=== Clearing any previous update result ==="
remote "rm -f /opt/frost/data/.update-result /opt/frost/data/.update-log"

echo ""
echo "=== Triggering update (expecting failure) ==="
APPLY_RESULT=$(api -X POST "$BASE_URL/api/updates/apply")
echo "Apply result: $APPLY_RESULT"

echo ""
echo "=== Waiting for service to restart ==="
sleep 1

echo ""
echo "=== Polling for update result ==="
for i in $(seq 1 600); do
  RESULT=$(curl -sS --max-time 10 "$BASE_URL/api/updates/result" \
    -H "X-Frost-Token: $API_KEY" 2>/dev/null || echo '{"completed":false}')
  COMPLETED=$(echo "$RESULT" | jq -r '.completed')

  if [ "$COMPLETED" = "true" ] || [ $((i % 5)) -eq 1 ]; then
    echo "Attempt $i: completed=$COMPLETED"
  fi

  if [ "$COMPLETED" = "true" ]; then
    RESULT_SUCCESS=$(echo "$RESULT" | jq -r '.success')

    echo ""
    echo "Update completed!"
    echo "  Success: $RESULT_SUCCESS"

    if [ "$RESULT_SUCCESS" != "false" ]; then
      echo ""
      echo "FAIL: Update should have FAILED ($MODE rollback)"
      echo "Expected success=false, got success=$RESULT_SUCCESS"
      exit 1
    fi

    echo "Rollback confirmed - update failed as expected"
    break
  fi

  if [ $i -eq 600 ]; then
    echo ""
    echo "FAIL: Timed out waiting for result"
    remote "journalctl -u frost --no-pager -n 100" || true
    exit 1
  fi

  sleep 1
done

echo ""
echo "=== Waiting for frost-update.service to finish ==="
for _ in $(seq 1 60); do
  UPDATE_STATE=$(remote "systemctl is-active frost-update.service 2>/dev/null || true" | tr -d '[:space:]')
  if [ "$UPDATE_STATE" != "activating" ] && [ "$UPDATE_STATE" != "active" ]; then
    break
  fi
  sleep 0.5
done

echo ""
echo "=== Verifying version unchanged ==="
AFTER_VERSION=$(api "$BASE_URL/api/health" | jq -r '.version')
echo "Version after failed update: $AFTER_VERSION"

if [ "$AFTER_VERSION" != "$CURRENT_VERSION" ]; then
  echo "FAIL: Version should NOT have changed after rollback"
  echo "Expected: $CURRENT_VERSION"
  echo "Got: $AFTER_VERSION"
  exit 1
fi
echo "PASS: Version correctly unchanged ($CURRENT_VERSION)"

echo ""
echo "=== Verifying service is healthy ==="
HEALTH=$(api "$BASE_URL/api/health")
if echo "$HEALTH" | jq -e '.ok == true' > /dev/null; then
  echo "PASS: Service is healthy after rollback"
else
  echo "FAIL: Service not healthy after rollback"
  echo "$HEALTH"
  exit 1
fi

if [ "$MODE" = "migration" ]; then
  echo ""
  echo "=== Verifying database restored after failed migration ==="
  SENTINEL=$(remote "sqlite3 /opt/frost/data/frost.db \"SELECT value FROM settings WHERE key = 'migration_restore_probe';\"")
  if [ "$SENTINEL" != "before" ]; then
    echo "FAIL: DB sentinel should be restored to 'before'"
    echo "Got: $SENTINEL"
    exit 1
  fi

  BAD_MIGRATION_COUNT=$(remote "sqlite3 /opt/frost/data/frost.db \"SELECT COUNT(*) FROM _migrations WHERE name LIKE '%migration-restore-fail.sql';\"")
  if [ "$BAD_MIGRATION_COUNT" != "0" ]; then
    echo "FAIL: Failed migration should not remain recorded"
    echo "Got count: $BAD_MIGRATION_COUNT"
    exit 1
  fi

  echo "PASS: Database restored after failed migration"
fi

echo ""
echo "=== Rollback test PASSED ==="
