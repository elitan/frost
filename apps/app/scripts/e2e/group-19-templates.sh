#!/bin/bash
set -e
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
source "$SCRIPT_DIR/common.sh"

TEST_BRANCH="${E2E_BRANCH:-main}"

log "=== Template APIs ==="

log "Fetching all templates..."
ALL_TEMPLATES=$(api "$BASE_URL/api/templates")
TEMPLATE_COUNT=$(json_get "$ALL_TEMPLATES" 'length')
[ "$TEMPLATE_COUNT" -lt 1 ] && fail "Expected at least 1 template, got: $TEMPLATE_COUNT"
log "Total templates: $TEMPLATE_COUNT"

log "Fetching database templates..."
DB_TEMPLATES=$(api "$BASE_URL/api/templates/databases")
POSTGRES=$(json_get "$DB_TEMPLATES" '.[] | select(.id == "postgres") | .id')
[ "$POSTGRES" != "postgres" ] && fail "postgres template not found in database templates"
log "Database templates working"

log "Fetching service templates..."
SVC_TEMPLATES=$(api "$BASE_URL/api/templates/services")
NGINX=$(json_get "$SVC_TEMPLATES" '.[] | select(.id == "nginx") | .id')
[ "$NGINX" != "nginx" ] && fail "nginx template not found in service templates"
log "Service templates working"

log "Fetching project templates..."
PROJ_TEMPLATES=$(api "$BASE_URL/api/templates/projects")
PLAUSIBLE=$(json_get "$PROJ_TEMPLATES" '.[] | select(.id == "plausible") | .id')
[ "$PLAUSIBLE" != "plausible" ] && fail "plausible template not found in project templates"
log "Project templates working"

log "Verifying template structure..."
POSTGRES_TEMPLATE=$(json_get "$DB_TEMPLATES" '.[] | select(.id == "postgres")')
TEMPLATE_TYPE=$(echo "$POSTGRES_TEMPLATE" | jq -r '.type')
TEMPLATE_NAME=$(echo "$POSTGRES_TEMPLATE" | jq -r '.name')
SERVICES=$(echo "$POSTGRES_TEMPLATE" | jq -r '.services | keys | length')

[ "$TEMPLATE_TYPE" != "database" ] && fail "Expected type 'database', got: $TEMPLATE_TYPE"
[ "$TEMPLATE_NAME" != "PostgreSQL 17" ] && fail "Expected name 'PostgreSQL 17', got: $TEMPLATE_NAME"
[ "$SERVICES" != "1" ] && fail "Expected 1 service definition, got: $SERVICES"
log "Template structure valid"

log "=== Service Template (nginx) ==="

log "Creating nginx from service template..."
PROJECT=$(api -X POST "$BASE_URL/api/projects" -d '{"name":"e2e-svc-template"}')
PROJECT_ID=$(require_field "$PROJECT" '.id' "create project") || fail "Failed: $PROJECT"

ENV_ID=$(get_default_environment "$PROJECT_ID") || fail "Failed to get environment"
log "Using environment: $ENV_ID"

SERVICE=$(api -X POST "$BASE_URL/api/environments/$ENV_ID/services" \
  -d '{"name":"nginx","deployType":"image","imageUrl":"nginx:alpine","containerPort":80}')
SERVICE_ID=$(require_field "$SERVICE" '.id' "create nginx") || fail "Failed: $SERVICE"

log "Waiting for nginx deployment..."
DEPLOY_ID=$(wait_for_service_deployment_id "$SERVICE_ID" 30 1) || fail "No deployment found for nginx service"
wait_for_deployment "$DEPLOY_ID" 60 || fail "nginx deployment failed"

log "Verifying nginx responds..."
DEPLOY_DATA=$(api "$BASE_URL/api/deployments/$DEPLOY_ID")
HOST_PORT=$(require_field "$DEPLOY_DATA" '.hostPort' "get hostPort") || fail "No hostPort"
NGINX_RESP=$(remote "curl -sf http://localhost:$HOST_PORT/" 2>&1 || echo "failed")
echo "$NGINX_RESP" | grep -qi "nginx\|welcome\|DOCTYPE" || fail "nginx not responding: $NGINX_RESP"
log "nginx responding on port $HOST_PORT"

api -X DELETE "$BASE_URL/api/projects/$PROJECT_ID" > /dev/null
log "Cleaned up nginx test"

log "=== Database + App Integration ==="

log "Creating project with postgres + app..."
PROJECT=$(api -X POST "$BASE_URL/api/projects" -d '{"name":"e2e-db-app"}')
PROJECT_ID=$(require_field "$PROJECT" '.id' "create project") || fail "Failed: $PROJECT"

ENV_ID=$(get_default_environment "$PROJECT_ID") || fail "Failed to get environment"
log "Using environment: $ENV_ID"

log "Creating postgres database..."
DB_CREATE=$(api -X POST "$BASE_URL/api/projects/$PROJECT_ID/databases" \
  -d '{"name":"postgres","engine":"postgres"}')
DB_ID=$(require_field "$DB_CREATE" '.database.id' "create postgres database") || fail "Failed: $DB_CREATE"
DB_TARGET_ID=$(require_field "$DB_CREATE" '.target.id' "create postgres target") || fail "Failed: $DB_CREATE"

log "Extracting postgres credentials..."
PROVIDER_REF=$(json_get "$DB_CREATE" '.target.providerRefJson')
PG_USER=$(echo "$PROVIDER_REF" | jq -r 'def decode: if type=="string" then (try (fromjson | decode) catch .) else . end; (decode.username // empty)')
PG_PASS=$(echo "$PROVIDER_REF" | jq -r 'def decode: if type=="string" then (try (fromjson | decode) catch .) else . end; (decode.password // empty)')
PG_DB=$(echo "$PROVIDER_REF" | jq -r 'def decode: if type=="string" then (try (fromjson | decode) catch .) else . end; (decode.database // empty)')
[ -z "$PG_PASS" ] && fail "POSTGRES_PASSWORD not generated"
log "Credentials generated (pw length: ${#PG_PASS})"

log "Waiting for postgres runtime..."
DB_RUNTIME="{}"
DB_HOST_PORT=""
for _ in $(seq 1 60); do
  DB_RUNTIME=$(api "$BASE_URL/api/databases/$DB_ID/targets/$DB_TARGET_ID/runtime")
  DB_HOST_PORT=$(echo "$DB_RUNTIME" | jq -r '.hostPort // empty')
  if [ -n "$DB_HOST_PORT" ] && [ "$DB_HOST_PORT" != "null" ]; then
    break
  fi
  sleep 1
done
[ -z "$DB_HOST_PORT" ] && fail "No postgres runtime host port: $DB_RUNTIME"
DB_CONTAINER_ID=$(require_field "$DB_RUNTIME" '.containerName' "get db container") || fail "No db container"
log "Postgres container: $DB_CONTAINER_ID"
PG_READY=$(remote "if command -v pg_isready >/dev/null 2>&1; then for _ in \$(seq 1 30); do pg_isready -h localhost -p $DB_HOST_PORT -U $PG_USER -d $PG_DB >/dev/null 2>&1 && echo ready && exit 0; sleep 0.5; done; fi; exit 1" 2>&1 || true)
[ "$PG_READY" = "ready" ] || PG_READY=$(wait_for_postgres_tls_value "host.docker.internal" "$DB_HOST_PORT" "$PG_USER" "$PG_PASS" "$PG_DB" "select 1" "1" 30 10 || true)
[ "$PG_READY" = "ready" ] || [ "$PG_READY" = "1" ] || fail "postgres not ready: $PG_READY"
log "postgres ready on port $DB_HOST_PORT"

log "Checking postgres container state..."
PG_STATE=$(remote "docker inspect $DB_CONTAINER_ID --format '{{.State.Status}}'" 2>&1 || echo "unknown")
log "Postgres state: $PG_STATE"
if [ "$PG_STATE" != "running" ]; then
  log "Postgres container is not running! Logs:"
  remote "docker logs $DB_CONTAINER_ID 2>&1 | tail -30" || true
  fail "Postgres container exited unexpectedly"
fi
log "Checking postgres network aliases..."
remote "docker inspect $DB_CONTAINER_ID --format '{{json .NetworkSettings.Networks}}'" || true

log "Adding app service from test fixture..."
APP_SERVICE=$(api -X POST "$BASE_URL/api/environments/$ENV_ID/services" \
  -d "{\"name\":\"app\",\"deployType\":\"repo\",\"repoUrl\":\"https://github.com/elitan/frost.git\",\"branch\":\"$TEST_BRANCH\",\"dockerfilePath\":\"apps/app/test/fixtures/db-health-check/Dockerfile.repo\",\"containerPort\":8080,\"envVars\":[{\"key\":\"DATABASE_URL\",\"value\":\"postgresql://$PG_USER:$PG_PASS@postgres:5432/$PG_DB\"}]}")
APP_SERVICE_ID=$(require_field "$APP_SERVICE" '.id' "create app") || fail "Failed: $APP_SERVICE"

log "Waiting for app deployment..."
APP_DEPLOY_ID=$(wait_for_service_deployment_id "$APP_SERVICE_ID" 45 1) || fail "No deployment found for app service"
wait_for_deployment "$APP_DEPLOY_ID" 120 || fail "app deployment failed"

log "Verifying app can connect to database..."
APP_DEPLOY=$(api "$BASE_URL/api/deployments/$APP_DEPLOY_ID")
APP_HOST_PORT=$(require_field "$APP_DEPLOY" '.hostPort' "get app hostPort") || fail "No hostPort"
APP_CONTAINER_ID=$(json_get "$APP_DEPLOY" '.containerId')
log "App container: $APP_CONTAINER_ID on port $APP_HOST_PORT"

CONTAINER_STATUS=$(remote "docker inspect $APP_CONTAINER_ID --format '{{.State.Status}}'" 2>&1 || echo "unknown")
log "Container status: $CONTAINER_STATUS"

if [ "$CONTAINER_STATUS" != "running" ]; then
  log "Container logs:"
  remote "docker logs $APP_CONTAINER_ID 2>&1 | tail -20" || true
  fail "App container not running: $CONTAINER_STATUS"
fi

log "Checking root endpoint first..."
ROOT_RESP=$(remote "curl -sf --max-time 5 http://localhost:$APP_HOST_PORT/" 2>&1 || echo "curl failed")
log "Root response: $ROOT_RESP"

log "Checking health endpoint..."
HEALTH_RESP="{}"
HEALTH_STATUS="error"
for _ in $(seq 1 12); do
  HEALTH_RESP=$(remote "curl -sf --max-time 5 http://localhost:$APP_HOST_PORT/health" 2>&1 || echo "{}")
  HEALTH_STATUS=$(echo "$HEALTH_RESP" | jq -r '.status' 2>/dev/null || echo "error")
  if [ "$HEALTH_STATUS" = "ok" ]; then
    break
  fi
  sleep 1
done
if [ "$HEALTH_STATUS" != "ok" ]; then
  log "Health check failed, container logs:"
  remote "docker logs $APP_CONTAINER_ID 2>&1 | tail -30" || true
  log "Checking app network..."
  remote "docker inspect $APP_CONTAINER_ID --format '{{json .NetworkSettings.Networks}}'" || true
  log "Checking postgres state..."
  remote "docker inspect $DB_CONTAINER_ID --format '{{.State.Status}} {{.State.Running}}'" || true
  log "Checking postgres network..."
  remote "docker inspect $DB_CONTAINER_ID --format '{{json .NetworkSettings.Networks}}'" || true
  log "Listing all containers on network..."
  SANITIZED_NET=$(echo "frost-net-$PROJECT_ID-$ENV_ID" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9.-]/-/g' | sed 's/-\+/-/g' | sed 's/^-\|-$//g')
  remote "docker network inspect $SANITIZED_NET --format '{{json .Containers}}'" || true
  log "Testing DNS resolution from app to postgres..."
  remote "docker exec $APP_CONTAINER_ID getent hosts postgres" || log "DNS resolution failed"
  log "Testing direct connection from app to postgres..."
  remote "docker exec $APP_CONTAINER_ID nc -zv postgres 5432 2>&1" || log "Direct connection failed"
  fail "App health check failed: $HEALTH_RESP"
fi
log "App connected to database successfully!"

log "Verifying cross-service communication via hostname..."
NETWORK_NAME=$(sanitize_name "frost-net-$PROJECT_ID-$ENV_ID")
log "Looking for network: $NETWORK_NAME"
log "All frost networks:"
remote "docker network ls --filter name=frost-net --format '{{.Name}}'" || true
NETWORK_EXISTS=$(remote "docker network ls --filter name=$NETWORK_NAME --format '{{.Name}}'" 2>&1)
log "Filter result: $NETWORK_EXISTS"
echo "$NETWORK_EXISTS" | grep -q "$NETWORK_NAME" || fail "Project network not found"
log "Services on shared network: $NETWORK_NAME"

log "Cleanup..."
api -X DELETE "$BASE_URL/api/projects/$PROJECT_ID" > /dev/null

log "=== Project Templates ==="

log "Creating hasura project template..."
create_hasura_project() {
  local attempt
  local response

  for attempt in 1 2 3; do
    if response=$(api -X POST "$BASE_URL/api/projects" -d '{"name":"e2e-proj-template","templateId":"hasura"}' 2>&1); then
      echo "$response"
      return 0
    fi

    echo "$response" >&2
    if [ "$attempt" = "3" ]; then
      return 1
    fi

    echo "Hasura template create failed (attempt $attempt/3), retrying..." >&2
    sleep $((attempt * 10))
  done
}

PROJECT=$(create_hasura_project) || fail "Failed to create hasura project template"
PROJECT_ID=$(require_field "$PROJECT" '.id' "create template project") || fail "Failed: $PROJECT"
ENV_ID=$(get_default_environment "$PROJECT_ID") || fail "Failed to get environment"

log "Checking template project services..."
PROJECT_DATA=$(api "$BASE_URL/api/projects/$PROJECT_ID")
HASURA_SERVICE_ID=$(echo "$PROJECT_DATA" | jq -r '.services[] | select(.name == "hasura") | .id')
POSTGRES_SERVICE_ID=$(echo "$PROJECT_DATA" | jq -r '.services[] | select(.name == "postgres") | .id')
[ -n "$HASURA_SERVICE_ID" ] || fail "hasura service missing: $PROJECT_DATA"
[ -z "$POSTGRES_SERVICE_ID" ] || fail "postgres should be a managed database, not a service: $PROJECT_DATA"

log "Checking managed databases..."
DATABASES=$(api "$BASE_URL/api/projects/$PROJECT_ID/databases")
POSTGRES_DB_ID=$(echo "$DATABASES" | jq -r '.[] | select(.name == "postgres") | .id')
[ -n "$POSTGRES_DB_ID" ] || fail "managed postgres database missing: $DATABASES"
DB_COUNT=$(echo "$DATABASES" | jq -r 'length')
[ "$DB_COUNT" = "1" ] || fail "expected 1 managed database, got: $DATABASES"

log "Waiting for hasura deployment..."
HASURA_DEPLOY_ID=$(wait_for_service_deployment_id "$HASURA_SERVICE_ID" 45 1) || fail "No deployment found for hasura service"
wait_for_deployment "$HASURA_DEPLOY_ID" 240 || fail "hasura deployment failed"

HASURA_DEPLOY=$(api "$BASE_URL/api/deployments/$HASURA_DEPLOY_ID")
HASURA_HOST_PORT=$(require_field "$HASURA_DEPLOY" '.hostPort' "get hasura hostPort") || fail "No hostPort"
HASURA_HEALTH=$(remote "curl -sf --max-time 10 http://localhost:$HASURA_HOST_PORT/healthz" 2>&1 || echo "failed")
echo "$HASURA_HEALTH" | grep -qi "ok" || fail "hasura health failed: $HASURA_HEALTH"
log "Project template uses managed postgres and boots"

log "Verifying database template is rejected from service template create..."
api -X DELETE "$BASE_URL/api/projects/$PROJECT_ID" > /dev/null
PROJECT=$(api -X POST "$BASE_URL/api/projects" -d '{"name":"e2e-db-template-reject"}')
PROJECT_ID=$(require_field "$PROJECT" '.id' "create project") || fail "Failed: $PROJECT"
ENV_ID=$(get_default_environment "$PROJECT_ID") || fail "Failed to get environment"
DB_TEMPLATE_RESP=$(api -X POST "$BASE_URL/api/environments/$ENV_ID/services" \
  -d '{"name":"postgres-template","deployType":"image","serviceTemplateId":"postgres"}')
DB_TEMPLATE_ID=$(echo "$DB_TEMPLATE_RESP" | jq -r '.id // empty')
[ -z "$DB_TEMPLATE_ID" ] || fail "Database template should not create a service: $DB_TEMPLATE_RESP"
echo "$DB_TEMPLATE_RESP" | grep -qi "service template" || fail "Expected service template error: $DB_TEMPLATE_RESP"
api -X DELETE "$BASE_URL/api/projects/$PROJECT_ID" > /dev/null
log "Database template correctly rejected from service creation"

log "=== Edge Cases ==="

log "Testing invalid template ID..."
INVALID_RESP=$(curl -sf -X POST "$BASE_URL/api/projects" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $API_KEY" \
  -d '{"name":"e2e-invalid-template","templateId":"nonexistent"}' 2>&1 || echo '{"error":"expected"}')
echo "$INVALID_RESP" | grep -qi "unknown\|error\|not found" || fail "Expected error for invalid template: $INVALID_RESP"
log "Invalid template correctly rejected"

pass
