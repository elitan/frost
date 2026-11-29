-- Opt-in public TCP port mappings per service, plus per-replica ephemeral loopback port map.
CREATE TABLE service_public_ports (
    id TEXT PRIMARY KEY,
    service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    host_port INTEGER NOT NULL UNIQUE CHECK (host_port >= 1 AND host_port <= 65535),
    container_port INTEGER NOT NULL CHECK (container_port >= 1 AND container_port <= 65535),
    protocol TEXT NOT NULL DEFAULT 'tcp' CHECK (protocol IN ('tcp')),
    proxy_protocol TEXT NOT NULL DEFAULT 'off' CHECK (proxy_protocol IN ('off', 'v2')),
    created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);

CREATE INDEX idx_service_public_ports_service_id ON service_public_ports(service_id);

ALTER TABLE replicas ADD COLUMN port_mappings TEXT;
