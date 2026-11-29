import { db } from "./db";
import { getNetworkGatewayIp, inspectContainerNetworkEndpoint } from "./docker";
import { checkHostPortConflict, parseReplicaPortMappings } from "./host-ports";
import { newServicePublicPortId } from "./id";
import {
  type PublicPortDiagnosticResult,
  type PublicPortProbeModeInput,
  type RunPublicPortDiagnosticDeps,
  runPublicPortDiagnostic,
} from "./service-public-port-diagnostics";
import {
  isTcpGatewayRunning,
  listTcpGatewayKeys,
  startTcpGateway,
  stopTcpGateway,
  stopTcpGatewaysByPrefix,
  type TcpProxyProtocol,
} from "./tcp-gateway";

const SERVICE_GATEWAY_PREFIX = "svc:";

export class ServicePublicPortConflictError extends Error {
  readonly port: number;
  constructor(port: number, message: string) {
    super(message);
    this.name = "ServicePublicPortConflictError";
    this.port = port;
  }
}

export class ServicePublicPortValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ServicePublicPortValidationError";
  }
}

export interface ServicePublicPortRecord {
  id: string;
  serviceId: string;
  hostPort: number;
  containerPort: number;
  protocol: "tcp";
  proxyProtocol: TcpProxyProtocol;
  createdAt: number;
}

export interface ServicePublicPortWithStatus extends ServicePublicPortRecord {
  active: boolean;
  redeployRequired: boolean;
  gatewayIp?: string | null;
}

export interface PublicPortInput {
  hostPort: number;
  containerPort: number;
  proxyProtocol?: TcpProxyProtocol;
}

function serviceGatewayPrefix(serviceId: string): string {
  return `${SERVICE_GATEWAY_PREFIX}${serviceId}:`;
}

export function serviceGatewayKey(serviceId: string, hostPort: number): string {
  return `${SERVICE_GATEWAY_PREFIX}${serviceId}:${hostPort}`;
}

function assertValidPort(port: number, label: string): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ServicePublicPortValidationError(
      `${label} must be an integer between 1 and 65535`,
    );
  }
}

function sanitizeDockerNetworkName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9.-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

interface RunningServiceUpstreamState {
  isPreview: boolean;
  hasRunningDeployment: boolean;
  primaryContainerPort: number;
  networkName: string;
  containerId: string | null;
  replicas: Array<{
    containerId: string | null;
    hostPort: number | null;
    portMappings: Record<number, number>;
  }>;
}

async function getRunningServiceUpstreamState(
  serviceId: string,
): Promise<RunningServiceUpstreamState | null> {
  const service = await db
    .selectFrom("services")
    .innerJoin("environments", "environments.id", "services.environmentId")
    .select([
      "services.id",
      "services.containerPort",
      "services.currentDeploymentId",
      "services.environmentId",
      "environments.projectId",
      "environments.type as environmentType",
    ])
    .where("services.id", "=", serviceId)
    .executeTakeFirst();

  if (!service) {
    return null;
  }

  const networkName = sanitizeDockerNetworkName(
    `frost-net-${service.projectId}-${service.environmentId}`,
  );
  const isPreview = service.environmentType === "preview";
  if (!service.currentDeploymentId) {
    return {
      isPreview,
      hasRunningDeployment: false,
      primaryContainerPort: service.containerPort ?? 8080,
      networkName,
      containerId: null,
      replicas: [],
    };
  }

  const deployment = await db
    .selectFrom("deployments")
    .select(["id", "status", "containerId", "containerPort", "hostPort"])
    .where("id", "=", service.currentDeploymentId)
    .executeTakeFirst();

  if (!deployment || deployment.status !== "running") {
    return {
      isPreview,
      hasRunningDeployment: false,
      primaryContainerPort: service.containerPort ?? 8080,
      networkName,
      containerId: null,
      replicas: [],
    };
  }

  const replicaRows = await db
    .selectFrom("replicas")
    .select(["containerId", "hostPort", "portMappings"])
    .where("deploymentId", "=", deployment.id)
    .where("status", "=", "running")
    .orderBy("replicaIndex", "asc")
    .execute();

  const replicas =
    replicaRows.length > 0
      ? replicaRows.map((r) => ({
          containerId: r.containerId,
          hostPort: r.hostPort,
          portMappings: parseReplicaPortMappings(r.portMappings),
        }))
      : deployment.hostPort
        ? [
            {
              containerId: deployment.containerId,
              hostPort: deployment.hostPort,
              portMappings: {},
            },
          ]
        : [];

  const primaryContainerId =
    replicas.find((r) => r.containerId)?.containerId ??
    deployment.containerId ??
    null;

  return {
    isPreview,
    hasRunningDeployment: replicas.length > 0,
    primaryContainerPort:
      deployment.containerPort ?? service.containerPort ?? 8080,
    networkName,
    containerId: primaryContainerId,
    replicas,
  };
}

function getUpstreamPortsForContainerPort(
  state: RunningServiceUpstreamState,
  containerPort: number,
): number[] {
  if (state.isPreview || !state.hasRunningDeployment) {
    return [];
  }

  const upstreamPorts: number[] = [];
  for (const replica of state.replicas) {
    const mapped = replica.portMappings[containerPort];
    if (mapped) {
      upstreamPorts.push(mapped);
    } else if (
      containerPort === state.primaryContainerPort &&
      replica.hostPort
    ) {
      upstreamPorts.push(replica.hostPort);
    }
  }
  return upstreamPorts;
}

function makeRoundRobinResolver(ports: number[]): () => Promise<number> {
  let index = 0;
  return async () => {
    const port = ports[index % ports.length];
    index = (index + 1) % ports.length;
    return port;
  };
}

export async function listServicePublicPorts(
  serviceId: string,
): Promise<ServicePublicPortRecord[]> {
  return db
    .selectFrom("servicePublicPorts")
    .selectAll()
    .where("serviceId", "=", serviceId)
    .orderBy("hostPort", "asc")
    .execute();
}

export async function listServicePublicPortsWithStatus(
  serviceId: string,
): Promise<ServicePublicPortWithStatus[]> {
  const rows = await listServicePublicPorts(serviceId);
  if (rows.length === 0) {
    return [];
  }
  const state = await getRunningServiceUpstreamState(serviceId);
  const gatewayIp = state ? await resolveGatewayIp(state) : null;

  return rows.map((row) => {
    const active = isTcpGatewayRunning(
      serviceGatewayKey(serviceId, row.hostPort),
    );
    const upstreamPorts = state
      ? getUpstreamPortsForContainerPort(state, row.containerPort)
      : [];
    const redeployRequired = Boolean(
      state &&
        !state.isPreview &&
        state.hasRunningDeployment &&
        upstreamPorts.length === 0,
    );
    return {
      ...row,
      active,
      redeployRequired,
      gatewayIp,
    };
  });
}

export async function hasServicePublicPorts(
  serviceId: string,
): Promise<boolean> {
  const row = await db
    .selectFrom("servicePublicPorts")
    .select("id")
    .where("serviceId", "=", serviceId)
    .limit(1)
    .executeTakeFirst();
  return Boolean(row);
}

/**
 * Distinct container ports configured in `service_public_ports` that differ
 * from the service's primary `containerPort`.
 */
export async function getServiceExtraContainerPorts(
  serviceId: string,
  primaryContainerPort: number,
): Promise<number[]> {
  const rows = await listServicePublicPorts(serviceId);
  const extra = new Set<number>();
  for (const row of rows) {
    if (row.containerPort !== primaryContainerPort) {
      extra.add(row.containerPort);
    }
  }
  return [...extra].sort((a, b) => a - b);
}

async function disableScaleToZeroForPublicPorts(
  serviceId: string,
): Promise<void> {
  await db
    .updateTable("services")
    .set({ scaleToZeroMinutes: null })
    .where("id", "=", serviceId)
    .where("scaleToZeroMinutes", "is not", null)
    .execute();

  await db
    .updateTable("deployments")
    .set({ scaleToZeroMinutes: null })
    .where("serviceId", "=", serviceId)
    .where("status", "=", "running")
    .where("scaleToZeroMinutes", "is not", null)
    .execute();
}

export async function addServicePublicPort(
  serviceId: string,
  input: PublicPortInput,
  options?: { listenHost?: string },
): Promise<ServicePublicPortWithStatus> {
  assertValidPort(input.hostPort, "Host port");
  assertValidPort(input.containerPort, "Container port");
  const proxyProtocol: TcpProxyProtocol = input.proxyProtocol ?? "off";

  const service = await db
    .selectFrom("services")
    .select(["id", "scaleToZeroMinutes"])
    .where("id", "=", serviceId)
    .executeTakeFirst();

  if (!service) {
    throw new ServicePublicPortValidationError("Service not found");
  }

  const conflict = await checkHostPortConflict(input.hostPort, {
    listenHost: options?.listenHost,
  });
  if (conflict) {
    throw new ServicePublicPortConflictError(conflict.port, conflict.message);
  }

  await disableScaleToZeroForPublicPorts(serviceId);

  const id = newServicePublicPortId();
  const createdAt = Date.now();

  try {
    await db
      .insertInto("servicePublicPorts")
      .values({
        id,
        serviceId,
        hostPort: input.hostPort,
        containerPort: input.containerPort,
        protocol: "tcp",
        proxyProtocol,
        createdAt,
      })
      .execute();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("UNIQUE constraint failed")) {
      throw new ServicePublicPortConflictError(
        input.hostPort,
        `Host port ${input.hostPort} is already configured on another service`,
      );
    }
    throw err;
  }

  const state = await getRunningServiceUpstreamState(serviceId);
  const upstreamPorts = state
    ? getUpstreamPortsForContainerPort(state, input.containerPort)
    : [];

  let active = false;
  if (upstreamPorts.length > 0) {
    try {
      await startTcpGateway({
        key: serviceGatewayKey(serviceId, input.hostPort),
        listenPort: input.hostPort,
        listenHost: options?.listenHost,
        proxyProtocol,
        listenRetries: 1,
        connectTimeoutMs: 10_000,
        resolveUpstream: makeRoundRobinResolver(upstreamPorts),
      });
      active = true;
    } catch (err) {
      await db.deleteFrom("servicePublicPorts").where("id", "=", id).execute();
      const message = err instanceof Error ? err.message : String(err);
      throw new ServicePublicPortConflictError(
        input.hostPort,
        `Failed to bind host port ${input.hostPort}: ${message}`,
      );
    }
  }

  const redeployRequired = Boolean(
    state &&
      !state.isPreview &&
      state.hasRunningDeployment &&
      upstreamPorts.length === 0,
  );

  return {
    id,
    serviceId,
    hostPort: input.hostPort,
    containerPort: input.containerPort,
    protocol: "tcp",
    proxyProtocol,
    createdAt,
    active,
    redeployRequired,
  };
}

export async function removeServicePublicPort(
  serviceId: string,
  portId: string,
): Promise<boolean> {
  const existing = await db
    .selectFrom("servicePublicPorts")
    .selectAll()
    .where("id", "=", portId)
    .where("serviceId", "=", serviceId)
    .executeTakeFirst();

  if (!existing) {
    return false;
  }

  await stopTcpGateway(serviceGatewayKey(serviceId, existing.hostPort));

  await db
    .deleteFrom("servicePublicPorts")
    .where("id", "=", portId)
    .where("serviceId", "=", serviceId)
    .execute();

  return true;
}

async function resolveGatewayIp(
  state: RunningServiceUpstreamState,
): Promise<string | null> {
  if (state.containerId) {
    const endpoint = await inspectContainerNetworkEndpoint(
      state.containerId,
      state.networkName,
    );
    if (endpoint?.gatewayIp) return endpoint.gatewayIp;
  }
  return getNetworkGatewayIp(state.networkName);
}

export async function diagnoseServicePublicPort(
  serviceId: string,
  portId: string,
  options?: {
    mode?: PublicPortProbeModeInput;
    servername?: string;
    listenHost?: string;
    deps?: RunPublicPortDiagnosticDeps;
  },
): Promise<PublicPortDiagnosticResult | null> {
  const row = await db
    .selectFrom("servicePublicPorts")
    .selectAll()
    .where("id", "=", portId)
    .where("serviceId", "=", serviceId)
    .executeTakeFirst();

  if (!row) {
    return null;
  }

  const state = await getRunningServiceUpstreamState(serviceId);
  const gatewayListening = isTcpGatewayRunning(
    serviceGatewayKey(serviceId, row.hostPort),
  );
  const upstreamPorts = state
    ? getUpstreamPortsForContainerPort(state, row.containerPort)
    : [];
  const redeployRequired = Boolean(
    state &&
      !state.isPreview &&
      state.hasRunningDeployment &&
      upstreamPorts.length === 0,
  );
  const hasRunningDeployment = Boolean(state?.hasRunningDeployment);

  const containerEndpoint =
    state?.containerId && hasRunningDeployment
      ? await inspectContainerNetworkEndpoint(
          state.containerId,
          state.networkName,
        )
      : null;

  const gatewayIp =
    containerEndpoint?.gatewayIp ??
    (state ? await getNetworkGatewayIp(state.networkName) : null);

  return runPublicPortDiagnostic(
    {
      portId: row.id,
      hostPort: row.hostPort,
      containerPort: row.containerPort,
      proxyProtocol: row.proxyProtocol,
      mode: options?.mode,
      servername: options?.servername,
      listenHost: options?.listenHost,
      gatewayListening,
      redeployRequired,
      hasRunningDeployment,
      gatewayIp,
      containerId: state?.containerId ?? null,
      containerEndpoint,
    },
    options?.deps,
  );
}

/**
 * Reconciles all live TCP gateways for a service against DB state.
 * - Starts/updates listeners for configured public ports that have running upstream ports.
 * - Closes listeners for ports that were removed or have no running upstream.
 * - On bind conflict for a new port, throws ServicePublicPortConflictError while
 *   keeping existing listeners untouched.
 */
export async function reconcileServicePublicPorts(
  serviceId: string,
  options?: { listenRetries?: number; listenHost?: string },
): Promise<number> {
  const prefix = serviceGatewayPrefix(serviceId);
  const state = await getRunningServiceUpstreamState(serviceId);

  if (!state || state.isPreview || !state.hasRunningDeployment) {
    await stopTcpGatewaysByPrefix(prefix);
    return 0;
  }

  const rows = await listServicePublicPorts(serviceId);
  const desiredKeys = new Set<string>();
  let activeCount = 0;

  for (const row of rows) {
    const upstreamPorts = getUpstreamPortsForContainerPort(
      state,
      row.containerPort,
    );
    if (upstreamPorts.length === 0) {
      continue;
    }

    const key = serviceGatewayKey(serviceId, row.hostPort);
    desiredKeys.add(key);

    try {
      await startTcpGateway({
        key,
        listenPort: row.hostPort,
        listenHost: options?.listenHost,
        proxyProtocol: row.proxyProtocol,
        listenRetries: options?.listenRetries ?? 1,
        connectTimeoutMs: 10_000,
        resolveUpstream: makeRoundRobinResolver(upstreamPorts),
      });
      activeCount += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new ServicePublicPortConflictError(
        row.hostPort,
        `Failed to bind public host port ${row.hostPort}: ${message}`,
      );
    }
  }

  // Stop any listeners for this service that are no longer desired
  const runningKeys = listTcpGatewayKeys(prefix);
  for (const key of runningKeys) {
    if (!desiredKeys.has(key)) {
      await stopTcpGateway(key);
    }
  }

  return activeCount;
}

export async function stopServicePublicPortGateways(
  serviceId: string,
): Promise<void> {
  await stopTcpGatewaysByPrefix(serviceGatewayPrefix(serviceId));
}

export async function restoreAllServicePublicPortGateways(): Promise<number> {
  let serviceIds: string[];
  try {
    const rows = await db
      .selectFrom("servicePublicPorts")
      .select("serviceId")
      .distinct()
      .execute();
    serviceIds = rows.map((r) => r.serviceId);
  } catch {
    return 0;
  }

  let total = 0;
  for (const serviceId of serviceIds) {
    try {
      total += await reconcileServicePublicPorts(serviceId, {
        listenRetries: 20,
      });
    } catch (err) {
      console.error(
        `[startup] service public ports: failed to restore for ${serviceId}:`,
        err,
      );
    }
  }
  return total;
}

/**
 * Validates `frost.yaml` `public_ports` (port ranges, duplicates, and host
 * port conflicts for newly added mappings) without mutating DB or gateways.
 */
export async function validateServicePublicPortsFromConfig(
  serviceId: string,
  desired: PublicPortInput[],
): Promise<void> {
  const seenHostPorts = new Set<number>();
  for (const item of desired) {
    assertValidPort(item.hostPort, "Host port");
    assertValidPort(item.containerPort, "Container port");
    if (seenHostPorts.has(item.hostPort)) {
      throw new ServicePublicPortValidationError(
        `Duplicate host port ${item.hostPort} in frost.yaml public_ports`,
      );
    }
    seenHostPorts.add(item.hostPort);
  }

  const existing = await listServicePublicPorts(serviceId);
  const existingByHostPort = new Map(existing.map((r) => [r.hostPort, r]));

  for (const item of desired) {
    if (!existingByHostPort.has(item.hostPort)) {
      const conflict = await checkHostPortConflict(item.hostPort);
      if (conflict) {
        throw new ServicePublicPortConflictError(
          conflict.port,
          conflict.message,
        );
      }
    }
  }
}

/**
 * Syncs `service_public_ports` from a `frost.yaml` `public_ports` list.
 * Validates all new host ports for conflicts before applying any mutation.
 */
export async function syncServicePublicPortsFromConfig(
  serviceId: string,
  desired: PublicPortInput[],
): Promise<void> {
  await validateServicePublicPortsFromConfig(serviceId, desired);

  const seenHostPorts = new Set(desired.map((item) => item.hostPort));
  const existing = await listServicePublicPorts(serviceId);
  const existingByHostPort = new Map(existing.map((r) => [r.hostPort, r]));

  if (desired.length > 0) {
    await disableScaleToZeroForPublicPorts(serviceId);
  }

  // Remove mappings no longer in frost.yaml
  for (const row of existing) {
    if (!seenHostPorts.has(row.hostPort)) {
      await removeServicePublicPort(serviceId, row.id);
    }
  }

  // Add or update desired mappings
  for (const item of desired) {
    const proxyProtocol: TcpProxyProtocol = item.proxyProtocol ?? "off";
    const current = existingByHostPort.get(item.hostPort);
    if (!current) {
      await db
        .insertInto("servicePublicPorts")
        .values({
          id: newServicePublicPortId(),
          serviceId,
          hostPort: item.hostPort,
          containerPort: item.containerPort,
          protocol: "tcp",
          proxyProtocol,
          createdAt: Date.now(),
        })
        .execute();
    } else if (
      current.containerPort !== item.containerPort ||
      current.proxyProtocol !== proxyProtocol
    ) {
      await db
        .updateTable("servicePublicPorts")
        .set({
          containerPort: item.containerPort,
          proxyProtocol,
        })
        .where("id", "=", current.id)
        .execute();
    }
  }
}
