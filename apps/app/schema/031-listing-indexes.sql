CREATE INDEX IF NOT EXISTS idx_deployments_service_created_at
  ON deployments(service_id, created_at);

CREATE INDEX IF NOT EXISTS idx_deployments_environment_created_at
  ON deployments(environment_id, created_at);

CREATE INDEX IF NOT EXISTS idx_database_target_deployments_target_created_at
  ON database_target_deployments(target_id, created_at);

CREATE INDEX IF NOT EXISTS idx_environments_project_type
  ON environments(project_id, type);

CREATE INDEX IF NOT EXISTS idx_domains_service_created_at
  ON domains(service_id, created_at);

CREATE INDEX IF NOT EXISTS idx_databases_project_created_at
  ON databases(project_id, created_at);

CREATE INDEX IF NOT EXISTS idx_object_storages_project_created_at
  ON object_storages(project_id, created_at);
