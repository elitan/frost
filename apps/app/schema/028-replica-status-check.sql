-- Constrain replicas.status to the replica lifecycle so the generated types
-- are a union instead of a plain string. Unknown legacy values become 'failed'.
CREATE TABLE replicas_new (
    id TEXT PRIMARY KEY,
    deployment_id TEXT NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
    replica_index INTEGER NOT NULL,
    container_id TEXT,
    host_port INTEGER,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'failed', 'stopped')),
    created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
    UNIQUE(deployment_id, replica_index)
);

INSERT INTO replicas_new (
    id,
    deployment_id,
    replica_index,
    container_id,
    host_port,
    status,
    created_at
)
SELECT
    id,
    deployment_id,
    replica_index,
    container_id,
    host_port,
    CASE
        WHEN status IN ('pending', 'running', 'failed', 'stopped') THEN status
        ELSE 'failed'
    END,
    created_at
FROM replicas
WHERE deployment_id IN (SELECT id FROM deployments);

DROP TABLE replicas;

ALTER TABLE replicas_new RENAME TO replicas;
