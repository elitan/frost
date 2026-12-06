import { exec, execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { type Selectable, sql } from "kysely";
import { nanoid } from "nanoid";
import {
  containsBranchAliasSeparator,
  getDatabaseBranchAlias,
  getDatabaseBranchInternalHost,
} from "./database-hostname";
import {
  type DatabaseProvider,
  normalizeDatabaseProvider,
} from "./database-provider";
import { getDatabaseRuntimeState } from "./database-runtime-status";
import {
  startDatabaseTargetGateway,
  stopDatabaseTargetGateway,
} from "./database-target-gateway";
import {
  controlDatabaseProxy,
  ensureDatabaseProxy,
  isDatabaseProxyRunning,
  listDatabaseProxyTargetIds,
  readContainerNetworkAliases,
  removeDatabaseProxy,
  sameAliases,
} from "./database-target-proxy";
import type { DatabaseTargetStoppedReason } from "./database-target-status";
import { db } from "./db";
import type {
  Databases,
  DatabaseTargetDeployments,
  DatabaseTargets,
  Environments,
} from "./db-types";
import {
  connectContainerToNetwork,
  createNetwork,
  disconnectContainerFromNetwork,
  type FileMount,
  getAvailablePort,
  getContainerStatus,
  isPortConflictError,
  type PortBinding,
  runContainer,
  stopContainer,
  stopContainerKeepingIt,
  waitForHealthy,
} from "./docker";
import {
  newDatabaseId,
  newDatabaseTargetDeploymentId,
  newDatabaseTargetId,
  newRuntimeServiceId,
} from "./id";
import { withLock } from "./keyed-lock";
import type {
  BranchStorageBackendName,
  BranchStorageMetadata,
} from "./postgres-branching/branch-storage-backend";
import {
  assertPostgresBranchingReady,
  assertPostgresStorageRemovable,
  buildResetTempStorageRef,
  checkpointPostgresTargetIfRunning,
  clonePostgresStorageForTarget,
  createPostgresPrimaryStorage,
  createRollbackStack,
  getPostgresStorageMetadata,
  removePostgresStorage,
  resolvePostgresStorageMountPath,
  swapPostgresStorageFromStaged,
} from "./postgres-branching/postgres-branch-runtime";
import { scaleToZeroMinutesToSeconds } from "./scale-to-zero-timing";
import type {
  ServiceAttentionStatus,
  ServiceRuntimeStatus,
} from "./service-runtime-status";
import { shellEscape } from "./shell-escape";
import { slugify } from "./slugify";
import { preparePostgresSSLAssets, removeSSLCerts } from "./ssl";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
const POSTGRES_SSL_OWNER = { uid: 999, gid: 999 } as const;

export type DatabaseEngine = "postgres" | "mysql";
export type DatabaseTargetKind = "branch" | "instance";
export type DatabaseTargetLifecycle = "active" | "stopped" | "expired";
export type DatabaseTargetDeploymentAction =
  | "create"
  | "deploy"
  | "reset"
  | "start"
  | "stop";
export type DatabaseTargetDeploymentStatus = "running" | "failed" | "stopped";

export interface DatabaseWithRuntimeState extends Selectable<Databases> {
  runtimeStatus: ServiceRuntimeStatus;
  attentionStatus: ServiceAttentionStatus;
}

interface ProviderRef {
  containerName: string;
  hostPort: number;
  runtimeHostPort?: number;
  username: string;
  password: string;
  database: string;
  ssl: boolean;
  image: string;
  port: number;
  memoryLimit: string | null;
  cpuLimit: number | null;
  storageBackend?: BranchStorageBackendName;
  storageRef?: string;
}

export interface RuntimeConnection {
  hostPort: number;
  username: string;
  password: string;
  database: string;
  ssl: boolean;
}

export interface DatabaseTargetConnectionInfo extends RuntimeConnection {
  databaseId: string;
  targetId: string;
  internalHost: string;
}

export interface DatabaseWithTarget {
  database: Selectable<Databases>;
  target: Selectable<DatabaseTargets>;
}

export interface DatabaseTargetRuntimeInfo {
  targetId: string;
  name: string;
  hostname: string;
  runtimeServiceId: string;
  lifecycleStatus: DatabaseTargetLifecycle;
  stoppedReason: DatabaseTargetStoppedReason | null;
  containerName: string;
  hostPort: number;
  runtimeHostPort: number;
  gatewayEnabled: boolean;
  image: string;
  port: number;
  storageBackend: BranchStorageBackendName | null;
  memoryLimit: string | null;
  cpuLimit: number | null;
  ttlValue: number | null;
  ttlUnit: "hours" | "days" | null;
  scaleToZeroMinutes: number | null;
  lastActivityAt: number | null;
  createdAt: number;
}

export interface DatabaseTargetSqlResult {
  columns: string[];
  rows: string[][];
  rowCount: number;
  command: string | null;
  output: string;
  executedAt: number;
}

const DATABASE_NAME_PATTERN = /^[a-z0-9]([a-z0-9-]{0,46}[a-z0-9])?$/;
const TARGET_NAME_PATTERN = /^[a-z0-9]([a-z0-9-]{0,60}[a-z0-9])?$/;
const MEMORY_LIMIT_PATTERN = /^\d+[kmg]$/i;
const POSTGRES_QUERY_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const TARGET_ACTIVITY_WRITE_THROTTLE_MS = 5000;

// Shared across module instances (instrumentation vs route handlers), like
// the locks in keyed-lock.ts.
const globalForRuntime = globalThis as typeof globalThis & {
  frostTargetActivityWriteAt?: Map<string, number>;
  frostTargetWakePromises?: Map<string, Promise<number>>;
  frostProxyWakePromises?: Map<string, Promise<string[]>>;
};
globalForRuntime.frostTargetActivityWriteAt ??= new Map();
globalForRuntime.frostTargetWakePromises ??= new Map();
globalForRuntime.frostProxyWakePromises ??= new Map();
const targetActivityWriteAt = globalForRuntime.frostTargetActivityWriteAt;
const targetWakePromises = globalForRuntime.frostTargetWakePromises;
const proxyWakePromises = globalForRuntime.frostProxyWakePromises;
/** Time for connections opened just before a pause to show up in Postgres. */
const PROXY_PAUSE_SETTLE_MS = 500;

function randomSecret(bytes = 24): string {
  return randomBytes(bytes).toString("base64url");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeDockerName(value: string): string {
  const sanitized = value
    .toLowerCase()
    .replace(/[^a-z0-9.-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (sanitized.length === 0) {
    return `frost-db-${nanoid(8).toLowerCase()}`;
  }
  if (sanitized.length <= 63) {
    return sanitized;
  }
  return sanitized.slice(0, 63).replace(/-+$/g, "");
}

/**
 * Container names are derived from the immutable target id so they stay
 * unique (and stable across renames). Existing targets keep the name stored in
 * providerRef.containerName until their runtime is recreated.
 */
export function buildDatabaseTargetContainerName(input: {
  databaseId: string;
  targetId: string;
}): string {
  const name = sanitizeDockerName(
    `frost-db-${input.databaseId}-${input.targetId}`,
  );
  const expectedLength = `frost-db-${input.databaseId}-${input.targetId}`
    .length;
  if (name.length === expectedLength) {
    return name;
  }
  const hash = createHash("sha256")
    .update(`${input.databaseId}\0${input.targetId}`)
    .digest("hex")
    .slice(0, 16);
  const head = sanitizeDockerName(`frost-db-${input.targetId}`)
    .slice(0, 63 - hash.length - 1)
    .replace(/-+$/g, "");
  return `${head}-${hash}`;
}

function assertName(name: string, pattern: RegExp, label: string): void {
  if (!pattern.test(name)) {
    throw new Error(
      `${label} must use lowercase letters, numbers, and hyphens only`,
    );
  }
  if (containsBranchAliasSeparator(name)) {
    throw new Error(`${label} cannot contain consecutive hyphens (--)`);
  }
}

export function assertDatabaseName(name: string): void {
  assertName(name, DATABASE_NAME_PATTERN, "Database name");
}

export function assertTargetName(name: string): void {
  assertName(name, TARGET_NAME_PATTERN, "Target name");
}

export function assertTargetHostname(name: string): void {
  assertName(name, TARGET_NAME_PATTERN, "Hostname");
}

function assertMemoryLimit(value: string): void {
  if (!MEMORY_LIMIT_PATTERN.test(value)) {
    throw new Error("Memory limit must look like 512m or 1g");
  }
}

function getProvider(engine: DatabaseEngine): DatabaseProvider {
  return engine === "postgres" ? "postgres-docker" : "mysql-docker";
}

function getTargetKind(engine: DatabaseEngine): DatabaseTargetKind {
  return engine === "postgres" ? "branch" : "instance";
}

function getDefaultImage(engine: DatabaseEngine): string {
  if (engine === "postgres") {
    return process.env.FROST_POSTGRES_IMAGE ?? "postgres:16";
  }
  return process.env.FROST_MYSQL_IMAGE ?? "mysql:8.4";
}

function getDefaultPort(engine: DatabaseEngine): number {
  return engine === "postgres" ? 5432 : 3306;
}

function getDatabaseNameSlug(name: string): string {
  const normalized = slugify(name).replace(/-/g, "_");
  const base = normalized.length > 0 ? normalized : "frostdb";
  return base.slice(0, 48);
}

function getDatabaseTargetInternalHost(input: {
  engine: DatabaseEngine;
  databaseName: string;
  targetHostname: string;
}): string {
  if (input.engine === "postgres") {
    return getDatabaseBranchInternalHost(
      input.databaseName,
      input.targetHostname,
    );
  }

  return `${input.targetHostname}.frost.internal`;
}

async function assertPostgresHostReady(): Promise<void> {
  try {
    await execAsync("docker info --format '{{.ServerVersion}}'");
  } catch {
    throw new Error(
      "Postgres requires a Docker host. Docker is not available.",
    );
  }
}

function normalizeDatabase(
  database: Selectable<Databases>,
): Selectable<Databases> {
  return {
    ...database,
    provider: normalizeDatabaseProvider(database.provider),
  };
}

function parseProviderRef(json: string): ProviderRef {
  const value = JSON.parse(json) as Partial<ProviderRef>;
  const hasStorageBackend = typeof value.storageBackend === "string";
  const hasStorageRef = typeof value.storageRef === "string";

  if (hasStorageBackend !== hasStorageRef) {
    throw new Error("Invalid provider reference");
  }

  if (
    hasStorageBackend &&
    value.storageBackend !== "apfs" &&
    value.storageBackend !== "copy" &&
    value.storageBackend !== "zfs"
  ) {
    throw new Error("Invalid provider reference");
  }

  if (
    !value ||
    typeof value.containerName !== "string" ||
    typeof value.hostPort !== "number" ||
    typeof value.username !== "string" ||
    typeof value.password !== "string" ||
    typeof value.database !== "string" ||
    typeof value.ssl !== "boolean" ||
    typeof value.image !== "string" ||
    typeof value.port !== "number"
  ) {
    throw new Error("Invalid provider reference");
  }
  if (
    value.runtimeHostPort !== undefined &&
    typeof value.runtimeHostPort !== "number"
  ) {
    throw new Error("Invalid provider reference");
  }
  return {
    containerName: value.containerName,
    hostPort: value.hostPort,
    runtimeHostPort: value.runtimeHostPort,
    username: value.username,
    password: value.password,
    database: value.database,
    ssl: value.ssl,
    image: value.image,
    port: value.port,
    memoryLimit:
      typeof value.memoryLimit === "string" ? value.memoryLimit : null,
    cpuLimit: typeof value.cpuLimit === "number" ? value.cpuLimit : null,
    storageBackend: hasStorageBackend ? value.storageBackend : undefined,
    storageRef: hasStorageRef ? value.storageRef : undefined,
  };
}

function toProviderRefJson(value: ProviderRef): string {
  return JSON.stringify(value);
}

function applyProviderRefStorage(
  providerRef: ProviderRef,
  storage: {
    storageBackend: BranchStorageBackendName;
    storageRef: string;
  },
): void {
  providerRef.storageBackend = storage.storageBackend;
  providerRef.storageRef = storage.storageRef;
}

function getTargetRuntimeHostPort(
  target: Pick<DatabaseTargets, "runtimeHostPort">,
  providerRef: ProviderRef,
): number {
  if (target.runtimeHostPort !== null) {
    return target.runtimeHostPort;
  }
  if (providerRef.runtimeHostPort !== undefined) {
    return providerRef.runtimeHostPort;
  }
  return providerRef.hostPort;
}

/**
 * A target's container publishes either its public port (providerRef.hostPort,
 * what users connect to) or, with scale-to-zero, a hidden runtime port that
 * only the gateway on the public port proxies to. Only the former is exposed
 * on all interfaces.
 */
export function getRuntimePortBinding(
  hostPort: number | undefined,
  providerRef: Pick<ProviderRef, "hostPort">,
): PortBinding {
  return hostPort !== undefined && hostPort === providerRef.hostPort
    ? "all"
    : "loopback";
}

function applyProviderRefRuntimePorts(input: {
  target: Pick<DatabaseTargets, "runtimeHostPort">;
  previousProviderRef: ProviderRef;
  nextProviderRef: ProviderRef;
}): void {
  if (
    input.target.runtimeHostPort === null &&
    input.previousProviderRef.runtimeHostPort === undefined
  ) {
    input.nextProviderRef.runtimeHostPort = undefined;
    return;
  }

  const runtimeHostPort = getTargetRuntimeHostPort(
    input.target,
    input.previousProviderRef,
  );
  input.nextProviderRef.hostPort = input.previousProviderRef.hostPort;
  input.nextProviderRef.runtimeHostPort = runtimeHostPort;
}

async function setTargetActivityAt(
  targetId: string,
  activityAt: number,
): Promise<void> {
  await db
    .updateTable("databaseTargets")
    .set({ lastActivityAt: activityAt })
    .where("id", "=", targetId)
    .execute();
}

function queueTargetActivityWrite(targetId: string): void {
  const now = Date.now();
  const lastWriteAt = targetActivityWriteAt.get(targetId) ?? 0;
  if (now - lastWriteAt < TARGET_ACTIVITY_WRITE_THROTTLE_MS) {
    return;
  }
  targetActivityWriteAt.set(targetId, now);
  setTargetActivityAt(targetId, now).catch(function onError() {});
}

function clearTargetActivityWrite(targetId: string): void {
  targetActivityWriteAt.delete(targetId);
}

async function setTargetStoppedState(input: {
  targetId: string;
  stoppedReason: DatabaseTargetStoppedReason | null;
}): Promise<void> {
  await db
    .updateTable("databaseTargets")
    .set({
      lifecycleStatus: "stopped",
      stoppedReason: input.stoppedReason,
    })
    .where("id", "=", input.targetId)
    .execute();
}

async function setTargetActiveState(input: {
  targetId: string;
  providerRef: ProviderRef;
  sourceTargetId?: string;
  runtimeHostPort?: number | null;
}): Promise<void> {
  await db
    .updateTable("databaseTargets")
    .set({
      ...(input.sourceTargetId === undefined
        ? {}
        : { sourceTargetId: input.sourceTargetId }),
      ...(input.runtimeHostPort === undefined
        ? {}
        : { runtimeHostPort: input.runtimeHostPort }),
      lifecycleStatus: "active",
      stoppedReason: null,
      providerRefJson: toProviderRefJson(input.providerRef),
      lastActivityAt: Date.now(),
    })
    .where("id", "=", input.targetId)
    .execute();
}

function getTargetStopMessage(
  stoppedReason: DatabaseTargetStoppedReason | null | undefined,
): string {
  if (stoppedReason === "idle") {
    return "Target slept after idle timeout";
  }

  return "Target stopped";
}

async function recordTargetDeployment(input: {
  targetId: string;
  action: DatabaseTargetDeploymentAction;
  status: DatabaseTargetDeploymentStatus;
  message?: string | null;
}): Promise<Selectable<DatabaseTargetDeployments>> {
  const id = newDatabaseTargetDeploymentId();
  const now = Date.now();

  await db
    .insertInto("databaseTargetDeployments")
    .values({
      id,
      targetId: input.targetId,
      action: input.action,
      status: input.status,
      message: input.message ?? null,
      createdAt: now,
      finishedAt: now,
    })
    .execute();

  const deployment = await db
    .selectFrom("databaseTargetDeployments")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();

  if (!deployment) {
    throw new Error("Failed to create target deployment");
  }

  return deployment;
}

async function waitForPostgresReady(providerRef: ProviderRef): Promise<void> {
  const deadline = Date.now() + 120000;

  while (Date.now() < deadline) {
    try {
      await execAsync(
        `docker exec ${shellEscape(providerRef.containerName)} pg_isready -h 127.0.0.1 -U ${shellEscape(providerRef.username)} -d ${shellEscape(providerRef.database)}`,
      );
      return;
    } catch {}

    await sleep(1000);
  }

  throw new Error(
    `Postgres target ${providerRef.containerName} did not become ready`,
  );
}

/**
 * Verifies the target accepts TLS connections over TCP. The helper joins the
 * target container's network namespace instead of dialing the published host
 * port via host.docker.internal: hidden runtime ports are bound to 127.0.0.1,
 * which host-gateway cannot reach. The host-side mapping itself is covered by
 * waitForHealthy's TCP check on 127.0.0.1:<hostPort>.
 */
export function buildPostgresTlsProbeArgs(
  providerRef: Pick<
    ProviderRef,
    "containerName" | "image" | "port" | "username" | "database"
  >,
): string[] {
  return [
    "run",
    "--rm",
    "--network",
    `container:${providerRef.containerName}`,
    "-e",
    "PGPASSWORD",
    providerRef.image || "postgres:17",
    "psql",
    `host=127.0.0.1 port=${providerRef.port} user=${providerRef.username} dbname=${providerRef.database} sslmode=require connect_timeout=5`,
    "-X",
    "-t",
    "-A",
    "-c",
    "select 1",
  ];
}

async function waitForPostgresPublishedReady(
  providerRef: ProviderRef,
): Promise<void> {
  const deadline = Date.now() + 120000;

  while (Date.now() < deadline) {
    try {
      const { stdout } = await execFileAsync(
        "docker",
        buildPostgresTlsProbeArgs(providerRef),
        { env: { ...process.env, PGPASSWORD: providerRef.password } },
      );
      if (stdout.trim() === "1") {
        return;
      }
    } catch {}

    await sleep(1000);
  }

  throw new Error(
    `Postgres target ${providerRef.containerName} did not accept TLS connections`,
  );
}

async function waitForTargetReady(
  engine: DatabaseEngine,
  providerRef: ProviderRef,
): Promise<void> {
  if (engine !== "postgres") {
    return;
  }

  await waitForPostgresReady(providerRef);
  await waitForPostgresPublishedReady(providerRef);
}

function parsePostgresRow(
  row: string,
  fieldSeparator: string,
  nullToken: string,
): string[] {
  return row
    .split(fieldSeparator)
    .map((value) => (value === nullToken ? "NULL" : value));
}

function parsePostgresQueryOutput(input: {
  output: string;
  fieldSeparator: string;
  rowSeparator: string;
  nullToken: string;
}): {
  columns: string[];
  rows: string[][];
  rowCount: number;
  command: string | null;
} {
  const normalizedOutput = input.output.replace(/\r/g, "");

  if (normalizedOutput.length === 0) {
    return {
      columns: [],
      rows: [],
      rowCount: 0,
      command: null,
    };
  }

  if (!normalizedOutput.includes(input.rowSeparator)) {
    const command = normalizedOutput.trim();
    return {
      columns: [],
      rows: [],
      rowCount: 0,
      command: command.length > 0 ? command : null,
    };
  }

  const chunks = normalizedOutput
    .split(input.rowSeparator)
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length > 0);

  if (chunks.length === 0) {
    return {
      columns: [],
      rows: [],
      rowCount: 0,
      command: null,
    };
  }

  const columns = parsePostgresRow(
    chunks[0],
    input.fieldSeparator,
    input.nullToken,
  );
  const rows = chunks
    .slice(1)
    .map((row) => parsePostgresRow(row, input.fieldSeparator, input.nullToken));

  return {
    columns,
    rows,
    rowCount: rows.length,
    command: null,
  };
}

async function updateTargetContainerResources(input: {
  containerName: string;
  memoryLimit?: string;
  cpuLimit?: number;
}): Promise<void> {
  const args: string[] = [];
  if (input.memoryLimit !== undefined) {
    assertMemoryLimit(input.memoryLimit);
    args.push(`--memory ${shellEscape(input.memoryLimit)}`);
    args.push(`--memory-swap ${shellEscape(input.memoryLimit)}`);
  }
  if (input.cpuLimit !== undefined) {
    args.push(`--cpus ${shellEscape(String(input.cpuLimit))}`);
  }
  if (args.length === 0) {
    return;
  }
  await execAsync(
    `docker update ${args.join(" ")} ${shellEscape(input.containerName)}`,
  );
}

async function createTargetRuntime(input: {
  databaseId: string;
  targetId: string;
  databaseName: string;
  targetName: string;
  runtimeServiceId: string;
  engine: DatabaseEngine;
  image?: string;
  memoryLimit?: string | null;
  cpuLimit?: number | null;
  templateRef?: ProviderRef;
  fixedHostPort?: number;
  excludedHostPorts?: Set<number>;
  storageMountPath?: string;
  /**
   * "all" when the container port is the target's public (user-facing) port;
   * "loopback" when it is a hidden runtime port behind the scale-to-zero
   * gateway, which already listens publicly on the stable host port.
   */
  portBinding: PortBinding;
}): Promise<ProviderRef> {
  const isPostgres = input.engine === "postgres";
  const image =
    input.image ?? input.templateRef?.image ?? getDefaultImage(input.engine);
  const port = input.templateRef?.port ?? getDefaultPort(input.engine);
  const username = input.templateRef?.username ?? "frost";
  const password = input.templateRef?.password ?? randomSecret();
  const database =
    input.templateRef?.database ?? getDatabaseNameSlug(input.databaseName);
  const containerName = buildDatabaseTargetContainerName({
    databaseId: input.databaseId,
    targetId: input.targetId,
  });
  const memoryLimit =
    input.memoryLimit !== undefined
      ? input.memoryLimit
      : (input.templateRef?.memoryLimit ?? null);
  const cpuLimit =
    input.cpuLimit !== undefined
      ? input.cpuLimit
      : (input.templateRef?.cpuLimit ?? null);
  const triedPorts = new Set<number>(input.excludedHostPorts);

  await stopContainer(containerName);

  if (isPostgres && !input.storageMountPath) {
    throw new Error("Postgres target is missing storage mount path");
  }

  let fileMounts: FileMount[] | undefined;
  let entrypoint: string | undefined;

  if (isPostgres) {
    const sslAssets = await preparePostgresSSLAssets(
      input.targetId,
      POSTGRES_SSL_OWNER,
    );
    fileMounts = [
      {
        hostPath: sslAssets.cert,
        containerPath: "/run/frost-postgres-ssl/server.crt",
      },
      {
        hostPath: sslAssets.key,
        containerPath: "/run/frost-postgres-ssl/server.key",
      },
      {
        hostPath: sslAssets.bootstrap,
        containerPath: `/usr/local/bin/frost-postgres-bootstrap-${input.targetId}.sh`,
      },
    ];
    entrypoint = `/usr/local/bin/frost-postgres-bootstrap-${input.targetId}.sh`;
  }

  const envVars: Record<string, string> = isPostgres
    ? {
        POSTGRES_USER: username,
        POSTGRES_PASSWORD: password,
        POSTGRES_DB: database,
      }
    : {
        MYSQL_DATABASE: database,
        MYSQL_USER: username,
        MYSQL_PASSWORD: password,
        MYSQL_ROOT_PASSWORD: randomSecret(),
      };

  const maxPortAttempts = input.fixedHostPort !== undefined ? 1 : 12;

  let lastPortConflictError = "";
  for (let attempt = 0; attempt < maxPortAttempts; attempt += 1) {
    const hostPort =
      input.fixedHostPort !== undefined
        ? input.fixedHostPort
        : await getAvailablePort(10000, 20000, triedPorts);
    triedPorts.add(hostPort);
    const runResult = await runContainer({
      imageName: image,
      hostPort,
      containerPort: port,
      portBinding: input.portBinding,
      name: containerName,
      entrypoint,
      envVars,
      memoryLimit: memoryLimit ?? undefined,
      cpuLimit: cpuLimit ?? undefined,
      volumes:
        isPostgres && input.storageMountPath
          ? [{ name: input.storageMountPath, path: "/var/lib/postgresql/data" }]
          : undefined,
      fileMounts,
      labels: {
        "frost.managed": "true",
        "frost.service.id": input.runtimeServiceId,
        "frost.database.id": input.databaseId,
        "frost.database.target": input.targetName,
      },
    });

    if (!runResult.success) {
      const errorMessage =
        runResult.error || "Failed to start database target container";
      if (isPortConflictError(errorMessage)) {
        lastPortConflictError = errorMessage;
        await stopContainer(containerName);
        continue;
      }
      throw new Error(errorMessage);
    }

    const ready = await waitForHealthy({
      containerId: runResult.containerId,
      port: hostPort,
      timeoutSeconds: 90,
    });
    if (!ready) {
      await stopContainer(containerName);
      throw new Error("Database target failed health check");
    }

    const providerRef: ProviderRef = {
      containerName,
      hostPort,
      username,
      password,
      database,
      ssl: isPostgres,
      image,
      port,
      memoryLimit,
      cpuLimit,
    };

    return providerRef;
  }

  throw new Error(
    lastPortConflictError ||
      "Failed to start database target after port retries",
  );
}

async function recreateTargetRuntime(input: {
  database: Selectable<Databases>;
  target: Selectable<DatabaseTargets>;
  providerRef: ProviderRef;
  fixedHostPort?: number;
  excludedHostPorts?: Set<number>;
  preserveCurrentHostPort?: boolean;
}): Promise<ProviderRef> {
  const storage =
    input.database.engine === "postgres"
      ? getPostgresStorageMetadata(input.providerRef)
      : undefined;
  const storageMountPath = storage
    ? await resolvePostgresStorageMountPath(storage)
    : undefined;

  // The stored container name may differ from the one createTargetRuntime
  // derives (legacy naming), so always remove the old container first to
  // avoid two runtimes on the same data directory.
  await stopContainer(input.providerRef.containerName);

  const fixedHostPort =
    input.fixedHostPort ??
    (input.preserveCurrentHostPort === false
      ? undefined
      : input.providerRef.hostPort);

  const nextRef = await createTargetRuntime({
    databaseId: input.database.id,
    targetId: input.target.id,
    databaseName: input.database.name,
    targetName: input.target.name,
    runtimeServiceId: input.target.runtimeServiceId,
    engine: input.database.engine as DatabaseEngine,
    templateRef: input.providerRef,
    fixedHostPort,
    excludedHostPorts: input.excludedHostPorts,
    storageMountPath,
    portBinding: getRuntimePortBinding(fixedHostPort, input.providerRef),
  });

  if (storage) {
    applyProviderRefStorage(nextRef, storage);
  }

  return nextRef;
}

async function resolveDatabaseWithTargetById(
  databaseId: string,
  targetId: string,
): Promise<DatabaseWithTarget> {
  const [database, target] = await Promise.all([
    db
      .selectFrom("databases")
      .selectAll()
      .where("id", "=", databaseId)
      .executeTakeFirst(),
    db
      .selectFrom("databaseTargets")
      .selectAll()
      .where("id", "=", targetId)
      .executeTakeFirst(),
  ]);

  if (!database || !target || target.databaseId !== database.id) {
    throw new Error("Database target not found");
  }

  return { database, target };
}

async function getDatabaseById(
  databaseId: string,
): Promise<Selectable<Databases>> {
  const database = await db
    .selectFrom("databases")
    .selectAll()
    .where("id", "=", databaseId)
    .executeTakeFirst();

  if (!database) {
    throw new Error("Database not found");
  }

  return normalizeDatabase(database);
}

async function getTargetById(
  targetId: string,
): Promise<Selectable<DatabaseTargets>> {
  const target = await db
    .selectFrom("databaseTargets")
    .selectAll()
    .where("id", "=", targetId)
    .executeTakeFirst();

  if (!target) {
    throw new Error("Target not found");
  }

  return target;
}

async function getTargetByName(
  databaseId: string,
  targetName: string,
): Promise<Selectable<DatabaseTargets>> {
  const target = await db
    .selectFrom("databaseTargets")
    .selectAll()
    .where("databaseId", "=", databaseId)
    .where("name", "=", targetName)
    .executeTakeFirst();

  if (!target) {
    throw new Error("Target not found");
  }

  return target;
}

function buildNetworkName(environment: Selectable<Environments>): string {
  return sanitizeDockerName(
    `frost-net-${environment.projectId}-${environment.id}`,
  );
}

function getBaseAliases(databaseName: string): string[] {
  return [databaseName, `${databaseName}.frost.internal`];
}

function getTargetAliases(input: {
  databaseName: string;
  targetHostname: string;
  includeBaseAliases: boolean;
}): string[] {
  const branchAlias = getDatabaseBranchAlias(
    input.databaseName,
    input.targetHostname,
  );
  const aliases = [branchAlias, `${branchAlias}.frost.internal`];
  if (input.includeBaseAliases) {
    aliases.push(...getBaseAliases(input.databaseName));
  }
  return aliases;
}

/**
 * A scale-to-zero Postgres target sits behind a resident proxy that owns its
 * internal hostnames (see database-target-proxy.ts).
 */
export function usesDatabaseProxy(
  database: Pick<Databases, "engine">,
  target: Pick<DatabaseTargets, "scaleToZeroMinutes">,
): boolean {
  return database.engine === "postgres" && target.scaleToZeroMinutes !== null;
}

/**
 * Attaches a container to a network with exactly these aliases. Leaves a
 * matching attachment alone (its connections survive); skips containers that
 * don't exist (stopped targets are removed).
 */
async function attachContainerToNetwork(
  containerName: string,
  networkName: string,
  aliases: string[],
): Promise<void> {
  const networks = await readContainerNetworkAliases(containerName);
  if (!networks) {
    return;
  }
  const current = networks.aliases.get(networkName);
  if (current && sameAliases(current, aliases)) {
    return;
  }
  if (current) {
    await disconnectContainerFromNetwork(containerName, networkName);
  }
  await connectContainerToNetwork(containerName, networkName, aliases);
}

/**
 * Makes a Postgres database's containers reachable on every environment
 * network of its project. Targets without scale-to-zero own their hostnames;
 * scale-to-zero targets hand them to their proxy (falling back to owning them
 * if the proxy can't start), and the database container is reached by name.
 */
async function syncPostgresDatabaseNetworks(
  database: Selectable<Databases>,
): Promise<void> {
  if (database.engine !== "postgres") {
    return;
  }
  await withLock(`db-network:${database.id}`, async function syncLocked() {
    const targets = await db
      .selectFrom("databaseTargets")
      .selectAll()
      .where("databaseId", "=", database.id)
      .execute();
    const environments = await db
      .selectFrom("environments")
      .selectAll()
      .where("projectId", "=", database.projectId)
      .execute();

    const networks: string[] = [];
    for (const environment of environments) {
      const networkName = buildNetworkName(environment);
      await createNetwork(networkName, {
        "frost.managed": "true",
        "frost.project.id": environment.projectId,
      });
      networks.push(networkName);
    }

    const mainTargetId =
      targets.find((target) => target.name === "main")?.id ?? targets[0]?.id;
    const proxiedIds = new Set<string>();

    for (const target of targets) {
      const providerRef = parseProviderRef(target.providerRefJson);
      const aliases = getTargetAliases({
        databaseName: database.name,
        targetHostname: target.hostname,
        includeBaseAliases: target.id === mainTargetId,
      });
      let proxied = false;
      if (usesDatabaseProxy(database, target) && networks.length > 0) {
        try {
          await ensureDatabaseProxy({
            targetId: target.id,
            databaseId: database.id,
            port: providerRef.port,
            networks: networks.map((network) => ({ network, aliases })),
          });
          proxied = true;
          proxiedIds.add(target.id);
        } catch (error) {
          console.error(
            "[database-runtime] Proxy failed to start; target keeps its hostnames",
            { targetId: target.id, error },
          );
        }
      }
      for (const network of networks) {
        // Best effort per target: a sibling may be stopping right now, and
        // one target's attachment must not fail another target's start.
        await attachContainerToNetwork(
          providerRef.containerName,
          network,
          proxied ? [] : aliases,
        ).catch(function onAttachError(error) {
          console.error("[database-runtime] Network attach failed", {
            targetId: target.id,
            network,
            error,
          });
        });
      }
    }

    try {
      for (const targetId of await listDatabaseProxyTargetIds(database.id)) {
        if (!proxiedIds.has(targetId)) {
          await removeDatabaseProxy(targetId);
        }
      }
    } catch (error) {
      console.error("[database-runtime] Stale proxy cleanup failed", {
        databaseId: database.id,
        error,
      });
    }
  });
}

async function reconnectPostgresDatabaseNetwork(
  database: Selectable<Databases>,
): Promise<void> {
  await syncPostgresDatabaseNetworks(database);
}

export async function ensureEnvironmentPostgresNetworkAccess(
  environmentId: string,
): Promise<void> {
  const environment = await db
    .selectFrom("environments")
    .selectAll()
    .where("id", "=", environmentId)
    .executeTakeFirst();

  if (!environment) {
    throw new Error("Environment not found");
  }

  const databases = await db
    .selectFrom("databases")
    .selectAll()
    .where("projectId", "=", environment.projectId)
    .where("engine", "=", "postgres")
    .execute();

  for (const database of databases) {
    await syncPostgresDatabaseNetworks(normalizeDatabase(database));
  }
}

/**
 * Starts missing proxies (e.g. after a host reboot), fixes their networks and
 * removes proxies whose target is gone or no longer scales to zero.
 */
export async function reconcileDatabaseProxies(): Promise<void> {
  const proxied = await db
    .selectFrom("databaseTargets")
    .innerJoin("databases", "databases.id", "databaseTargets.databaseId")
    .select(["databaseTargets.id", "databaseTargets.databaseId"])
    .where("databases.engine", "=", "postgres")
    .where("databaseTargets.scaleToZeroMinutes", "is not", null)
    .execute();
  const databaseIds = new Set(proxied.map((row) => row.databaseId));
  for (const databaseId of databaseIds) {
    try {
      await syncPostgresDatabaseNetworks(await getDatabaseById(databaseId));
    } catch (error) {
      console.error("[database-runtime] Proxy reconcile failed", {
        databaseId,
        error,
      });
    }
  }
  // Proxies of other databases: re-checked by a sync under that database's
  // lock (scale to zero may have been enabled since the query above);
  // proxies of deleted targets are removed.
  for (const targetId of await listDatabaseProxyTargetIds()) {
    if (proxied.some((row) => row.id === targetId)) {
      continue;
    }
    const target = await db
      .selectFrom("databaseTargets")
      .select("databaseId")
      .where("id", "=", targetId)
      .executeTakeFirst();
    try {
      if (target) {
        await syncPostgresDatabaseNetworks(
          await getDatabaseById(target.databaseId),
        );
      } else {
        await removeDatabaseProxy(targetId);
      }
    } catch (error) {
      console.error("[database-runtime] Proxy cleanup failed", {
        targetId,
        error,
      });
    }
  }
}

function isScaleToZeroEnabled(
  target: Pick<DatabaseTargets, "scaleToZeroMinutes">,
): boolean {
  return target.scaleToZeroMinutes !== null;
}

async function wakeTargetForGatewayOnce(targetId: string): Promise<number> {
  return withDatabaseTargetLock(targetId, async function wakeLocked() {
    let current = await getTargetById(targetId);
    if (current.lifecycleStatus !== "active") {
      current = await startDatabaseTargetUnlocked({
        databaseId: current.databaseId,
        targetId: current.id,
      });
    }
    const currentProviderRef = parseProviderRef(current.providerRefJson);
    return getTargetRuntimeHostPort(current, currentProviderRef);
  });
}

/**
 * Concurrent gateway connections share a single wake so a sleeping target is
 * only started once; the wake itself runs under the target lock so it cannot
 * interleave with stop/reset/delete.
 */
function wakeTargetForGateway(targetId: string): Promise<number> {
  const pending = targetWakePromises.get(targetId);
  if (pending) {
    return pending;
  }
  const wake = wakeTargetForGatewayOnce(targetId).finally(function clearWake() {
    targetWakePromises.delete(targetId);
  });
  targetWakePromises.set(targetId, wake);
  return wake;
}

async function wakeTargetForProxyOnce(targetId: string): Promise<string[]> {
  return withDatabaseTargetLock(targetId, async function wakeLocked() {
    let current = await getTargetById(targetId);
    const providerRef = parseProviderRef(current.providerRefJson);
    if (
      current.lifecycleStatus !== "active" ||
      (await getContainerStatus(providerRef.containerName)) !== "running"
    ) {
      current = await startDatabaseTargetUnlocked({
        databaseId: current.databaseId,
        targetId: current.id,
      });
    }
    return [parseProviderRef(current.providerRefJson).containerName];
  });
}

/**
 * Called by a target's proxy (POST /activate/target/<id>): wakes the target if
 * needed and returns where the proxy should forward to (the container name,
 * resolved by Docker on every connection). Concurrent calls share one wake.
 */
export function wakeDatabaseTargetForProxy(
  targetId: string,
): Promise<string[]> {
  const pending = proxyWakePromises.get(targetId);
  if (pending) {
    return pending;
  }
  const wake = wakeTargetForProxyOnce(targetId).finally(function clearWake() {
    proxyWakePromises.delete(targetId);
  });
  proxyWakePromises.set(targetId, wake);
  return wake;
}

async function ensureTargetGateway(targetId: string): Promise<void> {
  const target = await getTargetById(targetId);
  const providerRef = parseProviderRef(target.providerRefJson);

  if (!isScaleToZeroEnabled(target)) {
    await stopDatabaseTargetGateway(target.id);
    return;
  }

  if (target.runtimeHostPort === null) {
    throw new Error("Scale to zero target is missing runtime host port");
  }

  await startDatabaseTargetGateway({
    targetId: target.id,
    listenPort: providerRef.hostPort,
    ensureRunning: function ensureRunning() {
      return wakeTargetForGateway(target.id);
    },
    onActivity: function onActivity() {
      queueTargetActivityWrite(target.id);
    },
  });
}

export function getDatabaseTargetLockKey(targetId: string): string {
  return `db-target:${targetId}`;
}

/** Serializes runtime operations on one database target (not reentrant). */
export function withDatabaseTargetLock<T>(
  targetId: string,
  task: () => Promise<T>,
): Promise<T> {
  return withLock(getDatabaseTargetLockKey(targetId), task);
}

export function createDatabaseTarget(
  input: Parameters<typeof createDatabaseTargetUnlocked>[0],
): Promise<Selectable<DatabaseTargets>> {
  return withLock(
    `db-target-create:${input.databaseId}:${input.name}`,
    function createLocked() {
      return createDatabaseTargetUnlocked(input);
    },
  );
}

export function resetDatabaseTarget(
  input: Parameters<typeof resetDatabaseTargetUnlocked>[0],
): Promise<Selectable<DatabaseTargets>> {
  return withDatabaseTargetLock(input.targetId, function resetLocked() {
    return resetDatabaseTargetUnlocked(input);
  });
}

export function startDatabaseTarget(
  input: Parameters<typeof startDatabaseTargetUnlocked>[0],
): Promise<Selectable<DatabaseTargets>> {
  return withDatabaseTargetLock(input.targetId, function startLocked() {
    return startDatabaseTargetUnlocked(input);
  });
}

export function stopDatabaseTarget(
  input: Parameters<typeof stopDatabaseTargetUnlocked>[0],
): Promise<Selectable<DatabaseTargets>> {
  return withDatabaseTargetLock(input.targetId, function stopLocked() {
    return stopDatabaseTargetUnlocked(input);
  });
}

export function deleteDatabaseTarget(
  input: Parameters<typeof deleteDatabaseTargetUnlocked>[0],
): Promise<void> {
  return withDatabaseTargetLock(input.targetId, function deleteLocked() {
    return deleteDatabaseTargetUnlocked(input);
  });
}

export function deployDatabaseTarget(
  targetId: string,
): Promise<Selectable<DatabaseTargetDeployments>> {
  return withDatabaseTargetLock(targetId, function deployLocked() {
    return deployDatabaseTargetUnlocked(targetId);
  });
}

export function patchDatabaseTargetRuntimeSettings(
  input: Parameters<typeof patchDatabaseTargetRuntimeSettingsUnlocked>[0],
): Promise<DatabaseTargetRuntimeInfo> {
  return withDatabaseTargetLock(input.targetId, function patchLocked() {
    return patchDatabaseTargetRuntimeSettingsUnlocked(input);
  });
}

export async function restoreDatabaseTargetGateways(): Promise<void> {
  const targets = await db
    .selectFrom("databaseTargets")
    .innerJoin("databases", "databases.id", "databaseTargets.databaseId")
    .selectAll("databaseTargets")
    .where("databaseTargets.scaleToZeroMinutes", "is not", null)
    .where("databaseTargets.kind", "=", "branch")
    .where("databases.engine", "=", "postgres")
    .execute();

  for (const target of targets) {
    try {
      await ensureTargetGateway(target.id);
    } catch (error) {
      console.error("[database-runtime] Failed to restore target gateway", {
        targetId: target.id,
        error,
      });
    }
  }
}

export async function createDatabase(input: {
  projectId: string;
  name: string;
  engine: DatabaseEngine;
  image?: string;
}): Promise<DatabaseWithTarget> {
  assertDatabaseName(input.name);

  if (input.engine === "postgres") {
    await assertPostgresHostReady();
    await assertPostgresBranchingReady();
  }

  const existing = await db
    .selectFrom("databases")
    .select("id")
    .where("projectId", "=", input.projectId)
    .where("name", "=", input.name)
    .executeTakeFirst();

  if (existing) {
    throw new Error("Database with this name already exists");
  }

  const databaseId = newDatabaseId();
  const targetId = newDatabaseTargetId();
  const runtimeServiceId = newRuntimeServiceId();
  const createdAt = Date.now();
  const provider = getProvider(input.engine);
  const kind = getTargetKind(input.engine);

  await db
    .insertInto("databases")
    .values({
      id: databaseId,
      projectId: input.projectId,
      name: input.name,
      engine: input.engine,
      provider,
      createdAt,
    })
    .execute();

  const rollback = createRollbackStack();

  try {
    let storageMountPath: string | undefined;
    let postgresStorageHandle:
      | {
          storageBackend: BranchStorageBackendName;
          storageRef: string;
        }
      | undefined;

    if (input.engine === "postgres") {
      const storageHandle = await createPostgresPrimaryStorage({
        databaseId,
        targetId,
      });
      storageMountPath = storageHandle.mountPath;
      postgresStorageHandle = {
        storageBackend: storageHandle.storageBackend,
        storageRef: storageHandle.storageRef,
      };
      rollback.add(async () => {
        await removePostgresStorage({
          storageBackend: storageHandle.storageBackend,
          storageRef: storageHandle.storageRef,
        });
      });
      rollback.add(async () => {
        await removeSSLCerts(targetId);
      });
    }

    const providerRef = await createTargetRuntime({
      databaseId,
      targetId,
      databaseName: input.name,
      targetName: "main",
      runtimeServiceId,
      engine: input.engine,
      image: input.image,
      storageMountPath,
      portBinding: "all",
    });
    rollback.add(async () => {
      await stopContainer(providerRef.containerName);
    });
    await waitForTargetReady(input.engine, providerRef);

    if (postgresStorageHandle) {
      applyProviderRefStorage(providerRef, postgresStorageHandle);
    }

    await db
      .insertInto("databaseTargets")
      .values({
        id: targetId,
        databaseId,
        name: "main",
        hostname: "main",
        kind,
        sourceTargetId: null,
        runtimeServiceId,
        lifecycleStatus: "active",
        stoppedReason: null,
        providerRefJson: toProviderRefJson(providerRef),
        ttlValue: null,
        ttlUnit: null,
        scaleToZeroMinutes: null,
        lastActivityAt: createdAt,
        runtimeHostPort: null,
        createdAt,
      })
      .execute();

    await recordTargetDeployment({
      targetId,
      action: "create",
      status: "running",
      message: "Target created",
    });

    if (input.engine === "postgres") {
      const createdDatabase = await getDatabaseById(databaseId);
      await reconnectPostgresDatabaseNetwork(createdDatabase);
    }

    rollback.clear();
  } catch (error) {
    await rollback.run();
    await db.deleteFrom("databases").where("id", "=", databaseId).execute();
    throw error;
  }

  const database = await getDatabaseById(databaseId);
  const target = await getTargetById(targetId);
  return { database, target };
}

async function createDatabaseTargetUnlocked(input: {
  databaseId: string;
  name: string;
  sourceTargetName?: string;
}): Promise<Selectable<DatabaseTargets>> {
  assertTargetName(input.name);

  const database = await getDatabaseById(input.databaseId);

  const existing = await db
    .selectFrom("databaseTargets")
    .select("id")
    .where("databaseId", "=", input.databaseId)
    .where("name", "=", input.name)
    .executeTakeFirst();

  if (existing) {
    throw new Error("Target with this name already exists");
  }

  let sourceTarget: Selectable<DatabaseTargets> | null = null;
  if (database.engine === "postgres") {
    const sourceName = input.sourceTargetName ?? "main";
    sourceTarget = await getTargetByName(database.id, sourceName);
  }

  const createdAt = Date.now();
  const targetId = newDatabaseTargetId();
  const runtimeServiceId = newRuntimeServiceId();
  const rollback = createRollbackStack();

  try {
    let providerRef: ProviderRef;

    if (database.engine === "postgres") {
      if (!sourceTarget) {
        throw new Error("Source target is required for Postgres branching");
      }

      const sourceRef = parseProviderRef(sourceTarget.providerRefJson);
      const sourceStorage = getPostgresStorageMetadata(sourceRef);

      await checkpointPostgresTargetIfRunning({
        lifecycleStatus: sourceTarget.lifecycleStatus,
        providerRef: sourceRef,
      });

      const clonedStorage = await clonePostgresStorageForTarget({
        sourceStorage,
        databaseId: database.id,
        targetId,
      });

      rollback.add(async () => {
        await removePostgresStorage({
          storageBackend: clonedStorage.storageBackend,
          storageRef: clonedStorage.storageRef,
        });
      });
      rollback.add(async () => {
        await removeSSLCerts(targetId);
      });

      providerRef = await createTargetRuntime({
        databaseId: database.id,
        targetId,
        databaseName: database.name,
        targetName: input.name,
        runtimeServiceId,
        engine: "postgres",
        templateRef: sourceRef,
        storageMountPath: clonedStorage.mountPath,
        portBinding: "all",
      });
      applyProviderRefStorage(providerRef, clonedStorage);
    } else {
      providerRef = await createTargetRuntime({
        databaseId: database.id,
        targetId,
        databaseName: database.name,
        targetName: input.name,
        runtimeServiceId,
        engine: database.engine as DatabaseEngine,
        portBinding: "all",
      });
    }
    rollback.add(async () => {
      await stopContainer(providerRef.containerName);
    });
    await waitForTargetReady(database.engine as DatabaseEngine, providerRef);

    await db
      .insertInto("databaseTargets")
      .values({
        id: targetId,
        databaseId: database.id,
        name: input.name,
        hostname: input.name,
        kind: getTargetKind(database.engine as DatabaseEngine),
        sourceTargetId: sourceTarget?.id ?? null,
        runtimeServiceId,
        lifecycleStatus: "active",
        stoppedReason: null,
        providerRefJson: toProviderRefJson(providerRef),
        ttlValue: null,
        ttlUnit: null,
        scaleToZeroMinutes: null,
        lastActivityAt: createdAt,
        runtimeHostPort: null,
        createdAt,
      })
      .execute();

    await recordTargetDeployment({
      targetId,
      action: "create",
      status: "running",
      message: "Target created",
    });

    rollback.clear();
  } catch (error) {
    await rollback.run();
    throw error;
  }

  const target = await getTargetById(targetId);
  if (database.engine === "postgres") {
    await reconnectPostgresDatabaseNetwork(database);
  }
  return target;
}

async function resetDatabaseTargetUnlocked(input: {
  databaseId: string;
  targetId: string;
  sourceTargetName: string;
}): Promise<Selectable<DatabaseTargets>> {
  const { database, target } = await resolveDatabaseWithTargetById(
    input.databaseId,
    input.targetId,
  );

  if (database.engine !== "postgres") {
    throw new Error("Reset is only available for Postgres targets");
  }
  if (target.name === "main") {
    throw new Error("main cannot be reset");
  }

  const sourceTarget = await getTargetByName(
    database.id,
    input.sourceTargetName,
  );
  const sourceRef = parseProviderRef(sourceTarget.providerRefJson);
  const currentRef = parseProviderRef(target.providerRefJson);
  const sourceStorage = getPostgresStorageMetadata(sourceRef);
  const currentStorage = getPostgresStorageMetadata(currentRef);
  const rollback = createRollbackStack();

  await checkpointPostgresTargetIfRunning({
    lifecycleStatus: sourceTarget.lifecycleStatus,
    providerRef: sourceRef,
  });

  await assertPostgresStorageRemovable(currentStorage);

  const stagedStorageRef = buildResetTempStorageRef(database.id, target.id);
  const stagedStorage = await clonePostgresStorageForTarget({
    sourceStorage,
    databaseId: database.id,
    targetId: target.id,
    targetStorageRef: stagedStorageRef,
  });
  const stagedStorageMetadata = {
    storageBackend: stagedStorage.storageBackend,
    storageRef: stagedStorage.storageRef,
  };

  rollback.add(async () => {
    await removePostgresStorage(stagedStorageMetadata);
  });

  await stopContainer(currentRef.containerName);

  try {
    await swapPostgresStorageFromStaged({
      liveStorage: currentStorage,
      stagedStorage: stagedStorageMetadata,
    });
    rollback.clear();
  } catch (error) {
    await rollback.run();
    throw error;
  }

  const liveMountPath = await resolvePostgresStorageMountPath(currentStorage);
  const templateRef: ProviderRef = {
    ...sourceRef,
    image: currentRef.image,
    port: currentRef.port,
    memoryLimit: currentRef.memoryLimit,
    cpuLimit: currentRef.cpuLimit,
  };

  const resetHostPort = getTargetRuntimeHostPort(target, currentRef);
  let nextRef: ProviderRef | null = null;
  try {
    nextRef = await createTargetRuntime({
      databaseId: database.id,
      targetId: target.id,
      databaseName: database.name,
      targetName: target.name,
      runtimeServiceId: target.runtimeServiceId,
      engine: "postgres",
      templateRef,
      fixedHostPort: resetHostPort,
      storageMountPath: liveMountPath,
      portBinding: getRuntimePortBinding(resetHostPort, currentRef),
    });
    await waitForTargetReady("postgres", nextRef);
  } catch (error) {
    if (nextRef) {
      await stopContainer(nextRef.containerName).catch(() => undefined);
    }
    const message =
      error instanceof Error ? error.message : "Reset failed while starting";
    await setTargetStoppedState({
      targetId: target.id,
      stoppedReason: "failed",
    });
    await recordTargetDeployment({
      targetId: target.id,
      action: "reset",
      status: "failed",
      message,
    });
    throw error;
  }

  applyProviderRefStorage(nextRef, currentStorage);
  applyProviderRefRuntimePorts({
    target,
    previousProviderRef: currentRef,
    nextProviderRef: nextRef,
  });

  await setTargetActiveState({
    targetId: target.id,
    providerRef: nextRef,
    sourceTargetId: sourceTarget.id,
  });

  await recordTargetDeployment({
    targetId: target.id,
    action: "reset",
    status: "running",
    message: `Reset from ${input.sourceTargetName}`,
  });

  const updated = await getTargetById(target.id);
  await ensureTargetGateway(updated.id);
  await reconnectPostgresDatabaseNetwork(database);
  return updated;
}

async function startDatabaseTargetUnlocked(input: {
  databaseId: string;
  targetId: string;
}): Promise<Selectable<DatabaseTargets>> {
  const { database, target } = await resolveDatabaseWithTargetById(
    input.databaseId,
    input.targetId,
  );
  const providerRef = parseProviderRef(target.providerRefJson);
  const runtimeHostPort = getTargetRuntimeHostPort(target, providerRef);
  let nextRef: ProviderRef | null = null;
  let nextRuntimeHostPort = runtimeHostPort;

  try {
    try {
      nextRef = await recreateTargetRuntime({
        database,
        target,
        providerRef,
        fixedHostPort: runtimeHostPort,
      });
    } catch (error) {
      if (
        !isScaleToZeroEnabled(target) ||
        !(error instanceof Error) ||
        !isPortConflictError(error.message)
      ) {
        throw error;
      }

      nextRef = await recreateTargetRuntime({
        database,
        target,
        providerRef,
        excludedHostPorts: new Set([providerRef.hostPort]),
        preserveCurrentHostPort: false,
      });
      nextRuntimeHostPort = nextRef.hostPort;
    }

    await waitForTargetReady(database.engine as DatabaseEngine, nextRef);
    const persistedRuntimeHostPort = isScaleToZeroEnabled(target)
      ? nextRuntimeHostPort
      : target.runtimeHostPort;

    applyProviderRefRuntimePorts({
      target: {
        ...target,
        runtimeHostPort: persistedRuntimeHostPort,
      },
      previousProviderRef: providerRef,
      nextProviderRef: nextRef,
    });

    await setTargetActiveState({
      targetId: target.id,
      providerRef: nextRef,
      runtimeHostPort: persistedRuntimeHostPort,
    });

    await recordTargetDeployment({
      targetId: target.id,
      action: "start",
      status: "running",
      message: "Target started",
    });

    const updated = await getTargetById(target.id);
    await ensureTargetGateway(updated.id);
    await reconnectPostgresDatabaseNetwork(database);
    return updated;
  } catch (error) {
    if (nextRef) {
      await stopContainer(nextRef.containerName).catch(() => undefined);
    }
    const message =
      error instanceof Error ? error.message : "Target failed to start";
    await setTargetStoppedState({
      targetId: target.id,
      stoppedReason: "failed",
    });
    await recordTargetDeployment({
      targetId: target.id,
      action: "start",
      status: "failed",
      message,
    });
    throw error;
  }
}

/** Caller must hold the target lock (see withDatabaseTargetLock). */
export async function stopDatabaseTargetUnlocked(input: {
  databaseId: string;
  targetId: string;
  stoppedReason?: DatabaseTargetStoppedReason | null;
}): Promise<Selectable<DatabaseTargets>> {
  const { database, target } = await resolveDatabaseWithTargetById(
    input.databaseId,
    input.targetId,
  );
  const providerRef = parseProviderRef(target.providerRefJson);
  const proxied = usesDatabaseProxy(database, target);
  if (proxied) {
    // Hold new connections while the database stops; they wake it again.
    await controlDatabaseProxy(target.id, "pause");
  }
  try {
    if (database.engine === "postgres") {
      // Fast shutdown (the image's SIGINT): clients get a clean "terminating
      // connection" error and no crash recovery is needed on the next start.
      await stopContainerKeepingIt(providerRef.containerName, 30).catch(
        () => {},
      );
    }
    await stopContainer(providerRef.containerName);
  } finally {
    if (proxied) {
      // Held connections now wake it; if the stop failed, the wake finds it
      // running.
      await controlDatabaseProxy(target.id, "sleep");
    }
  }
  await setTargetStoppedState({
    targetId: target.id,
    stoppedReason: input.stoppedReason ?? null,
  });

  await recordTargetDeployment({
    targetId: target.id,
    action: "stop",
    status: "stopped",
    message: getTargetStopMessage(input.stoppedReason),
  });

  clearTargetActivityWrite(target.id);
  return getTargetById(target.id);
}

export interface PostgresTargetActivity {
  /** Client connections running a query or inside a transaction. */
  busy: number;
  /** Seconds since any client connection last changed state, or null. */
  idleSeconds: number | null;
}

const POSTGRES_ACTIVITY_SQL = `select
  count(*) filter (where state is distinct from 'idle'),
  coalesce(extract(epoch from now() - max(greatest(state_change, backend_start)))::bigint, -1)
from pg_stat_activity
where backend_type = 'client backend' and pid <> pg_backend_pid()`;

export function parsePostgresActivity(output: string): PostgresTargetActivity {
  const [busy, idle] = output.trim().split(",").map(Number);
  if (!Number.isInteger(busy) || !Number.isInteger(idle)) {
    throw new Error(`Unexpected activity output: ${output.trim()}`);
  }
  return { busy, idleSeconds: idle < 0 ? null : idle };
}

/**
 * What Postgres itself says about its sessions. Works whatever the clients
 * do (TLS, pools): idle pooled connections are idle; a running query or an
 * open transaction is busy even when no bytes flow.
 */
async function getPostgresTargetActivity(
  providerRef: ProviderRef,
): Promise<PostgresTargetActivity> {
  const { stdout } = await execFileAsync(
    "docker",
    [
      "exec",
      "-e",
      "PGPASSWORD",
      providerRef.containerName,
      "psql",
      "-X",
      "-h",
      "127.0.0.1",
      "-U",
      providerRef.username,
      "-d",
      providerRef.database,
      "-tA",
      "-F",
      ",",
      "-c",
      POSTGRES_ACTIVITY_SQL,
    ],
    {
      env: { ...process.env, PGPASSWORD: providerRef.password },
      timeout: 15_000,
    },
  );
  return parsePostgresActivity(stdout);
}

export function parseProxyIdleSeconds(reply: string): number | null {
  const match = reply.match(/idle_secs=(\d+)/);
  return match ? Number(match[1]) : null;
}

export function isTargetIdleEnough(input: {
  activity: PostgresTargetActivity;
  proxyIdleSeconds: number | null;
  minIdleSeconds: number;
}): boolean {
  const { activity, proxyIdleSeconds, minIdleSeconds } = input;
  return (
    activity.busy === 0 &&
    (activity.idleSeconds === null || activity.idleSeconds >= minIdleSeconds) &&
    (proxyIdleSeconds === null || proxyIdleSeconds >= minIdleSeconds)
  );
}

/** Moves lastActivityAt forward to the newest activity seen. */
async function recordObservedActivity(input: {
  target: Selectable<DatabaseTargets>;
  activity: PostgresTargetActivity;
  proxyIdleSeconds: number | null;
}): Promise<void> {
  const now = Date.now();
  let at = 0;
  if (input.activity.busy > 0) {
    at = now;
  } else if (input.activity.idleSeconds !== null) {
    at = now - input.activity.idleSeconds * 1000;
  }
  if (input.proxyIdleSeconds !== null) {
    at = Math.max(at, now - input.proxyIdleSeconds * 1000);
  }
  if (at > (input.target.lastActivityAt ?? 0)) {
    await setTargetActivityAt(input.target.id, at);
  }
}

/**
 * Puts an idle scale-to-zero target to sleep. Caller holds the target lock.
 * Returns false (and stays awake) when the target turns out to be in use.
 *
 * With a proxy: check traffic (proxy) and sessions (Postgres), pause the
 * proxy, let connections opened just before the pause register, check
 * Postgres again, then commit. The commit is atomic in the proxy: it refuses
 * if any client sent bytes since the pause, otherwise it closes every
 * forwarded connection, so no query reaches a database that is stopping.
 */
export async function sleepIdleDatabaseTargetUnlocked(input: {
  databaseId: string;
  targetId: string;
}): Promise<boolean> {
  const { database, target } = await resolveDatabaseWithTargetById(
    input.databaseId,
    input.targetId,
  );
  if (
    target.lifecycleStatus !== "active" ||
    target.scaleToZeroMinutes === null
  ) {
    return false;
  }
  if (!usesDatabaseProxy(database, target)) {
    await stopDatabaseTargetUnlocked({ ...input, stoppedReason: "idle" });
    return true;
  }

  const minIdleSeconds = scaleToZeroMinutesToSeconds(target.scaleToZeroMinutes);
  const providerRef = parseProviderRef(target.providerRefJson);
  const status = await controlDatabaseProxy(target.id, "status");
  if (!status.ok) {
    if (await isDatabaseProxyRunning(target.id)) {
      // It holds the hostnames but doesn't answer: sleeping now could leave
      // nothing able to wake the target. Try again next tick.
      console.warn("[database-runtime] Proxy not answering; staying awake", {
        targetId: target.id,
        reply: status.reply,
      });
      return false;
    }
    // No proxy (image unavailable, wake endpoint down): the target owns its
    // hostnames and sleeps as before, waking through its public port. Still
    // never under a running query or open transaction.
    const activity = await getPostgresTargetActivity(providerRef);
    if (
      !isTargetIdleEnough({ activity, proxyIdleSeconds: null, minIdleSeconds })
    ) {
      await recordObservedActivity({
        target,
        activity,
        proxyIdleSeconds: null,
      });
      return false;
    }
    await stopDatabaseTargetUnlocked({ ...input, stoppedReason: "idle" });
    return true;
  }
  const proxyIdleSeconds = parseProxyIdleSeconds(status.reply);
  const before = await getPostgresTargetActivity(providerRef);
  if (
    !isTargetIdleEnough({ activity: before, proxyIdleSeconds, minIdleSeconds })
  ) {
    await recordObservedActivity({
      target,
      activity: before,
      proxyIdleSeconds,
    });
    return false;
  }

  let committed = false;
  try {
    // A failed pause may still have reached the proxy (e.g. exec timeout),
    // so it is resumed below either way.
    const paused = await controlDatabaseProxy(target.id, "pause");
    if (!paused.ok) {
      return false;
    }
    await sleep(PROXY_PAUSE_SETTLE_MS);
    const after = await getPostgresTargetActivity(providerRef);
    if (
      !isTargetIdleEnough({
        activity: after,
        proxyIdleSeconds: null,
        minIdleSeconds,
      })
    ) {
      await recordObservedActivity({
        target,
        activity: after,
        proxyIdleSeconds: null,
      });
      return false;
    }
    const commit = await controlDatabaseProxy(target.id, "commit");
    if (!commit.ok) {
      await setTargetActivityAt(target.id, Date.now());
      return false;
    }
    committed = true;
  } finally {
    if (!committed) {
      await controlDatabaseProxy(target.id, "resume");
    }
  }

  await stopDatabaseTargetUnlocked({ ...input, stoppedReason: "idle" });
  return true;
}

/** Caller must hold the target lock (see withDatabaseTargetLock). */
export async function deleteDatabaseTargetUnlocked(input: {
  databaseId: string;
  targetId: string;
}): Promise<void> {
  const { database, target } = await resolveDatabaseWithTargetById(
    input.databaseId,
    input.targetId,
  );

  if (target.name === "main") {
    throw new Error("main target cannot be deleted");
  }

  const providerRef = parseProviderRef(target.providerRefJson);
  if (database.engine === "postgres") {
    await assertPostgresStorageRemovable(
      getPostgresStorageMetadata(providerRef),
    );
  }

  await stopDatabaseTargetGateway(target.id);
  await removeDatabaseProxy(target.id);
  clearTargetActivityWrite(target.id);
  await stopContainer(providerRef.containerName);
  if (database.engine === "postgres") {
    await removePostgresStorage(getPostgresStorageMetadata(providerRef));
    await removeSSLCerts(target.id);
  }
  await db.deleteFrom("databaseTargets").where("id", "=", target.id).execute();
}

async function loadDatabaseForDeletion(databaseId: string) {
  const database = await getDatabaseById(databaseId);
  const targets = await db
    .selectFrom("databaseTargets")
    .selectAll()
    .where("databaseId", "=", database.id)
    .execute();

  const parsedTargets = targets.map(function parseTarget(target) {
    return { target, providerRef: parseProviderRef(target.providerRefJson) };
  });

  // Branches of this database may depend on each other; only dependents
  // outside the database block removal. Check before stopping anything.
  if (database.engine === "postgres") {
    for (const { providerRef } of parsedTargets) {
      await assertPostgresStorageRemovable(
        getPostgresStorageMetadata(providerRef),
        { allowedDependentStorageRefPrefixes: [`${database.id}/`] },
      );
    }
  }

  return { database, parsedTargets };
}

/**
 * Throws if deleteDatabase would refuse to remove this database's storage
 * (e.g. a branch of another database depends on it). Changes nothing.
 */
export async function assertDatabaseRemovable(
  databaseId: string,
): Promise<void> {
  await loadDatabaseForDeletion(databaseId);
}

function withSortedDatabaseTargetLocks<T>(
  targetIds: string[],
  task: () => Promise<T>,
): Promise<T> {
  const sortedIds = [...new Set(targetIds)].sort();
  let run = task;
  for (let i = sortedIds.length - 1; i >= 0; i -= 1) {
    const id = sortedIds[i];
    const next = run;
    run = () => withDatabaseTargetLock(id, next);
  }
  return run();
}

export async function deleteDatabase(databaseId: string): Promise<void> {
  const initialTargets = await db
    .selectFrom("databaseTargets")
    .select("id")
    .where("databaseId", "=", databaseId)
    .execute();

  await withSortedDatabaseTargetLocks(
    initialTargets.map((row) => row.id),
    async function deleteLockedTargets() {
      await withLock(
        `db-network:${databaseId}`,
        async function deleteLockedNetwork() {
          const { database, parsedTargets } =
            await loadDatabaseForDeletion(databaseId);
          const isPostgres = database.engine === "postgres";

          for (const { target, providerRef } of parsedTargets) {
            await stopDatabaseTargetGateway(target.id);
            await removeDatabaseProxy(target.id);
            clearTargetActivityWrite(target.id);
            await stopContainer(providerRef.containerName);
          }

          if (isPostgres) {
            await removePostgresStoragesInDependencyOrder(
              parsedTargets.map(function toStorage({ providerRef }) {
                return getPostgresStorageMetadata(providerRef);
              }),
            );
            for (const { target } of parsedTargets) {
              await removeSSLCerts(target.id);
            }
          }

          await db
            .deleteFrom("databases")
            .where("id", "=", database.id)
            .execute();
        },
      );
    },
  );
}

/**
 * Removes storages that may depend on each other (e.g. ZFS clones): retries
 * failed removals while each pass makes progress, so clones go before their
 * origins regardless of input order.
 */
async function removePostgresStoragesInDependencyOrder(
  storages: BranchStorageMetadata[],
): Promise<void> {
  let pending = storages;
  while (pending.length > 0) {
    const failed: BranchStorageMetadata[] = [];
    let lastError: unknown;
    for (const storage of pending) {
      try {
        await removePostgresStorage(storage);
      } catch (error) {
        failed.push(storage);
        lastError = error;
      }
    }
    if (failed.length === pending.length) {
      throw lastError;
    }
    pending = failed;
  }
}

export async function patchDatabase(input: {
  databaseId: string;
  name?: string;
}): Promise<Selectable<Databases>> {
  const database = await getDatabaseById(input.databaseId);
  let nextName: string | undefined;

  if (input.name !== undefined) {
    const name = input.name.trim();
    if (name === database.name) {
      return database;
    }
    assertDatabaseName(name);

    const existing = await db
      .selectFrom("databases")
      .select("id")
      .where("projectId", "=", database.projectId)
      .where("name", "=", name)
      .where("id", "!=", database.id)
      .executeTakeFirst();

    if (existing) {
      throw new Error("Database with this name already exists");
    }

    nextName = name;
  }

  if (nextName === undefined) {
    return database;
  }

  await db
    .updateTable("databases")
    .set({
      name: nextName,
    })
    .where("id", "=", database.id)
    .execute();

  const updated = await getDatabaseById(database.id);
  if (updated.engine === "postgres") {
    await reconnectPostgresDatabaseNetwork(updated);
  }
  return updated;
}

export async function cleanupEnvironmentAttachments(
  environmentId: string,
): Promise<void> {
  await db
    .deleteFrom("environmentDatabaseAttachments")
    .where("environmentId", "=", environmentId)
    .execute();
}

export async function listDatabaseTargetDeployments(targetId: string) {
  await getTargetById(targetId);

  return db
    .selectFrom("databaseTargetDeployments")
    .selectAll()
    .where("targetId", "=", targetId)
    .orderBy("createdAt", "desc")
    .limit(30)
    .execute();
}

async function deployDatabaseTargetUnlocked(
  targetId: string,
): Promise<Selectable<DatabaseTargetDeployments>> {
  const target = await getTargetById(targetId);
  const database = await getDatabaseById(target.databaseId);
  const providerRef = parseProviderRef(target.providerRefJson);

  let nextRef: ProviderRef | null = null;
  try {
    const runtimeHostPort = getTargetRuntimeHostPort(target, providerRef);
    nextRef = await recreateTargetRuntime({
      database,
      target,
      providerRef,
      fixedHostPort: runtimeHostPort,
    });
    await waitForTargetReady(database.engine as DatabaseEngine, nextRef);
    applyProviderRefRuntimePorts({
      target,
      previousProviderRef: providerRef,
      nextProviderRef: nextRef,
    });

    await setTargetActiveState({
      targetId: target.id,
      providerRef: nextRef,
    });

    await ensureTargetGateway(target.id);
    if (database.engine === "postgres") {
      await reconnectPostgresDatabaseNetwork(database);
    }

    return recordTargetDeployment({
      targetId: target.id,
      action: "deploy",
      status: "running",
      message: "Target redeployed",
    });
  } catch (error) {
    if (nextRef) {
      await stopContainer(nextRef.containerName).catch(() => undefined);
    }
    const message =
      error instanceof Error ? error.message : "Target failed to redeploy";
    await setTargetStoppedState({
      targetId: target.id,
      stoppedReason: "failed",
    });

    return recordTargetDeployment({
      targetId: target.id,
      action: "deploy",
      status: "failed",
      message,
    });
  }
}

export async function getDatabaseTargetRuntime(
  targetId: string,
): Promise<DatabaseTargetRuntimeInfo> {
  const target = await getTargetById(targetId);
  const providerRef = parseProviderRef(target.providerRefJson);

  return {
    targetId: target.id,
    name: target.name,
    hostname: target.hostname,
    runtimeServiceId: target.runtimeServiceId,
    lifecycleStatus: target.lifecycleStatus as DatabaseTargetLifecycle,
    stoppedReason: target.stoppedReason,
    containerName: providerRef.containerName,
    hostPort: providerRef.hostPort,
    runtimeHostPort: getTargetRuntimeHostPort(target, providerRef),
    gatewayEnabled: isScaleToZeroEnabled(target),
    image: providerRef.image,
    port: providerRef.port,
    storageBackend: providerRef.storageBackend ?? null,
    memoryLimit: providerRef.memoryLimit,
    cpuLimit: providerRef.cpuLimit,
    ttlValue: target.ttlValue,
    ttlUnit: target.ttlUnit,
    scaleToZeroMinutes: target.scaleToZeroMinutes,
    lastActivityAt: target.lastActivityAt,
    createdAt: target.createdAt,
  };
}

export async function runPostgresTargetSql(input: {
  targetId: string;
  sql: string;
}): Promise<DatabaseTargetSqlResult> {
  const target = await getTargetById(input.targetId);
  const database = await getDatabaseById(target.databaseId);

  if (database.engine !== "postgres") {
    throw new Error("SQL runner is only available for postgres targets");
  }

  if (target.lifecycleStatus !== "active") {
    throw new Error("Cannot run SQL while target is not active");
  }

  const sql = input.sql.trim();
  if (sql.length === 0) {
    throw new Error("SQL query cannot be empty");
  }

  const providerRef = parseProviderRef(target.providerRefJson);
  await waitForPostgresReady(providerRef);

  const fieldSeparator = "\u001f";
  const rowSeparator = "\u001e";
  const nullToken = "__FROST_SQL_NULL__";
  const args = [
    "exec",
    "-e",
    "PGPASSWORD",
    providerRef.containerName,
    "psql",
    "-X",
    "-v",
    "ON_ERROR_STOP=1",
    "-h",
    "127.0.0.1",
    "-U",
    providerRef.username,
    "-d",
    providerRef.database,
    "-A",
    "-F",
    fieldSeparator,
    "-R",
    rowSeparator,
    "-P",
    "footer=off",
    "-P",
    `null=${nullToken}`,
    "-c",
    sql,
  ];

  try {
    const { stdout, stderr } = await execFileAsync("docker", args, {
      maxBuffer: POSTGRES_QUERY_MAX_BUFFER_BYTES,
      timeout: 30_000,
      env: {
        ...process.env,
        PGPASSWORD: providerRef.password,
        PGOPTIONS: "-c statement_timeout=30000",
      },
    });
    const parsed = parsePostgresQueryOutput({
      output: stdout,
      fieldSeparator,
      rowSeparator,
      nullToken,
    });
    const output = [stdout.trim(), stderr.trim()]
      .filter((value) => value.length > 0)
      .join("\n");

    return {
      ...parsed,
      output,
      executedAt: Date.now(),
    };
  } catch (error) {
    const maybeExecError = error as {
      stdout?: string;
      stderr?: string;
    };
    const stderr =
      typeof maybeExecError.stderr === "string"
        ? maybeExecError.stderr.trim()
        : "";
    const stdout =
      typeof maybeExecError.stdout === "string"
        ? maybeExecError.stdout.trim()
        : "";
    const message =
      stderr.length > 0
        ? stderr
        : stdout.length > 0
          ? stdout
          : error instanceof Error
            ? error.message
            : "SQL query failed";

    throw new Error(message);
  } finally {
    queueTargetActivityWrite(target.id);
  }
}

async function patchDatabaseTargetRuntimeSettingsUnlocked(input: {
  targetId: string;
  name?: string;
  hostname?: string;
  ttlValue?: number | null;
  ttlUnit?: "hours" | "days" | null;
  scaleToZeroMinutes?: number | null;
  memoryLimit?: string | null;
  cpuLimit?: number | null;
}): Promise<DatabaseTargetRuntimeInfo> {
  const target = await getTargetById(input.targetId);
  const database = await getDatabaseById(target.databaseId);
  let nextName = target.name;
  let nextHostname = target.hostname;

  if (input.name !== undefined) {
    const trimmedName = input.name.trim();
    if (trimmedName !== target.name) {
      assertTargetName(trimmedName);
      if (target.name === "main") {
        throw new Error("main cannot be renamed");
      }
    }
    nextName = trimmedName;
  }

  if (input.hostname !== undefined) {
    const trimmedHostname = input.hostname.trim();
    if (trimmedHostname !== target.hostname) {
      assertTargetHostname(trimmedHostname);
    }
    nextHostname = trimmedHostname;
  } else if (nextName !== target.name && target.hostname === target.name) {
    nextHostname = nextName;
  }

  const nameChanged = nextName !== target.name;
  const hostnameChanged = nextHostname !== target.hostname;

  if (nameChanged) {
    const existingName = await db
      .selectFrom("databaseTargets")
      .select("id")
      .where("databaseId", "=", target.databaseId)
      .where("name", "=", nextName)
      .executeTakeFirst();
    if (existingName) {
      throw new Error("Target with this name already exists");
    }
  }

  if (hostnameChanged) {
    const existingHostname = await db
      .selectFrom("databaseTargets")
      .select("id")
      .where("databaseId", "=", target.databaseId)
      .where("hostname", "=", nextHostname)
      .executeTakeFirst();
    if (existingHostname) {
      throw new Error("Target with this hostname already exists");
    }
  }

  let nextTtlValue = target.ttlValue;
  let nextTtlUnit = target.ttlUnit;

  if (input.ttlValue !== undefined) {
    nextTtlValue = input.ttlValue;
  }
  if (input.ttlUnit !== undefined) {
    nextTtlUnit = input.ttlUnit;
  }
  if (input.ttlValue === null || input.ttlUnit === null) {
    nextTtlValue = null;
    nextTtlUnit = null;
  }
  if (
    (nextTtlValue === null && nextTtlUnit !== null) ||
    (nextTtlValue !== null && nextTtlUnit === null)
  ) {
    throw new Error("TTL value and unit must be set together");
  }
  if (nextTtlValue !== null && target.name === "main") {
    throw new Error("main cannot use TTL");
  }
  if (
    nextTtlValue !== null &&
    (database.engine !== "postgres" || target.kind !== "branch")
  ) {
    throw new Error("TTL is only available for postgres branches");
  }

  let nextScaleToZeroMinutes = target.scaleToZeroMinutes;
  if (input.scaleToZeroMinutes !== undefined) {
    nextScaleToZeroMinutes = input.scaleToZeroMinutes;
  }
  if (
    nextScaleToZeroMinutes !== null &&
    (database.engine !== "postgres" || target.kind !== "branch")
  ) {
    throw new Error("Scale to zero is only available for postgres branches");
  }

  const scaleToZeroToggled =
    (target.scaleToZeroMinutes !== null) !== (nextScaleToZeroMinutes !== null);

  let recreatedForResourceLimits = false;
  if (input.memoryLimit !== undefined || input.cpuLimit !== undefined) {
    const providerRef = parseProviderRef(target.providerRefJson);
    const nextMemoryLimit =
      input.memoryLimit === undefined
        ? providerRef.memoryLimit
        : input.memoryLimit;
    const nextCpuLimit =
      input.cpuLimit === undefined ? providerRef.cpuLimit : input.cpuLimit;

    if (nextMemoryLimit !== null && input.memoryLimit !== undefined) {
      assertMemoryLimit(nextMemoryLimit);
    }

    let nextProviderRef: ProviderRef = {
      ...providerRef,
      memoryLimit: nextMemoryLimit,
      cpuLimit: nextCpuLimit,
    };

    const clearingLimit =
      (input.memoryLimit === null && providerRef.memoryLimit !== null) ||
      (input.cpuLimit === null && providerRef.cpuLimit !== null);

    if (target.lifecycleStatus === "active" && !scaleToZeroToggled) {
      if (clearingLimit) {
        const recreated = await recreateTargetRuntime({
          database,
          target,
          providerRef: nextProviderRef,
          fixedHostPort: getTargetRuntimeHostPort(target, providerRef),
        });
        await waitForTargetReady(database.engine as DatabaseEngine, recreated);
        applyProviderRefRuntimePorts({
          target,
          previousProviderRef: providerRef,
          nextProviderRef: recreated,
        });
        nextProviderRef = recreated;
        recreatedForResourceLimits = true;
      } else {
        const memoryLimit =
          input.memoryLimit === undefined
            ? undefined
            : (nextMemoryLimit ?? undefined);
        const cpuLimit =
          input.cpuLimit === undefined
            ? undefined
            : (nextCpuLimit ?? undefined);

        await updateTargetContainerResources({
          containerName: providerRef.containerName,
          memoryLimit,
          cpuLimit,
        });
      }
    }

    await db
      .updateTable("databaseTargets")
      .set({ providerRefJson: toProviderRefJson(nextProviderRef) })
      .where("id", "=", target.id)
      .execute();
  }

  if (nameChanged || hostnameChanged) {
    await db
      .updateTable("databaseTargets")
      .set({
        name: nextName,
        hostname: nextHostname,
      })
      .where("id", "=", target.id)
      .execute();
  }

  if (scaleToZeroToggled) {
    const currentProviderRef = parseProviderRef(
      (await getTargetById(target.id)).providerRefJson,
    );
    if (nextScaleToZeroMinutes !== null) {
      let runtimeHostPort = target.runtimeHostPort;
      let nextProviderRef = currentProviderRef;

      if (runtimeHostPort === null) {
        if (target.lifecycleStatus !== "active") {
          runtimeHostPort = await getAvailablePort(
            10000,
            20000,
            new Set([currentProviderRef.hostPort]),
          );
        }
      }

      if (target.lifecycleStatus === "active") {
        const recreated = await recreateTargetRuntime({
          database,
          target,
          providerRef: currentProviderRef,
          fixedHostPort: runtimeHostPort ?? undefined,
          excludedHostPorts: new Set([currentProviderRef.hostPort]),
          preserveCurrentHostPort: false,
        });
        await waitForTargetReady(database.engine as DatabaseEngine, recreated);
        runtimeHostPort = recreated.hostPort;
        recreated.hostPort = currentProviderRef.hostPort;
        recreated.runtimeHostPort = runtimeHostPort;
        nextProviderRef = recreated;
      } else {
        if (runtimeHostPort === null) {
          throw new Error("Scale to zero target is missing runtime host port");
        }
        nextProviderRef = {
          ...currentProviderRef,
          runtimeHostPort,
        };
      }

      await db
        .updateTable("databaseTargets")
        .set({
          providerRefJson: toProviderRefJson(nextProviderRef),
          runtimeHostPort,
          scaleToZeroMinutes: nextScaleToZeroMinutes,
          lastActivityAt: Date.now(),
        })
        .where("id", "=", target.id)
        .execute();

      await ensureTargetGateway(target.id);
    } else {
      await stopDatabaseTargetGateway(target.id);
      clearTargetActivityWrite(target.id);

      let nextProviderRef = currentProviderRef;
      if (target.lifecycleStatus === "active") {
        const recreated = await recreateTargetRuntime({
          database,
          target: {
            ...target,
            runtimeHostPort: null,
          },
          providerRef: currentProviderRef,
          fixedHostPort: currentProviderRef.hostPort,
        });
        await waitForTargetReady(database.engine as DatabaseEngine, recreated);
        recreated.runtimeHostPort = undefined;
        nextProviderRef = recreated;
      } else {
        nextProviderRef = {
          ...currentProviderRef,
          runtimeHostPort: undefined,
        };
      }

      await db
        .updateTable("databaseTargets")
        .set({
          providerRefJson: toProviderRefJson(nextProviderRef),
          runtimeHostPort: null,
          scaleToZeroMinutes: null,
        })
        .where("id", "=", target.id)
        .execute();

      // Nothing would wake a sleeping target any more (its proxy and gateway
      // go away), so turning scale to zero off brings it back up.
      if (
        target.lifecycleStatus !== "active" &&
        target.stoppedReason === "idle"
      ) {
        await startDatabaseTargetUnlocked({
          databaseId: database.id,
          targetId: target.id,
        });
      }
    }
  }

  if (
    nextTtlValue !== target.ttlValue ||
    nextTtlUnit !== target.ttlUnit ||
    nextScaleToZeroMinutes !== target.scaleToZeroMinutes
  ) {
    await db
      .updateTable("databaseTargets")
      .set({
        ttlValue: nextTtlValue,
        ttlUnit: nextTtlUnit,
        scaleToZeroMinutes: nextScaleToZeroMinutes,
      })
      .where("id", "=", target.id)
      .execute();
  }

  if (
    database.engine === "postgres" &&
    (nameChanged ||
      hostnameChanged ||
      scaleToZeroToggled ||
      recreatedForResourceLimits)
  ) {
    await reconnectPostgresDatabaseNetwork(database);
  }

  return getDatabaseTargetRuntime(target.id);
}

export async function deleteDatabaseTargetById(
  targetId: string,
): Promise<void> {
  const target = await getTargetById(targetId);
  await deleteDatabaseTarget({
    databaseId: target.databaseId,
    targetId: target.id,
  });
}

export async function resolveRuntimeConnection(input: {
  databaseId: string;
  targetId: string;
}): Promise<RuntimeConnection> {
  const connection = await getDatabaseTargetConnectionInfo(input);
  return {
    hostPort: connection.hostPort,
    username: connection.username,
    password: connection.password,
    database: connection.database,
    ssl: connection.ssl,
  };
}

export async function getDatabaseTargetConnectionInfo(input: {
  databaseId: string;
  targetId: string;
}): Promise<DatabaseTargetConnectionInfo> {
  const { database, target } = await resolveDatabaseWithTargetById(
    input.databaseId,
    input.targetId,
  );
  const providerRef = parseProviderRef(target.providerRefJson);
  return {
    databaseId: database.id,
    targetId: target.id,
    internalHost: getDatabaseTargetInternalHost({
      engine: database.engine as DatabaseEngine,
      databaseName: database.name,
      targetHostname: target.hostname,
    }),
    hostPort: providerRef.hostPort,
    username: providerRef.username,
    password: providerRef.password,
    database: providerRef.database,
    ssl: providerRef.ssl,
  };
}

export async function resolveContainerName(input: {
  databaseId: string;
  targetId: string;
}): Promise<string> {
  const { target } = await resolveDatabaseWithTargetById(
    input.databaseId,
    input.targetId,
  );
  return parseProviderRef(target.providerRefJson).containerName;
}

export async function listDatabasesByProject(projectId: string) {
  const databases = await db
    .selectFrom("databases")
    .selectAll()
    .where("projectId", "=", projectId)
    .orderBy("createdAt", "asc")
    .execute();

  return databases.map(normalizeDatabase);
}

async function getLatestDatabaseTargetDeployments(targetIds: string[]) {
  const uniqueIds = [...new Set(targetIds)];
  if (uniqueIds.length === 0) {
    return [];
  }

  if (uniqueIds.length === 1) {
    const row = await db
      .selectFrom("databaseTargetDeployments")
      .select(["targetId", "status", "createdAt"])
      .where("targetId", "=", uniqueIds[0])
      .orderBy("createdAt", "desc")
      .orderBy(sql`rowid`, "desc")
      .limit(1)
      .executeTakeFirst();

    return row ? [row] : [];
  }

  return db
    .selectFrom("databaseTargetDeployments")
    .select(["targetId", "status", "createdAt"])
    .where(
      sql<number>`database_target_deployments.rowid`,
      "in",
      db
        .selectFrom("databaseTargets")
        .select(
          sql<number | null>`(
            select d2.rowid
            from database_target_deployments d2
            where d2.target_id = database_targets.id
            order by d2.created_at desc, d2.rowid desc
            limit 1
          )`.as("latestRowid"),
        )
        .where("databaseTargets.id", "in", uniqueIds),
    )
    .execute();
}

async function attachDatabaseRuntimeStates(
  databases: Selectable<Databases>[],
): Promise<DatabaseWithRuntimeState[]> {
  if (databases.length === 0) {
    return [];
  }

  const databaseIds = databases.map(function getDatabaseId(database) {
    return database.id;
  });

  const mainTargets = await db
    .selectFrom("databaseTargets")
    .select(["id", "databaseId", "lifecycleStatus"])
    .where("databaseId", "in", databaseIds)
    .where("name", "=", "main")
    .execute();

  const mainTargetIds = mainTargets.map(function getTargetId(target) {
    return target.id;
  });

  const latestDeployments =
    await getLatestDatabaseTargetDeployments(mainTargetIds);

  const mainTargetByDatabaseId = new Map(
    mainTargets.map(function getEntry(target) {
      return [target.databaseId, target] as const;
    }),
  );
  const latestDeploymentByTargetId = new Map(
    latestDeployments.map(function getEntry(deployment) {
      return [deployment.targetId, deployment] as const;
    }),
  );

  return databases.map(function mapDatabase(database) {
    const mainTarget = mainTargetByDatabaseId.get(database.id) ?? null;
    const latestDeployment = mainTarget
      ? (latestDeploymentByTargetId.get(mainTarget.id) ?? null)
      : null;
    const runtimeState = getDatabaseRuntimeState({
      mainTarget,
      latestDeployment,
    });

    return {
      ...database,
      runtimeStatus: runtimeState.runtimeStatus,
      attentionStatus: runtimeState.attentionStatus,
    };
  });
}

export async function listDatabasesWithRuntimeByProject(
  projectId: string,
): Promise<DatabaseWithRuntimeState[]> {
  const databases = await listDatabasesByProject(projectId);
  return attachDatabaseRuntimeStates(databases);
}

export async function listDatabasesWithRuntimeByProjects(
  projectIds: string[],
): Promise<Map<string, DatabaseWithRuntimeState[]>> {
  const uniqueProjectIds = [...new Set(projectIds)];
  const byProject = new Map<string, DatabaseWithRuntimeState[]>();
  for (const projectId of uniqueProjectIds) {
    byProject.set(projectId, []);
  }

  if (uniqueProjectIds.length === 0) {
    return byProject;
  }

  const rows = await db
    .selectFrom("databases")
    .selectAll()
    .where("projectId", "in", uniqueProjectIds)
    .orderBy("createdAt", "asc")
    .execute();

  const withRuntime = await attachDatabaseRuntimeStates(
    rows.map(normalizeDatabase),
  );
  for (const database of withRuntime) {
    byProject.get(database.projectId)?.push(database);
  }

  return byProject;
}

export async function listDatabaseTargets(databaseId: string) {
  return db
    .selectFrom("databaseTargets")
    .selectAll()
    .where("databaseId", "=", databaseId)
    .orderBy("createdAt", "asc")
    .execute();
}

export async function getDatabase(databaseId: string) {
  return getDatabaseById(databaseId);
}
