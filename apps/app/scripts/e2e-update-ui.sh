#!/bin/bash
set -e

SERVER_IP=$1
API_KEY=$2
TARGET_BRANCH=$3
REPO=$4
BASE_URL="http://$SERVER_IP:3000"

if [ -z "$SERVER_IP" ] || [ -z "$API_KEY" ] || [ -z "$TARGET_BRANCH" ] || [ -z "$REPO" ]; then
  echo "Usage: $0 <server-ip> <api-key> <target-branch> <repo>"
  echo "Example: $0 1.2.3.4 abc123 main elitan/frost"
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

echo "Testing UI-triggered update flow on $BASE_URL"
echo "Target branch: $TARGET_BRANCH"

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

echo ""
echo "=== Recording current state ==="
CURRENT_VERSION=$(api "$BASE_URL/api/health" | jq -r '.version')
CURRENT_COMMIT=$(remote "cd /opt/frost && git rev-parse HEAD 2>/dev/null || echo tarball-install")
echo "Current version: $CURRENT_VERSION"
echo "Current commit: $CURRENT_COMMIT"

if [ "$CURRENT_VERSION" = "null" ] || [ -z "$CURRENT_VERSION" ]; then
  echo "Failed to get current version"
  exit 1
fi

echo ""
echo "=== Preparing local release tag v99.99.99 at target branch ==="
remote "cd /opt/frost && \
  git config --global --add safe.directory /opt/frost && \
  if [ ! -d .git ]; then \
    echo 'Initializing git repo (tarball installation detected)'; \
    git init && \
    git remote add origin https://github.com/${REPO}.git; \
  else \
    git remote set-url origin https://github.com/${REPO}.git; \
  fi && \
  git fetch origin ${TARGET_BRANCH}:refs/remotes/origin/main -f && \
  git tag -f v99.99.99 refs/remotes/origin/main"

echo ""
echo "=== Copying current update.sh to server ==="
scp -o StrictHostKeyChecking=no -o LogLevel=ERROR "$(dirname "$0")/../../../update.sh" root@$SERVER_IP:/opt/frost/update.sh
remote "chmod +x /opt/frost/update.sh"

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

echo ""
echo "=== Faking available update in settings ==="
remote "sqlite3 /opt/frost/data/frost.db \"INSERT OR REPLACE INTO settings (key, value) VALUES ('update_available', '99.99.99');\""

echo ""
echo "=== Clearing any previous update result ==="
remote "rm -f /opt/frost/data/.update-result /opt/frost/data/.update-log"

echo ""
echo "=== Triggering update via API ==="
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
    NEW_VERSION=$(echo "$RESULT" | jq -r '.newVersion')

    echo ""
    echo "Update completed!"
    echo "  Success: $RESULT_SUCCESS"
    echo "  New version: $NEW_VERSION"

    if [ "$RESULT_SUCCESS" != "true" ]; then
      echo ""
      echo "FAIL: Update should have succeeded"
      echo "Log:"
      echo "$RESULT" | jq -r '.log // "No log available"'
      exit 1
    fi

    break
  fi

  if [ $i -eq 600 ]; then
    echo ""
    echo "FAIL: Update timed out after 10 minutes"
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
echo "=== Verifying code was updated ==="
AFTER_COMMIT=$(remote "cd /opt/frost && git rev-parse HEAD")
echo "Commit after update: $AFTER_COMMIT"

if [ "$AFTER_COMMIT" = "$CURRENT_COMMIT" ]; then
  echo "FAIL: Git commit should have changed"
  echo "Before: $CURRENT_COMMIT"
  echo "After: $AFTER_COMMIT"
  exit 1
fi
echo "PASS: Code updated from $CURRENT_COMMIT to $AFTER_COMMIT"

echo ""
echo "=== Verifying service is healthy ==="
HEALTH=$(api "$BASE_URL/api/health")
if echo "$HEALTH" | jq -e '.ok == true' > /dev/null; then
  echo "PASS: Service is healthy"
else
  echo "FAIL: Service not healthy"
  echo "$HEALTH"
  exit 1
fi

echo ""
echo "=== UI update flow test PASSED ==="
