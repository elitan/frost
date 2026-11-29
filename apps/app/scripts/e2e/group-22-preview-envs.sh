#!/bin/bash
set -e
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
source "$SCRIPT_DIR/common.sh"

SETTINGS_LOCK="settings"
acquire_e2e_lock "$SETTINGS_LOCK" || fail "Could not acquire settings lock"
trap 'release_e2e_lock "$SETTINGS_LOCK"' EXIT

log "=== Preview Environments (PR-only) ==="

DEFAULT_BRANCH="main"
PR_BRANCH="main"
TEST_WEBHOOK_SECRET="e2e-preview-secret-$(date +%s)"

setup_github_app_settings "$TEST_WEBHOOK_SECRET" || fail "Failed to set GitHub app settings"

PROJECT=$(api -X POST "$BASE_URL/api/projects" -d '{"name":"e2e-preview-test"}')
PROJECT_ID=$(require_field "$PROJECT" '.id' "create project") || fail "Failed to create project: $PROJECT"
log "Created project: $PROJECT_ID"

ENV_ID=$(get_default_environment "$PROJECT_ID") || fail "Failed to get environment"
log "Using production environment: $ENV_ID"

SERVICE=$(api -X POST "$BASE_URL/api/environments/$ENV_ID/services" \
  -d "{\"name\":\"preview-test\",\"repoUrl\":\"https://github.com/elitan/frost.git\",\"branch\":\"main\",\"dockerfilePath\":\"apps/app/test/fixtures/simple-node/Dockerfile.repo\",\"envVars\":[{\"key\":\"PROD_SECRET\",\"value\":\"do-not-leak\"}]}")
SERVICE_ID=$(require_field "$SERVICE" '.id' "create service") || fail "Failed to create service: $SERVICE"
log "Created service: $SERVICE_ID"

sleep 1
DEPLOYS=$(api "$BASE_URL/api/services/$SERVICE_ID/deployments")
DEPLOY_INITIAL=$(require_field "$DEPLOYS" '.[0].id' "get initial deploy") || fail "No initial deployment"
log "Waiting for initial deployment: $DEPLOY_INITIAL"
wait_for_deployment "$DEPLOY_INITIAL" 90 || fail "Initial deployment failed"

send_webhook() {
  local EVENT="$1"
  local PAYLOAD="$2"
  send_signed_github_webhook "$EVENT" "$PAYLOAD" "$TEST_WEBHOOK_SECRET"
}

log "Testing branch push to non-default branch returns no-op..."
BRANCH_PUSH_PAYLOAD="{\"ref\":\"refs/heads/some-feature-branch\",\"after\":\"abc123\",\"repository\":{\"default_branch\":\"$DEFAULT_BRANCH\",\"clone_url\":\"https://github.com/elitan/frost.git\",\"html_url\":\"https://github.com/elitan/frost\"},\"head_commit\":{\"message\":\"test commit\"},\"sender\":{\"login\":\"e2e-test\",\"avatar_url\":\"https://example.com/avatar.png\"}}"
BRANCH_RESULT=$(send_webhook "push" "$BRANCH_PUSH_PAYLOAD")
echo "$BRANCH_RESULT" | grep -q "do not create previews" || fail "Branch push should return no-op message. Got: $BRANCH_RESULT"
log "Branch push correctly returns no-op"

log "Testing PR opened creates preview environment..."
PR_NUMBER=$((RANDOM + 1000))
PR_TITLE="Add User Authentication"
PR_SHA="def456$(date +%s)"
PR_OPENED_PAYLOAD="{\"action\":\"opened\",\"number\":$PR_NUMBER,\"pull_request\":{\"title\":\"$PR_TITLE\",\"head\":{\"ref\":\"$PR_BRANCH\",\"sha\":\"$PR_SHA\",\"repo\":{\"full_name\":\"elitan/frost\"}}},\"repository\":{\"full_name\":\"elitan/frost\",\"clone_url\":\"https://github.com/elitan/frost.git\"},\"sender\":{\"login\":\"e2e-test\",\"avatar_url\":\"https://example.com/avatar.png\"}}"
PR_OPENED_RESULT=$(send_webhook "pull_request" "$PR_OPENED_PAYLOAD")
echo "$PR_OPENED_RESULT" | grep -q "Created preview environment" || fail "PR opened should create preview. Got: $PR_OPENED_RESULT"
# Other groups run concurrently against the same repo, so the webhook can
# create previews for several projects; pick the one for this project.
PREVIEW_ENV_ID=""
for CANDIDATE_ENV_ID in $(echo "$PR_OPENED_RESULT" | jq -r '(.environmentIds // [.environmentId])[]'); do
  CANDIDATE_PROJECT_ID=$(api "$BASE_URL/api/environments/$CANDIDATE_ENV_ID" | jq -r '.projectId')
  if [ "$CANDIDATE_PROJECT_ID" = "$PROJECT_ID" ]; then
    PREVIEW_ENV_ID="$CANDIDATE_ENV_ID"
    break
  fi
done
[ -z "$PREVIEW_ENV_ID" ] || [ "$PREVIEW_ENV_ID" = "null" ] && fail "No preview environment for project $PROJECT_ID in: $PR_OPENED_RESULT"
log "Created preview environment: $PREVIEW_ENV_ID"

log "Verifying environment name is slugified PR title..."
ENV_DATA=$(api "$BASE_URL/api/environments/$PREVIEW_ENV_ID")
ENV_NAME=$(json_get "$ENV_DATA" '.name')
[ "$ENV_NAME" = "pr-$PR_NUMBER-add-user-authentication" ] || fail "Expected env name 'pr-$PR_NUMBER-add-user-authentication', got: $ENV_NAME"
log "Environment name correct: $ENV_NAME"

log "Verifying preview service does not inherit production variables by default..."
PREVIEW_SERVICES=$(api "$BASE_URL/api/environments/$PREVIEW_ENV_ID/services")
PREVIEW_SERVICE_ID=$(echo "$PREVIEW_SERVICES" | jq -r '.[] | select(.name == "preview-test") | .id')
PREVIEW_SERVICE_ENV=$(echo "$PREVIEW_SERVICES" | jq -r '.[] | select(.name == "preview-test") | .envVars')
[ -z "$PREVIEW_SERVICE_ID" ] && fail "Preview service not found: $PREVIEW_SERVICES"
echo "$PREVIEW_SERVICE_ENV" | grep -q "PROD_SECRET" && fail "Preview service should not inherit production env vars. Got: $PREVIEW_SERVICE_ENV"
log "Preview service has no production variables"

log "Waiting for preview deployment..."
PREVIEW_DEPLOY_ID=$(wait_for_service_deployment_id "$PREVIEW_SERVICE_ID" 30 0.5 || true)
[ -z "$PREVIEW_DEPLOY_ID" ] || [ "$PREVIEW_DEPLOY_ID" = "null" ] && fail "No deployment triggered for preview service $PREVIEW_SERVICE_ID"
wait_for_deployment "$PREVIEW_DEPLOY_ID" 90 || fail "Preview deployment failed"
log "Preview deployment running"

log "Testing PR synchronize updates environment name..."
NEW_PR_TITLE="Add OAuth Authentication"
NEW_PR_SHA="ghi789$(date +%s)"
PR_SYNC_PAYLOAD="{\"action\":\"synchronize\",\"number\":$PR_NUMBER,\"pull_request\":{\"title\":\"$NEW_PR_TITLE\",\"head\":{\"ref\":\"$PR_BRANCH\",\"sha\":\"$NEW_PR_SHA\",\"repo\":{\"full_name\":\"elitan/frost\"}}},\"repository\":{\"full_name\":\"elitan/frost\",\"clone_url\":\"https://github.com/elitan/frost.git\"},\"sender\":{\"login\":\"e2e-test\",\"avatar_url\":\"https://example.com/avatar.png\"}}"
PR_SYNC_RESULT=$(send_webhook "pull_request" "$PR_SYNC_PAYLOAD")
echo "$PR_SYNC_RESULT" | grep -q "Updated preview environment" || fail "PR sync should update preview. Got: $PR_SYNC_RESULT"

ENV_DATA_UPDATED=$(api "$BASE_URL/api/environments/$PREVIEW_ENV_ID")
ENV_NAME_UPDATED=$(json_get "$ENV_DATA_UPDATED" '.name')
[ "$ENV_NAME_UPDATED" = "pr-$PR_NUMBER-add-oauth-authentication" ] || fail "Expected updated env name 'pr-$PR_NUMBER-add-oauth-authentication', got: $ENV_NAME_UPDATED"
log "Environment name updated: $ENV_NAME_UPDATED"

log "Testing PR closed deletes environment..."
PR_CLOSED_PAYLOAD="{\"action\":\"closed\",\"number\":$PR_NUMBER,\"pull_request\":{\"title\":\"$NEW_PR_TITLE\",\"head\":{\"ref\":\"$PR_BRANCH\",\"sha\":\"$NEW_PR_SHA\",\"repo\":{\"full_name\":\"elitan/frost\"}}},\"repository\":{\"full_name\":\"elitan/frost\",\"clone_url\":\"https://github.com/elitan/frost.git\"},\"sender\":{\"login\":\"e2e-test\",\"avatar_url\":\"https://example.com/avatar.png\"}}"
PR_CLOSED_RESULT=$(send_webhook "pull_request" "$PR_CLOSED_PAYLOAD")
echo "$PR_CLOSED_RESULT" | grep -q "Deleted preview environment" || fail "PR closed should delete preview. Got: $PR_CLOSED_RESULT"
log "Preview environment deleted"

log "Verifying environment no longer exists..."
ENV_CHECK=$(api "$BASE_URL/api/environments/$PREVIEW_ENV_ID" 2>&1 || true)
echo "$ENV_CHECK" | grep -qE "(not found|NOT_FOUND|404)" || [ "$(echo "$ENV_CHECK" | jq -r '.id // empty')" = "" ] || fail "Environment should be deleted"
log "Environment correctly removed"

log "Testing previews can be disabled per project..."
UPDATED_PROJECT=$(api -X PATCH "$BASE_URL/api/projects/$PROJECT_ID" -d '{"previewsEnabled":false}')
[ "$(echo "$UPDATED_PROJECT" | jq -r '.previewsEnabled')" = "false" ] || fail "previewsEnabled should be false. Got: $UPDATED_PROJECT"

DISABLED_PR_NUMBER=$((PR_NUMBER + 1))
DISABLED_PR_PAYLOAD="{\"action\":\"opened\",\"number\":$DISABLED_PR_NUMBER,\"pull_request\":{\"title\":\"Previews Off\",\"head\":{\"ref\":\"$PR_BRANCH\",\"sha\":\"jkl012$(date +%s)\",\"repo\":{\"full_name\":\"elitan/frost\"}}},\"repository\":{\"full_name\":\"elitan/frost\",\"clone_url\":\"https://github.com/elitan/frost.git\"},\"sender\":{\"login\":\"e2e-test\",\"avatar_url\":\"https://example.com/avatar.png\"}}"
DISABLED_PR_RESULT=$(send_webhook "pull_request" "$DISABLED_PR_PAYLOAD")
for CANDIDATE_ENV_ID in $(echo "$DISABLED_PR_RESULT" | jq -r '(.environmentIds // [])[]'); do
  CANDIDATE_PROJECT_ID=$(api "$BASE_URL/api/environments/$CANDIDATE_ENV_ID" | jq -r '.projectId')
  [ "$CANDIDATE_PROJECT_ID" = "$PROJECT_ID" ] && fail "Preview created for project with previews disabled: $DISABLED_PR_RESULT"
done
PROJECT_ENVS=$(api "$BASE_URL/api/projects/$PROJECT_ID/environments")
echo "$PROJECT_ENVS" | jq -e '.[] | select(.type == "preview")' > /dev/null && fail "Project should have no preview environments. Got: $PROJECT_ENVS"
log "No preview created while previews are disabled"

# Close the PR so previews for other concurrently-running projects get removed.
DISABLED_PR_CLOSED_PAYLOAD=$(echo "$DISABLED_PR_PAYLOAD" | jq -c '.action = "closed"')
send_webhook "pull_request" "$DISABLED_PR_CLOSED_PAYLOAD" > /dev/null

log "Cleanup..."
api -X DELETE "$BASE_URL/api/projects/$PROJECT_ID" > /dev/null
cleanup_github_app_settings

pass
