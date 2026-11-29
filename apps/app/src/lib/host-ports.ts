import { exec } from "node:child_process";
import { createServer } from "node:net";
import { promisify } from "node:util";

import { db } from "./db";
import { ACTIVE_DEPLOYMENT_STATUSES } from "./deployment-statuses";

const execAsync = promisify(exec);

export const RESERVED_SYSTEM_PORTS: ReadonlyMap<number, string> = new Map([
  [22, "SSH"],
  [80, "Caddy HTTP"],
  [443, "Caddy HTTPS"],
  [2019, "Caddy Admin API"],
  [3000, "Frost Dashboard"],
  [3091, "Frost Activator Control"],
]);

export type HostPortReservationKind =
  | "system"
  | "service-public-port"
  | "database-target"
  | "deployment"
  | "replica"
  | "docker"
  | "os";

export interface HostPortReservation {
  port: number;
  kind: HostPortReservationKind;
  owner: string;
}

export interface HostPortConflict {
  port: number;
  kind: HostPortReservationKind;
  owner: string;
  message: string;
}

function isMissingTableError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("no such table");
}

function getNumericProperty(
  value: unknown,
  property: "hostPort" | "runtimeHostPort",
): number | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const propertyValue = (value as Record<string, unknown>)[property];
  return typeof propertyValue === "number" ? propertyValue : null;
}

export function getDatabaseTargetReservedPorts(input: {
  providerRefJson: string;
  runtimeHostPort?: number | null;
}): number[] {
  let providerRef: unknown;
  try {
    providerRef = JSON.parse(input.providerRefJson);
  } catch {
    providerRef = null;
  }

  const ports = new Set<number>();
  const hostPort = getNumericProperty(providerRef, "hostPort");
  const providerRuntimeHostPort = getNumericProperty(
    providerRef,
    "runtimeHostPort",
  );

  if (hostPort !== null) {
    ports.add(hostPort);
  }
  if (providerRuntimeHostPort !== null) {
    ports.add(providerRuntimeHostPort);
  }
  if (typeof input.runtimeHostPort === "number") {
    ports.add(input.runtimeHostPort);
  }

  return [...ports];
}

/**
 * Extract published host ports from `docker ps --format '{{.Ports}}'` output,
 * e.g. "127.0.0.1:10001->8080/tcp" or "0.0.0.0:10002->80/tcp, [::]:10002->80/tcp".
 * Exposed-but-unpublished ports ("5432/tcp") are ignored.
 */
export function parsePublishedHostPorts(output: string): Set<number> {
  const ports = new Set<number>();
  for (const match of output.matchAll(/:(\d+)(?:-(\d+))?->/g)) {
    const start = Number.parseInt(match[1], 10);
    const end = match[2] ? Number.parseInt(match[2], 10) : start;
    for (let port = start; port <= end; port++) {
      ports.add(port);
    }
  }
  return ports;
}

/**
 * Parse a replica's `portMappings` JSON column (containerPort -> ephemeral hostPort).
 */
export function parseReplicaPortMappings(
  raw: string | null | undefined,
): Record<number, number> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<number, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const containerPort = Number.parseInt(k, 10);
      if (
        Number.isInteger(containerPort) &&
        containerPort >= 1 &&
        containerPort <= 65535 &&
        typeof v === "number" &&
        Number.isInteger(v) &&
        v >= 1 &&
        v <= 65535
      ) {
        result[containerPort] = v;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function serializeReplicaPortMappings(
  map: Record<number, number>,
): string | null {
  const entries = Object.entries(map);
  if (entries.length === 0) return null;
  return JSON.stringify(map);
}

export async function getReservedHostPorts(options?: {
  excludeServicePublicPortId?: string;
  includeDocker?: boolean;
}): Promise<Map<number, HostPortReservation>> {
  const reserved = new Map<number, HostPortReservation>();

  for (const [port, owner] of RESERVED_SYSTEM_PORTS) {
    reserved.set(port, { port, kind: "system", owner });
  }

  try {
    let query = db
      .selectFrom("servicePublicPorts")
      .innerJoin("services", "services.id", "servicePublicPorts.serviceId")
      .select([
        "servicePublicPorts.id",
        "servicePublicPorts.hostPort",
        "services.name as serviceName",
      ]);

    if (options?.excludeServicePublicPortId) {
      query = query.where(
        "servicePublicPorts.id",
        "!=",
        options.excludeServicePublicPortId,
      );
    }

    const publicPorts = await query.execute();
    for (const row of publicPorts) {
      if (!reserved.has(row.hostPort)) {
        reserved.set(row.hostPort, {
          port: row.hostPort,
          kind: "service-public-port",
          owner: `service "${row.serviceName}"`,
        });
      }
    }
  } catch (error) {
    if (!isMissingTableError(error)) {
      throw error;
    }
  }

  try {
    const databaseTargets = await db
      .selectFrom("databaseTargets")
      .select(["name", "providerRefJson", "runtimeHostPort"])
      .where("lifecycleStatus", "in", ["active", "stopped"])
      .execute();
    for (const target of databaseTargets) {
      for (const port of getDatabaseTargetReservedPorts(target)) {
        if (!reserved.has(port)) {
          reserved.set(port, {
            port,
            kind: "database-target",
            owner: `database target "${target.name}"`,
          });
        }
      }
    }
  } catch (error) {
    if (!isMissingTableError(error)) {
      throw error;
    }
  }

  try {
    const deployments = await db
      .selectFrom("deployments")
      .select(["id", "hostPort"])
      .where("hostPort", "is not", null)
      .where("status", "in", [...ACTIVE_DEPLOYMENT_STATUSES])
      .execute();
    for (const d of deployments) {
      if (d.hostPort && !reserved.has(d.hostPort)) {
        reserved.set(d.hostPort, {
          port: d.hostPort,
          kind: "deployment",
          owner: `deployment ${d.id}`,
        });
      }
    }
  } catch (error) {
    if (!isMissingTableError(error)) {
      throw error;
    }
  }

  try {
    const replicas = await db
      .selectFrom("replicas")
      .innerJoin("deployments", "deployments.id", "replicas.deploymentId")
      .select(["replicas.id", "replicas.hostPort", "replicas.portMappings"])
      .where("replicas.status", "in", ["pending", "running"])
      .where("deployments.status", "in", [...ACTIVE_DEPLOYMENT_STATUSES])
      .execute();
    for (const r of replicas) {
      if (r.hostPort && !reserved.has(r.hostPort)) {
        reserved.set(r.hostPort, {
          port: r.hostPort,
          kind: "replica",
          owner: `replica ${r.id}`,
        });
      }
      const extraMap = parseReplicaPortMappings(r.portMappings);
      for (const ephemeralHostPort of Object.values(extraMap)) {
        if (!reserved.has(ephemeralHostPort)) {
          reserved.set(ephemeralHostPort, {
            port: ephemeralHostPort,
            kind: "replica",
            owner: `replica ${r.id}`,
          });
        }
      }
    }
  } catch (error) {
    if (!isMissingTableError(error)) {
      throw error;
    }
  }

  if (options?.includeDocker !== false) {
    try {
      const { stdout } = await execAsync(`docker ps -a --format '{{.Ports}}'`);
      for (const port of parsePublishedHostPorts(stdout)) {
        if (!reserved.has(port)) {
          reserved.set(port, {
            port,
            kind: "docker",
            owner: "a Docker container",
          });
        }
      }
    } catch {
      // Ignore docker inspection errors
    }
  }

  return reserved;
}

export function probeHostPortAvailable(
  port: number,
  host: string = "0.0.0.0",
): Promise<{ available: boolean; code?: string; message?: string }> {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();

    server.once("error", (err: NodeJS.ErrnoException) => {
      server.close();
      resolve({
        available: false,
        code: err.code,
        message: err.message,
      });
    });

    server.listen(port, host, () => {
      server.close(() => {
        resolve({ available: true });
      });
    });
  });
}

export async function checkHostPortConflict(
  port: number,
  options?: {
    excludeServicePublicPortId?: string;
    skipSocketProbe?: boolean;
    listenHost?: string;
  },
): Promise<HostPortConflict | null> {
  const reserved = await getReservedHostPorts({
    excludeServicePublicPortId: options?.excludeServicePublicPortId,
  });

  const existing = reserved.get(port);
  if (existing) {
    if (existing.kind === "system") {
      return {
        port,
        kind: existing.kind,
        owner: existing.owner,
        message: `Host port ${port} is reserved by ${existing.owner}`,
      };
    }
    return {
      port,
      kind: existing.kind,
      owner: existing.owner,
      message: `Host port ${port} is already in use by ${existing.owner}`,
    };
  }

  if (!options?.skipSocketProbe) {
    const probe = await probeHostPortAvailable(
      port,
      options?.listenHost ?? "0.0.0.0",
    );
    if (!probe.available) {
      if (probe.code === "EACCES") {
        return {
          port,
          kind: "os",
          owner: "host OS permissions",
          message: `Host port ${port} cannot be bound (permission denied)`,
        };
      }
      return {
        port,
        kind: "os",
        owner: "another process on the host",
        message: `Host port ${port} is already in use on the host`,
      };
    }
  }

  return null;
}
