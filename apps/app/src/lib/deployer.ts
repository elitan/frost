import { exec } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { type Selectable, sql } from "kysely";
import { getSetting } from "./auth";
import { envVarListToRecord, selectBuildTimeEnvVars } from "./build-env";
import { emitBuildLogChunk } from "./build-log-stream";
import { buildContainerCommandOptions } from "./container-command";
import { decrypt } from "./crypto";
import { db } from "./db";
import type { Environments, Projects, Registries, Services } from "./db-types";
import {
  getDemoModeBlockedMessage,
  getDemoResourceLimitError,
  isDemoMode,
} from "./demo-mode";
import { stopDeploymentContainers } from "./deployment-runtime";
import {
  type DeploymentTransitionFields,
  transitionDeploymentStatus,
} from "./deployment-status";
import {
  ACTIVE_DEPLOYMENT_STATUSES,
  type DeploymentStatus,
  IN_PROGRESS_DEPLOYMENT_STATUSES,
  type InProgressDeploymentStatus,
  isInProgressDeploymentStatus,
} from "./deployment-statuses";
import {
  createRemainingDeployTimeoutMsGetter,
  getDeployTimeoutError,
  getDeployTimeoutMs,
} from "./deployment-timeout";
import {
  type BuildResult,
  buildImage,
  createNetwork,
  dockerLogin,
  type ExtraPortMapping,
  type FileMount,
  getAvailablePort,
  getContainerStatus,
  getRegistryUrl,
  gracefulStopContainer,
  imageExists,
  isContainerNameConflictError,
  isPortConflictError,
  isTransientContainerStartError,
  type PortBinding,
  pullImage,
  type RunContainerOptions,
  runContainer,
  stopContainer,
  type VolumeMount,
  waitForHealthy,
} from "./docker";
import { syncCaddyConfig as syncCaddyConfigDefault } from "./domains";
import { loadFrostConfig, mergeConfigWithService } from "./frost-config";
import { prepareGarageRuntime } from "./garage-runtime";
import {
  createCommitStatus,
  generateInstallationToken,
  hasGitHubApp,
  injectTokenIntoUrl,
  isGitHubRepo,
} from "./github";
import { serializeReplicaPortMappings } from "./host-ports";
import { detectIcon, detectIconFromImage } from "./icon-detector";
import { newDeploymentClaimId, newDeploymentId, newReplicaId } from "./id";
import {
  parseEnvVarList,
  resolveDeploymentEnvVarList,
} from "./preview-env-vars";
import { runCommand } from "./process-runner";
import {
  setDeploymentReplicasStatus,
  setReplicaStatus,
} from "./replica-status";
import { stopServiceActivator } from "./service-activator";
import {
  decideServicePortBinding,
  describeServicePortBinding,
} from "./service-port-binding";
import {
  getServiceExtraContainerPorts,
  hasServicePublicPorts,
  type PublicPortInput,
  reconcileServicePublicPorts,
  syncServicePublicPortsFromConfig,
  validateServicePublicPortsFromConfig,
} from "./service-public-ports";
import { USER_FACING_SERVICE_TYPES } from "./service-visibility";
import { shellEscape } from "./shell-escape";
import { slugify } from "./slugify";
import { preparePostgresSSLAssets } from "./ssl";
import type { EnvVar } from "./types";
import { buildVolumeName, createVolume } from "./volumes";
import { updateEnvironmentPRComment } from "./webhook";

const execAsync = promisify(exec);

const REPOS_PATH = join(process.cwd(), "repos");

if (!existsSync(REPOS_PATH)) {
  mkdirSync(REPOS_PATH, { recursive: true });
}

const serviceDeploymentLocks = new Map<string, Promise<void>>();

let syncCaddyConfigFn = syncCaddyConfigDefault;

// "running" is allowed: a previous deployment can still be draining (and
// marked running) right after a newer one went live. Only the service's
// current deployment is off-limits, checked separately.
const ROLLBACK_SOURCE_DEPLOYMENT_STATUSES: DeploymentStatus[] = [
  ...IN_PROGRESS_DEPLOYMENT_STATUSES,
  "running",
  "failed",
  "stopped",
  "cancelled",
];

interface DeploymentClaim {
  serviceId: string;
  deploymentId: string;
  claimToken: string;
}

export function setSyncCaddyConfigForTests(
  syncFn: typeof syncCaddyConfigDefault,
): void {
  syncCaddyConfigFn = syncFn;
}

export function resetSyncCaddyConfigForTests(): void {
  syncCaddyConfigFn = syncCaddyConfigDefault;
}

export async function withServiceDeploymentLock<T>(
  serviceId: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = serviceDeploymentLocks.get(serviceId) ?? Promise.resolve();
  let release = function noop(): void {};
  const current = new Promise<void>(function onCreate(resolve) {
    release = function releaseCurrent(): void {
      resolve();
    };
  });
  const chain = previous.then(function onPreviousDone() {
    return current;
  });
  serviceDeploymentLocks.set(serviceId, chain);
  await previous;

  try {
    return await task();
  } finally {
    release();
    if (serviceDeploymentLocks.get(serviceId) === chain) {
      serviceDeploymentLocks.delete(serviceId);
    }
  }
}

async function claimServiceDeployment(
  serviceId: string,
  deploymentId: string,
): Promise<DeploymentClaim> {
  const claimToken = newDeploymentClaimId();
  const claimedAt = Date.now();

  await db
    .insertInto("deploymentLocks")
    .values({
      serviceId,
      deploymentId,
      claimToken,
      claimedAt,
    })
    .onConflict(function onConflict(oc) {
      return oc.column("serviceId").doUpdateSet({
        deploymentId,
        claimToken,
        claimedAt,
      });
    })
    .execute();

  return { serviceId, deploymentId, claimToken };
}

async function hasServiceDeploymentClaim(
  claim: DeploymentClaim,
): Promise<boolean> {
  const row = await db
    .selectFrom("deploymentLocks")
    .select("serviceId")
    .where("serviceId", "=", claim.serviceId)
    .where("deploymentId", "=", claim.deploymentId)
    .where("claimToken", "=", claim.claimToken)
    .executeTakeFirst();

  return Boolean(row);
}

async function releaseServiceDeploymentClaim(
  claim: DeploymentClaim,
): Promise<void> {
  await db
    .deleteFrom("deploymentLocks")
    .where("serviceId", "=", claim.serviceId)
    .where("deploymentId", "=", claim.deploymentId)
    .where("claimToken", "=", claim.claimToken)
    .execute();
}

const FAILABLE_DEPLOYMENT_STATUSES: DeploymentStatus[] = [
  ...IN_PROGRESS_DEPLOYMENT_STATUSES,
  "running",
];

/** Advances an in-progress deployment; no-op once it was cancelled/failed. */
async function advanceDeploymentStatus(
  id: string,
  status: Exclude<InProgressDeploymentStatus, "pending">,
): Promise<boolean> {
  return transitionDeploymentStatus(
    id,
    IN_PROGRESS_DEPLOYMENT_STATUSES,
    status,
  );
}

async function failDeployment(
  id: string,
  fields: DeploymentTransitionFields,
): Promise<boolean> {
  return transitionDeploymentStatus(
    id,
    FAILABLE_DEPLOYMENT_STATUSES,
    "failed",
    fields,
  );
}

async function markDeploymentRunningAndSetCurrentServiceDeployment(
  deploymentId: string,
  serviceId: string,
  containerId: string,
  hostPort: number,
  claim: DeploymentClaim,
): Promise<boolean> {
  const finishedAt = Date.now();
  return db.transaction().execute(async (trx) => {
    const transitioned = await transitionDeploymentStatus(
      deploymentId,
      IN_PROGRESS_DEPLOYMENT_STATUSES,
      "running",
      { containerId, hostPort, finishedAt },
      { executor: trx, requireClaim: claim },
    );
    if (!transitioned) {
      return false;
    }

    // A new live deployment is awake; idle time restarts from now.
    await trx
      .updateTable("services")
      .set({
        currentDeploymentId: deploymentId,
        sleepingSince: null,
        lastActivityAt: finishedAt,
      })
      .where("id", "=", serviceId)
      .execute();
    return true;
  });
}

async function markDeploymentFailedAndRestoreCurrentServiceDeployment(
  deploymentId: string,
  serviceId: string,
  previousDeploymentId: string | null,
  errorMessage: string,
): Promise<void> {
  await stopDeploymentContainers(deploymentId);
  await setDeploymentReplicasStatus(deploymentId, "failed");

  const finishedAt = Date.now();
  await db.transaction().execute(async function onFail(trx) {
    await transitionDeploymentStatus(
      deploymentId,
      FAILABLE_DEPLOYMENT_STATUSES,
      "failed",
      { errorMessage, finishedAt, rollbackEligible: false },
      { executor: trx },
    );

    await trx
      .updateTable("services")
      .set({ currentDeploymentId: previousDeploymentId })
      .where("id", "=", serviceId)
      .where("currentDeploymentId", "=", deploymentId)
      .execute();
  });

  try {
    await syncCaddyConfigFn();
  } catch (err) {
    console.warn("Failed to re-sync Caddy after restoring deployment:", err);
  }
  try {
    await reconcileServicePublicPorts(serviceId, { listenRetries: 1 });
  } catch (err) {
    console.warn(
      "Failed to re-sync public ports after restoring deployment:",
      err,
    );
  }
}

async function appendLog(
  id: string,
  log: string,
  options?: { emit?: boolean },
) {
  if (!log) return;
  await db
    .updateTable("deployments")
    .set({ buildLog: sql<string>`coalesce(build_log, '') || ${log}` })
    .where("id", "=", id)
    .execute();
  if (options?.emit !== false) {
    emitBuildLogChunk(id, log);
  }
}

function createLogChunkAppender(deploymentId: string): {
  append: (chunk: string) => void;
  flush: () => Promise<void>;
} {
  let queue = Promise.resolve();
  let queueError: Error | null = null;

  function append(chunk: string): void {
    if (!chunk || queueError) return;
    emitBuildLogChunk(deploymentId, chunk);
    queue = queue
      .then(function writeChunk() {
        return appendLog(deploymentId, chunk, { emit: false });
      })
      .catch(function onQueueError(err) {
        queueError =
          err instanceof Error
            ? err
            : new Error(String(err ?? "Unknown error"));
      });
  }

  async function flush(): Promise<void> {
    await queue;
    if (queueError) {
      throw queueError;
    }
  }

  return { append, flush };
}

function redactGitCredentials(text: string, token?: string | null): string {
  let redacted = text;
  if (token) {
    redacted = redacted.split(token).join("[REDACTED]");
  }
  return redacted.replace(/(x-access-token:)[^@\s]+(@)/gi, "$1[REDACTED]$2");
}

interface RepoConfigResult {
  service: Selectable<Services>;
  desiredPublicPorts?: PublicPortInput[];
}

export function parseImageTag(imageName: string): string {
  const withoutDigest = imageName.split("@")[0] ?? imageName;
  const lastSlash = withoutDigest.lastIndexOf("/");
  const lastColon = withoutDigest.lastIndexOf(":");
  if (lastColon > lastSlash) {
    return withoutDigest.slice(lastColon + 1) || "latest";
  }
  return "latest";
}

async function getEffectiveServiceFromRepoConfig(
  deploymentId: string,
  service: Selectable<Services>,
  repoPath: string,
  isPreview: boolean = false,
): Promise<RepoConfigResult> {
  const frostConfigResult = loadFrostConfig(
    repoPath,
    service.frostFilePath ?? "frost.yaml",
  );

  if (frostConfigResult.error) {
    throw new Error(`frost.yaml: ${frostConfigResult.error}`);
  }

  if (frostConfigResult.config) {
    await appendLog(deploymentId, `Using ${frostConfigResult.filename}\n`);
    const merged = mergeConfigWithService(service, frostConfigResult.config);
    if (isDemoMode()) {
      const demoLimitError = getDemoResourceLimitError({
        cpuLimit: merged.cpuLimit,
        memoryLimit: merged.memoryLimit,
        replicaCount: merged.replicaCount,
      });
      if (demoLimitError) {
        throw new Error(`frost.yaml: ${demoLimitError}`);
      }
      if (
        frostConfigResult.config.public_ports &&
        frostConfigResult.config.public_ports.length > 0 &&
        !isPreview
      ) {
        throw new Error(
          `frost.yaml: ${getDemoModeBlockedMessage("public TCP ports")}`,
        );
      }
    }
    let desiredPublicPorts: PublicPortInput[] | undefined;
    if (frostConfigResult.config.public_ports && !isPreview) {
      desiredPublicPorts = frostConfigResult.config.public_ports.map((p) => ({
        hostPort: p.host_port,
        containerPort: p.container_port,
        proxyProtocol: p.proxy_protocol ?? "off",
      }));
      await validateServicePublicPortsFromConfig(
        service.id,
        desiredPublicPorts,
      );
    }
    return { service: merged, desiredPublicPorts };
  }

  return { service };
}

async function getEffectiveServiceForRollback(
  deploymentId: string,
  service: Selectable<Services>,
  branch: string | null | undefined,
  timeoutMs: number,
  isPreview: boolean = false,
): Promise<RepoConfigResult> {
  if (service.deployType !== "repo" || !service.repoUrl || !branch) {
    return { service };
  }

  const repoPath = join(REPOS_PATH, `${deploymentId}-rollback`);
  if (existsSync(repoPath)) {
    rmSync(repoPath, { recursive: true, force: true });
  }

  let cloneUrl = service.repoUrl;
  let cloneToken: string | null = null;
  if (isGitHubRepo(service.repoUrl) && (await hasGitHubApp())) {
    try {
      cloneToken = await generateInstallationToken(service.repoUrl);
      cloneUrl = injectTokenIntoUrl(service.repoUrl, cloneToken);
    } catch (err: any) {
      await appendLog(
        deploymentId,
        `Warning: GitHub App auth failed (${err.message}), trying without auth\n`,
      );
    }
  }

  try {
    const cloneResult = await runCommand({
      command: "git",
      args: [
        "clone",
        "--depth",
        "1",
        "--branch",
        branch,
        "--",
        cloneUrl,
        repoPath,
      ],
      env: GIT_ENV,
      timeoutMs: Math.max(1, Math.min(ROLLBACK_CLONE_TIMEOUT_MS, timeoutMs)),
    });
    if (cloneResult.code !== 0 || cloneResult.timedOut) {
      throw new Error(
        cloneResult.timedOut
          ? "git clone timed out"
          : redactGitCredentials(
              cloneResult.error ||
                `git clone exited with code ${cloneResult.code}`,
              cloneToken,
            ),
      );
    }
    if (cloneUrl !== service.repoUrl) {
      await stripCloneCredentials(repoPath, service.repoUrl);
    }
    return await getEffectiveServiceFromRepoConfig(
      deploymentId,
      service,
      repoPath,
      isPreview,
    );
  } finally {
    if (existsSync(repoPath)) {
      rmSync(repoPath, { recursive: true, force: true });
    }
  }
}

async function isDeploymentCancelled(
  deploymentId: string,
  claim?: DeploymentClaim,
): Promise<boolean> {
  const deployment = await db
    .selectFrom("deployments")
    .select("status")
    .where("id", "=", deploymentId)
    .executeTakeFirst();

  if (!deployment) {
    return true;
  }

  if (
    deployment.status === "cancelled" ||
    deployment.status === "failed" ||
    deployment.status === "stopped"
  ) {
    return true;
  }

  if (claim && isInProgressDeploymentStatus(deployment.status)) {
    return !(await hasServiceDeploymentClaim(claim));
  }

  return false;
}

function sanitizeDockerName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9.-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export function buildServiceImageName(
  serviceId: string,
  commitSha: string,
): string {
  return `${sanitizeDockerName(`frost-${serviceId}`)}:${commitSha}`;
}

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
};

const ROLLBACK_CLONE_TIMEOUT_MS = 2 * 60 * 1000;

function removeClonedRepo(repoPath: string): void {
  try {
    rmSync(repoPath, { recursive: true, force: true });
  } catch (err) {
    console.warn(`Failed to remove cloned repo ${repoPath}:`, err);
  }
}

export function writeEnvFileSafely(repoPath: string, content: string): void {
  const envPath = join(repoPath, ".env");
  rmSync(envPath, { recursive: true, force: true });
  writeFileSync(envPath, content, { flag: "wx" });
}

async function stripCloneCredentials(
  repoPath: string,
  repoUrl: string,
): Promise<void> {
  const result = await runCommand({
    command: "git",
    args: ["-C", repoPath, "remote", "set-url", "origin", repoUrl],
    env: GIT_ENV,
    timeoutMs: 30_000,
  });
  if (result.code !== 0) {
    throw new Error(
      `Failed to remove credentials from cloned repo: ${result.error || result.output}`,
    );
  }
}

function isSafeEnvFileKey(key: string): boolean {
  return key.trim().length > 0 && !/[\r\n=]/.test(key);
}

function formatEnvFileLine(envVar: EnvVar): string {
  const key = envVar.key.trim();
  if (!isSafeEnvFileKey(key)) {
    throw new Error(`Invalid environment variable key: ${envVar.key}`);
  }
  return `${key}=${JSON.stringify(envVar.value)}`;
}

export function formatEnvFileContent(envVarsList: EnvVar[]): string {
  return envVarsList
    .map(function mapEnvVar(envVar) {
      return formatEnvFileLine(envVar);
    })
    .join("\n");
}

const MAX_PORT_ATTEMPTS = 10;

function getUpdatedRowCount(result: unknown): number {
  if (!result || typeof result !== "object") return 0;
  const value = (result as { numUpdatedRows?: number | bigint }).numUpdatedRows;
  return Number(value ?? 0);
}

async function tryReserveReplicaPort(
  replicaId: string,
  hostPort: number,
): Promise<boolean> {
  const result = await db
    .updateTable("replicas")
    .set({ hostPort })
    .where("id", "=", replicaId)
    .where("status", "=", "pending")
    .where((eb) =>
      eb.or([eb("hostPort", "is", null), eb("hostPort", "=", hostPort)]),
    )
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("replicas as activeReplicas")
            .innerJoin(
              "deployments as replicaDeployments",
              "replicaDeployments.id",
              "activeReplicas.deploymentId",
            )
            .select("activeReplicas.id")
            .where("activeReplicas.id", "!=", replicaId)
            .where("activeReplicas.hostPort", "=", hostPort)
            .where("activeReplicas.status", "in", ["pending", "running"])
            .where(
              "replicaDeployments.status",
              "in",
              ACTIVE_DEPLOYMENT_STATUSES,
            ),
        ),
      ),
    )
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("deployments as activeDeployments")
            .select("activeDeployments.id")
            .where("activeDeployments.hostPort", "=", hostPort)
            .where(
              "activeDeployments.status",
              "in",
              ACTIVE_DEPLOYMENT_STATUSES,
            ),
        ),
      ),
    )
    .executeTakeFirst();

  return getUpdatedRowCount(result) > 0;
}

async function releaseReplicaPortReservation(
  replicaId: string,
  hostPort: number,
): Promise<void> {
  await db
    .updateTable("replicas")
    .set({ hostPort: null })
    .where("id", "=", replicaId)
    .where("status", "=", "pending")
    .where("hostPort", "=", hostPort)
    .execute();
}

/**
 * Loopback-only when Caddy serves the service through a domain; otherwise the
 * raw <server-ip>:<host-port> is how users reach it, so publish publicly.
 * See decideServicePortBinding. Logs the decision to the build log.
 */
async function getServicePortBinding(
  deploymentId: string,
  service: Pick<Selectable<Services>, "id" | "serviceType">,
): Promise<PortBinding> {
  const domains = await db
    .selectFrom("domains")
    .select(["type", "dnsVerified", "isSystem"])
    .where("serviceId", "=", service.id)
    .execute();
  const objectStorage =
    service.serviceType === "object-storage"
      ? await db
          .selectFrom("objectStorages")
          .select("externalEndpoint")
          .where("runtimeServiceId", "=", service.id)
          .executeTakeFirst()
      : undefined;

  const hasPublicTcpPorts = await hasServicePublicPorts(service.id);

  const binding = decideServicePortBinding({
    serviceType: service.serviceType,
    domains,
    hasPublicTcpPorts,
    objectStorage: objectStorage
      ? { hasExternalEndpoint: Boolean(objectStorage.externalEndpoint) }
      : null,
  });
  await appendLog(deploymentId, describeServicePortBinding(binding));
  return binding;
}

async function runContainerWithPortRetry(
  replicaId: string,
  options: Omit<RunContainerOptions, "hostPort" | "extraPorts">,
  extraContainerPorts: number[] = [],
  onRetry?: (input: {
    port: number;
    attempt: number;
    reason: "port-conflict" | "name-conflict" | "transient";
  }) => Promise<void>,
): Promise<{
  containerId: string;
  hostPort: number;
  portMappings: Record<number, number>;
}> {
  const triedPorts = new Set<number>();

  for (let attempt = 0; attempt < MAX_PORT_ATTEMPTS; attempt++) {
    const hostPort = await getAvailablePort(10000, 20000, triedPorts);
    triedPorts.add(hostPort);

    const reserved = await tryReserveReplicaPort(replicaId, hostPort);
    if (!reserved) {
      continue;
    }

    const extraPorts: ExtraPortMapping[] = [];
    const portMappings: Record<number, number> = {};
    for (const containerPort of extraContainerPorts) {
      const ephemeralHostPort = await getAvailablePort(
        10000,
        20000,
        triedPorts,
      );
      triedPorts.add(ephemeralHostPort);
      extraPorts.push({
        hostPort: ephemeralHostPort,
        containerPort,
        portBinding: "loopback",
      });
      portMappings[containerPort] = ephemeralHostPort;
    }

    const result = await runContainer({
      ...options,
      hostPort,
      extraPorts: extraPorts.length > 0 ? extraPorts : undefined,
    });

    if (result.success) {
      return { containerId: result.containerId, hostPort, portMappings };
    }

    await releaseReplicaPortReservation(replicaId, hostPort);

    const error = result.error || "";
    const isPortConflict = isPortConflictError(error);
    const isNameConflict = isContainerNameConflictError(error);
    const isTransient = isTransientContainerStartError(error);
    const isRetryable = isPortConflict || isNameConflict || isTransient;

    if (!isRetryable) {
      throw new Error(error || "Failed to start container");
    }

    // Clean up any Created/stopped container left behind by a port or name
    // conflict before retrying with the same container name.
    await stopContainer(options.name);

    if (onRetry) {
      const reason = isPortConflict
        ? "port-conflict"
        : isNameConflict
          ? "name-conflict"
          : "transient";
      await onRetry({
        port: hostPort,
        attempt: attempt + 1,
        reason,
      });
    }
  }

  throw new Error(
    `Failed to allocate port after ${MAX_PORT_ATTEMPTS} attempts`,
  );
}

function detectRegistryFromImage(imageUrl: string): string | null {
  if (imageUrl.startsWith("ghcr.io/")) return "ghcr";
  if (imageUrl.startsWith("docker.io/") || !imageUrl.includes("/"))
    return "dockerhub";
  const match = imageUrl.match(/^([^/]+)\//);
  return match ? match[1] : null;
}

async function getRegistryForPull(
  service: Selectable<Services>,
): Promise<Selectable<Registries> | null> {
  if (service.registryId) {
    const registry = await db
      .selectFrom("registries")
      .selectAll()
      .where("id", "=", service.registryId)
      .executeTakeFirst();
    if (registry) return registry;
  }

  if (service.imageUrl) {
    const detected = detectRegistryFromImage(service.imageUrl);
    if (detected) {
      const registry = await db
        .selectFrom("registries")
        .selectAll()
        .where((eb) =>
          eb.or([eb("type", "=", detected), eb("url", "=", detected)]),
        )
        .executeTakeFirst();
      if (registry) return registry;
    }
  }

  return null;
}

function buildFrostEnvVars(
  deploymentId: string,
  service: Selectable<Services>,
  project: Selectable<Projects>,
  gitInfo?: { commitSha: string; branch: string },
): Record<string, string> {
  const vars: Record<string, string> = {
    FROST: "1",
    FROST_SERVICE_NAME: service.name,
    FROST_SERVICE_ID: service.id,
    FROST_PROJECT_NAME: project.name,
    FROST_PROJECT_ID: project.id,
    FROST_DEPLOYMENT_ID: deploymentId,
    FROST_INTERNAL_HOSTNAME: service.hostname ?? service.name,
  };
  if (gitInfo) {
    vars.FROST_GIT_COMMIT_SHA = gitInfo.commitSha;
    vars.FROST_GIT_BRANCH = gitInfo.branch;
  }
  return vars;
}

async function cancelActiveDeployments(
  serviceId: string,
  excludeDeploymentId?: string,
): Promise<void> {
  let query = db
    .selectFrom("deployments")
    .select("id")
    .where("serviceId", "=", serviceId)
    .where("status", "in", IN_PROGRESS_DEPLOYMENT_STATUSES);

  if (excludeDeploymentId) {
    query = query.where("id", "!=", excludeDeploymentId);
  }

  const activeDeployments = await query.execute();

  for (const dep of activeDeployments) {
    await stopDeploymentContainers(dep.id);
    await db
      .updateTable("replicas")
      .set({ status: "stopped" })
      .where("deploymentId", "=", dep.id)
      .execute();
    await transitionDeploymentStatus(
      dep.id,
      IN_PROGRESS_DEPLOYMENT_STATUSES,
      "cancelled",
      { finishedAt: Date.now() },
    );
    await db
      .deleteFrom("deploymentLocks")
      .where("deploymentId", "=", dep.id)
      .execute();
  }
}

async function cleanupCancelledDeployment(deploymentId: string): Promise<void> {
  await stopDeploymentContainers(deploymentId);
  await db
    .updateTable("replicas")
    .set({ status: "stopped" })
    .where("deploymentId", "=", deploymentId)
    .execute();
}

interface StartedReplica {
  id: string;
  containerId: string;
  hostPort: number;
  index: number;
}

interface StartReplicasOptions {
  deploymentId: string;
  replicaCount: number;
  containerName: string;
  imageName: string;
  containerPort?: number;
  portBinding: PortBinding;
  extraContainerPorts?: number[];
  runtimeEnvVars: Record<string, string>;
  networkName: string;
  internalHostname: string;
  baseLabels: Record<string, string>;
  volumes?: VolumeMount[];
  fileMounts?: FileMount[];
  entrypoint?: string;
  command?: string[];
  memoryLimit?: string;
  cpuLimit?: number;
  shutdownTimeout?: number;
  getRemainingTimeoutMs: () => number;
}

async function startReplicas(
  opts: StartReplicasOptions,
): Promise<StartedReplica[]> {
  await db
    .deleteFrom("replicas")
    .where("deploymentId", "=", opts.deploymentId)
    .execute();

  for (let i = 0; i < opts.replicaCount; i++) {
    await db
      .insertInto("replicas")
      .values({
        id: newReplicaId(),
        deploymentId: opts.deploymentId,
        replicaIndex: i,
        containerId: null,
        hostPort: null,
        status: "pending",
      })
      .execute();
  }

  const replicaRows = await db
    .selectFrom("replicas")
    .selectAll()
    .where("deploymentId", "=", opts.deploymentId)
    .orderBy("replicaIndex", "asc")
    .execute();

  const startedReplicas: StartedReplica[] = [];

  try {
    for (const replica of replicaRows) {
      const replicaContainerName =
        opts.replicaCount > 1
          ? sanitizeDockerName(`${opts.containerName}-${replica.replicaIndex}`)
          : opts.containerName;

      const replicaEnvVars =
        opts.replicaCount > 1
          ? {
              ...opts.runtimeEnvVars,
              FROST_REPLICA_INDEX: String(replica.replicaIndex),
            }
          : opts.runtimeEnvVars;

      const {
        containerId: cId,
        hostPort: hPort,
        portMappings,
      } = await runContainerWithPortRetry(
        replica.id,
        {
          imageName: opts.imageName,
          containerPort: opts.containerPort,
          portBinding: opts.portBinding,
          name: replicaContainerName,
          envVars: replicaEnvVars,
          network: opts.networkName,
          hostname: opts.internalHostname,
          networkAlias: `${opts.internalHostname}.frost.internal`,
          labels: {
            ...opts.baseLabels,
            "frost.deployment.id": opts.deploymentId,
            "frost.replica.index": String(replica.replicaIndex),
          },
          volumes: opts.volumes,
          fileMounts: opts.fileMounts,
          entrypoint: opts.entrypoint,
          command: opts.command,
          memoryLimit: opts.memoryLimit,
          cpuLimit: opts.cpuLimit,
          shutdownTimeout: opts.shutdownTimeout,
          timeoutMs: opts.getRemainingTimeoutMs(),
        },
        opts.extraContainerPorts ?? [],
        async ({ port, attempt, reason }) => {
          if (reason === "port-conflict") {
            await appendLog(
              opts.deploymentId,
              `Port ${port} conflict, retrying (attempt ${attempt}/${MAX_PORT_ATTEMPTS})...\n`,
            );
            return;
          }

          if (reason === "name-conflict") {
            await appendLog(
              opts.deploymentId,
              `Container name conflict, retrying (attempt ${attempt}/${MAX_PORT_ATTEMPTS})...\n`,
            );
            return;
          }

          await appendLog(
            opts.deploymentId,
            `Transient docker start error, retrying (attempt ${attempt}/${MAX_PORT_ATTEMPTS})...\n`,
          );
        },
      );

      startedReplicas.push({
        id: replica.id,
        containerId: cId,
        hostPort: hPort,
        index: replica.replicaIndex,
      });

      await db
        .updateTable("replicas")
        .set({
          containerId: cId,
          hostPort: hPort,
          portMappings: serializeReplicaPortMappings(portMappings),
          status: "running",
        })
        .where("id", "=", replica.id)
        .execute();

      if (opts.replicaCount > 1) {
        await appendLog(
          opts.deploymentId,
          `Replica ${replica.replicaIndex} started: ${cId.substring(0, 12)} on port ${hPort}\n`,
        );
      } else {
        await appendLog(
          opts.deploymentId,
          `Container started: ${cId.substring(0, 12)}\n`,
        );
      }
    }
  } catch (err) {
    for (const r of startedReplicas) {
      await stopContainer(r.containerId);
      await setReplicaStatus(r.id, "failed");
    }
    throw err;
  }

  return startedReplicas;
}

async function healthCheckReplicas(
  deploymentId: string,
  replicas: StartedReplica[],
  replicaCount: number,
  healthCheckPath: string | null,
  healthCheckTimeout: number | null,
  getRemainingTimeoutMs: () => number,
): Promise<void> {
  const healthCheckType = healthCheckPath ? `HTTP ${healthCheckPath}` : "TCP";
  const configuredTimeoutSeconds = healthCheckTimeout ?? 60;
  const timeoutSeconds = Math.max(
    1,
    Math.min(
      configuredTimeoutSeconds,
      Math.floor(getRemainingTimeoutMs() / 1000),
    ),
  );

  if (replicaCount > 1) {
    await appendLog(
      deploymentId,
      `Health check (${healthCheckType}) on ${replicaCount} replicas...\n`,
    );
  } else {
    await appendLog(
      deploymentId,
      `Health check (${healthCheckType}) on port ${replicas[0].hostPort}...\n`,
    );
  }

  const healthResults = await Promise.all(
    replicas.map(async (r) => {
      const isHealthy = await waitForHealthy({
        containerId: r.containerId,
        port: r.hostPort,
        path: healthCheckPath,
        timeoutSeconds,
      });
      return { ...r, isHealthy };
    }),
  );

  const failedReplicas = healthResults.filter((r) => !r.isHealthy);
  if (failedReplicas.length > 0) {
    for (const failed of failedReplicas) {
      const containerStatus = await getContainerStatus(failed.containerId);
      await appendLog(
        deploymentId,
        `Replica ${failed.index} status: ${containerStatus}\n`,
      );
      try {
        const logsResult = await runCommand({
          command: "docker",
          args: ["logs", "--tail", "50", failed.containerId],
          timeoutMs: 15_000,
        });
        if (logsResult.code !== 0) {
          throw new Error(logsResult.error || "docker logs failed");
        }
        const logs = logsResult.output;
        await appendLog(
          deploymentId,
          `Replica ${failed.index} logs:\n${logs}\n`,
        );
      } catch {
        await appendLog(
          deploymentId,
          `Could not get logs for replica ${failed.index}\n`,
        );
      }
    }
    if (getRemainingTimeoutMs() <= 0) {
      throw new Error(getDeployTimeoutError());
    }
    throw new Error(
      `${failedReplicas.length}/${replicaCount} replica(s) failed health check`,
    );
  }
}

async function drainPreviousDeployments(
  deploymentId: string,
  serviceId: string,
  drainTimeout: number,
  shutdownTimeout: number,
): Promise<void> {
  const isContainerLive = (status: string) =>
    status === "running" || status === "restarting" || status === "paused";

  const stopOldContainer = async (containerId: string) => {
    await gracefulStopContainer(containerId, shutdownTimeout);
    let status = await getContainerStatus(containerId);

    if (isContainerLive(status)) {
      await appendLog(
        deploymentId,
        `Graceful stop did not fully stop old container ${containerId.substring(0, 12)} (status=${status}); forcing stop...\n`,
      );
      await stopContainer(containerId);
      status = await getContainerStatus(containerId);
    }

    if (isContainerLive(status)) {
      throw new Error(
        `Failed to stop old container ${containerId.substring(0, 12)} (status=${status})`,
      );
    }
  };

  const previousDeployments = await db
    .selectFrom("deployments")
    .select(["id", "containerId"])
    .where("serviceId", "=", serviceId)
    .where("id", "!=", deploymentId)
    .where("status", "=", "running")
    .execute();

  if (previousDeployments.length === 0) return;

  // Snapshot container IDs before sleeping so a rollback that starts fresh
  // containers for `prev.id` during the drain wait is never killed.
  const previousSnapshots = await Promise.all(
    previousDeployments.map(async (prev) => {
      const oldReplicas = await db
        .selectFrom("replicas")
        .select("containerId")
        .where("deploymentId", "=", prev.id)
        .where("containerId", "is not", null)
        .execute();
      const replicaContainerIds = oldReplicas
        .map((r) => r.containerId)
        .filter((id): id is string => Boolean(id));
      return {
        id: prev.id,
        containerId: prev.containerId,
        replicaContainerIds,
      };
    }),
  );

  if (await isDeploymentCancelled(deploymentId)) return;

  if (drainTimeout > 0) {
    await appendLog(
      deploymentId,
      `Draining old container (${drainTimeout}s)...\n`,
    );
    await new Promise((r) => setTimeout(r, drainTimeout * 1000));
  }

  if (await isDeploymentCancelled(deploymentId)) return;

  await appendLog(
    deploymentId,
    `Stopping old container (SIGTERM, ${shutdownTimeout}s timeout)...\n`,
  );

  const currentService = await db
    .selectFrom("services")
    .select("currentDeploymentId")
    .where("id", "=", serviceId)
    .executeTakeFirst();

  for (const prev of previousSnapshots) {
    // A previous deployment may have been rolled back to during the drain
    // wait; its containers are then live again and must not be stopped.
    if (currentService?.currentDeploymentId === prev.id) continue;

    const currentDep = await db
      .selectFrom("deployments")
      .select(["id", "containerId"])
      .where("id", "=", prev.id)
      .where("status", "=", "running")
      .executeTakeFirst();
    if (!currentDep) continue;
    if (currentDep.containerId !== prev.containerId) continue;

    if (prev.replicaContainerIds.length > 0) {
      for (const oldContainerId of prev.replicaContainerIds) {
        await stopOldContainer(oldContainerId);
      }
      await setDeploymentReplicasStatus(prev.id, "stopped");
    } else if (prev.containerId) {
      await stopOldContainer(prev.containerId);
    }
    await transitionDeploymentStatus(
      prev.id,
      ["running"],
      "stopped",
      { finishedAt: Date.now() },
      prev.containerId ? { expectedContainerId: prev.containerId } : {},
    );
  }
}

async function updateCommitStatusIfGitHub(
  repoUrl: string | null,
  commitSha: string,
  state: "pending" | "success" | "failure",
  description: string,
  deploymentId: string,
): Promise<void> {
  if (!repoUrl || !isGitHubRepo(repoUrl)) return;
  if (commitSha === "HEAD" || commitSha.length < 7) return;

  try {
    const frostDomain = await getSetting("domain");
    let targetUrl: string | undefined;

    if (frostDomain) {
      const deployment = await db
        .selectFrom("deployments")
        .innerJoin(
          "environments",
          "environments.id",
          "deployments.environmentId",
        )
        .select([
          "deployments.serviceId",
          "deployments.environmentId",
          "environments.projectId",
        ])
        .where("deployments.id", "=", deploymentId)
        .executeTakeFirst();

      if (deployment) {
        targetUrl = `https://${frostDomain}/projects/${deployment.projectId}/environments/${deployment.environmentId}/services/${deployment.serviceId}`;
      }
    }

    await createCommitStatus({
      repoUrl,
      commitSha,
      state,
      description,
      targetUrl,
    });
  } catch (err) {
    console.warn("Failed to update commit status:", err);
  }
}

export type DeployTrigger = "manual" | "git" | "rollback";

export interface TriggeredBy {
  username: string;
  avatarUrl?: string;
}

export interface DeployOptions {
  commitSha?: string;
  commitMessage?: string;
  trigger?: DeployTrigger;
  triggeredBy?: TriggeredBy;
}

export async function deployEnvironment(
  environmentId: string,
): Promise<string[]> {
  const services = await db
    .selectFrom("services")
    .select("id")
    .where("environmentId", "=", environmentId)
    .where("serviceType", "in", USER_FACING_SERVICE_TYPES)
    .execute();

  if (services.length === 0) {
    throw new Error("No services to deploy");
  }

  return Promise.all(services.map((s) => deployService(s.id)));
}

export async function deployProject(projectId: string): Promise<string[]> {
  const environments = await db
    .selectFrom("environments")
    .select("id")
    .where("projectId", "=", projectId)
    .execute();

  if (environments.length === 0) {
    throw new Error("No environments found");
  }

  const results = await Promise.all(
    environments.map((env) => deployEnvironment(env.id)),
  );
  return results.flat();
}

async function deployServiceUnlocked(
  serviceId: string,
  options?: DeployOptions,
): Promise<string> {
  const service = await db
    .selectFrom("services")
    .selectAll()
    .where("id", "=", serviceId)
    .executeTakeFirst();

  if (!service) {
    throw new Error("Service not found");
  }

  const environment = await db
    .selectFrom("environments")
    .selectAll()
    .where("id", "=", service.environmentId)
    .executeTakeFirst();

  if (!environment) {
    throw new Error("Environment not found");
  }

  const project = await db
    .selectFrom("projects")
    .selectAll()
    .where("id", "=", environment.projectId)
    .executeTakeFirst();

  if (!project) {
    throw new Error("Project not found");
  }

  const deploymentId = newDeploymentId();
  const now = Date.now();

  await db
    .insertInto("deployments")
    .values({
      id: deploymentId,
      environmentId: environment.id,
      serviceId: serviceId,
      commitSha: options?.commitSha?.substring(0, 7) || "HEAD",
      commitMessage: options?.commitMessage || null,
      status: "pending",
      createdAt: now,
      trigger: options?.trigger || "manual",
      triggeredByUsername: options?.triggeredBy?.username || null,
      triggeredByAvatarUrl: options?.triggeredBy?.avatarUrl || null,
    })
    .execute();

  const claim = await claimServiceDeployment(serviceId, deploymentId);
  await cancelActiveDeployments(serviceId, deploymentId);

  runServiceDeployment(
    deploymentId,
    service,
    environment,
    project,
    claim,
    options,
  ).catch((err) => {
    console.error("Deployment failed:", err);
  });

  return deploymentId;
}

export async function deployService(
  serviceId: string,
  options?: DeployOptions,
): Promise<string> {
  return withServiceDeploymentLock(serviceId, function deployServiceTask() {
    return deployServiceUnlocked(serviceId, options);
  });
}

async function runServiceDeployment(
  deploymentId: string,
  service: Selectable<Services>,
  environment: Selectable<Environments>,
  project: Selectable<Projects>,
  claim: DeploymentClaim,
  options?: DeployOptions,
) {
  let currentCommitSha = options?.commitSha || "HEAD";
  const deployStartedAt = Date.now();
  const deployTimeoutMs = getDeployTimeoutMs();
  const getRemainingTimeoutMs = createRemainingDeployTimeoutMsGetter(
    deployStartedAt,
    deployTimeoutMs,
  );
  const containerName = sanitizeDockerName(
    `frost-${service.id}-${deploymentId}`,
  );
  const networkName = sanitizeDockerName(
    `frost-net-${project.id}-${environment.id}`,
  );

  const baseLabels = {
    "frost.managed": "true",
    "frost.project.id": project.id,
    "frost.service.id": service.id,
    "frost.service.name": service.name,
  };
  const previousCurrentDeploymentId = service.currentDeploymentId ?? null;
  let shouldRestoreCurrentDeploymentOnFailure = false;
  let trafficSwitched = false;

  const envVarsList: EnvVar[] = resolveDeploymentEnvVarList({
    environmentType: environment.type,
    projectEnvVars: parseEnvVarList(project.envVars),
    previewEnvVars: parseEnvVarList(project.previewEnvVars),
    previewInheritEnvVars: project.previewInheritEnvVars,
    serviceEnvVars: parseEnvVarList(service.envVars),
  });
  const envVars = envVarListToRecord(envVarsList);
  const buildTimeEnvVarsList = selectBuildTimeEnvVars(envVarsList);

  let clonedRepoPath: string | null = null;

  try {
    let imageName: string;
    let effectiveService = service;
    let desiredPublicPorts: PublicPortInput[] | undefined;

    if (service.deployType === "image") {
      if (!service.imageUrl) {
        throw new Error("Image URL is required for image deployments");
      }
      imageName = service.imageUrl;
      const imageTag = parseImageTag(imageName);

      await advanceDeploymentStatus(deploymentId, "pulling");

      const registry = await getRegistryForPull(service);
      if (registry) {
        const registryUrl = getRegistryUrl(registry.type, registry.url);
        await appendLog(
          deploymentId,
          `Logging into registry ${registryUrl}...\n`,
        );
        const password = decrypt(registry.passwordEncrypted);
        const loginResult = await dockerLogin(
          registryUrl,
          registry.username,
          password,
          getRemainingTimeoutMs(),
        );
        if (!loginResult.success) {
          throw new Error(`Registry login failed: ${loginResult.error}`);
        }
      }

      await appendLog(deploymentId, `Pulling image ${imageName}...\n`);

      const pullResult = await pullImage(imageName, {
        timeoutMs: getRemainingTimeoutMs(),
      });
      await appendLog(deploymentId, pullResult.log);

      if (!pullResult.success) {
        const failureClass = pullResult.failureClass || "unknown";
        const attemptCount = pullResult.attempts || 1;
        const failureType = failureClass.startsWith("infra/")
          ? "transient infrastructure issue"
          : "deterministic pull failure";

        await appendLog(
          deploymentId,
          `Image pull failed after ${attemptCount} attempt(s). class=${failureClass} (${failureType})\n`,
        );

        throw new Error(
          pullResult.error
            ? `${pullResult.error} [class=${failureClass}]`
            : `Pull failed [class=${failureClass}]`,
        );
      }

      if (await isDeploymentCancelled(deploymentId, claim)) {
        return;
      }

      await db
        .updateTable("deployments")
        .set({ commitSha: imageTag })
        .where("id", "=", deploymentId)
        .execute();

      const detectedIcon = detectIconFromImage(service.imageUrl);
      if (detectedIcon && !service.icon) {
        await db
          .updateTable("services")
          .set({ icon: detectedIcon })
          .where("id", "=", service.id)
          .execute();
      }
    } else {
      if (!service.repoUrl || !service.branch || !service.dockerfilePath) {
        throw new Error("Repo URL, branch, and Dockerfile path are required");
      }

      const branch = service.branch;
      const repoPath = join(REPOS_PATH, deploymentId);
      clonedRepoPath = repoPath;

      await advanceDeploymentStatus(deploymentId, "cloning");
      await appendLog(deploymentId, `Cloning ${service.repoUrl}...\n`);
      await updateCommitStatusIfGitHub(
        service.repoUrl,
        currentCommitSha,
        "pending",
        "Deployment started",
        deploymentId,
      );

      if (existsSync(repoPath)) {
        rmSync(repoPath, { recursive: true, force: true });
      }

      let cloneUrl = service.repoUrl;
      let cloneToken: string | null = null;
      if (isGitHubRepo(service.repoUrl) && (await hasGitHubApp())) {
        try {
          cloneToken = await generateInstallationToken(service.repoUrl);
          cloneUrl = injectTokenIntoUrl(service.repoUrl, cloneToken);
          await appendLog(
            deploymentId,
            "Using GitHub App for authentication\n",
          );
        } catch (err: any) {
          await appendLog(
            deploymentId,
            `Warning: GitHub App auth failed (${err.message}), trying without auth\n`,
          );
        }
      }

      const cloneLogAppender = createLogChunkAppender(deploymentId);
      let cloneResult: {
        output: string;
        code: number | null;
        error?: string;
      } | null = null;
      try {
        const result = await runCommand({
          command: "git",
          args: [
            "clone",
            "--depth",
            "1",
            "--branch",
            branch,
            "--",
            cloneUrl,
            repoPath,
          ],
          env: GIT_ENV,
          timeoutMs: getRemainingTimeoutMs(),
          onData(chunk) {
            cloneLogAppender.append(redactGitCredentials(chunk, cloneToken));
          },
        });
        cloneResult = {
          output: redactGitCredentials(result.output, cloneToken),
          code: result.code,
          error: result.error
            ? redactGitCredentials(result.error, cloneToken)
            : undefined,
        };
      } finally {
        await cloneLogAppender.flush();
      }

      if (!cloneResult) {
        throw new Error("git clone failed");
      }

      if (!cloneResult.output) {
        await appendLog(deploymentId, "Cloned successfully\n");
      }
      if (cloneResult.code !== 0) {
        throw new Error(
          cloneResult.error ||
            cloneResult.output ||
            `git clone exited with code ${cloneResult.code}`,
        );
      }

      if (cloneUrl !== service.repoUrl) {
        await stripCloneCredentials(repoPath, service.repoUrl);
      }

      const repoConfig = await getEffectiveServiceFromRepoConfig(
        deploymentId,
        service,
        repoPath,
        environment.type === "preview",
      );
      effectiveService = repoConfig.service;
      desiredPublicPorts = repoConfig.desiredPublicPorts;

      const detectedIcon = detectIcon(
        repoPath,
        effectiveService.dockerfilePath ?? undefined,
      );
      if (detectedIcon && !service.icon) {
        await db
          .updateTable("services")
          .set({ icon: detectedIcon })
          .where("id", "=", service.id)
          .execute();
      }

      const { stdout: commitResult } = await execAsync(
        `git -C ${shellEscape(repoPath)} rev-parse HEAD`,
      );
      const commitSha = commitResult.trim().substring(0, 7);
      const fullCommitSha = commitResult.trim();
      currentCommitSha = fullCommitSha;

      await db
        .updateTable("deployments")
        .set({
          commitSha: commitSha,
          gitCommitSha: fullCommitSha,
          gitBranch: service.branch,
        })
        .where("id", "=", deploymentId)
        .execute();

      if (buildTimeEnvVarsList.length > 0) {
        const envFileContent = formatEnvFileContent(buildTimeEnvVarsList);
        writeEnvFileSafely(repoPath, envFileContent);
        await appendLog(
          deploymentId,
          `Written ${buildTimeEnvVarsList.length} build-time env vars to .env\n`,
        );
      }

      await advanceDeploymentStatus(deploymentId, "building");
      await appendLog(deploymentId, `\nBuilding image...\n`);
      await updateCommitStatusIfGitHub(
        service.repoUrl,
        currentCommitSha,
        "pending",
        "Building...",
        deploymentId,
      );

      imageName = buildServiceImageName(service.id, commitSha);
      const buildLogAppender = createLogChunkAppender(deploymentId);
      let buildResult: BuildResult | null = null;
      try {
        buildResult = await buildImage({
          repoPath,
          imageName,
          dockerfilePath: effectiveService.dockerfilePath ?? undefined,
          buildContext: service.buildContext ?? undefined,
          buildArgs: envVarListToRecord(buildTimeEnvVarsList),
          labels: baseLabels,
          timeoutMs: getRemainingTimeoutMs(),
          onData(chunk) {
            buildLogAppender.append(chunk);
          },
        });
      } finally {
        await buildLogAppender.flush();
        removeClonedRepo(repoPath);
        clonedRepoPath = null;
      }

      if (!buildResult || !buildResult.success) {
        throw new Error(buildResult?.error || "Build failed");
      }

      if (await isDeploymentCancelled(deploymentId, claim)) {
        return;
      }
    }

    await db
      .updateTable("deployments")
      .set({ imageName })
      .where("id", "=", deploymentId)
      .execute();

    await advanceDeploymentStatus(deploymentId, "deploying");
    await appendLog(deploymentId, `\nStarting container...\n`);
    await updateCommitStatusIfGitHub(
      service.repoUrl,
      currentCommitSha,
      "pending",
      "Deploying...",
      deploymentId,
    );

    await createNetwork(networkName, baseLabels);

    let volumes: VolumeMount[] | undefined;
    if (service.volumes && service.volumes !== "[]") {
      const volumeConfig = JSON.parse(service.volumes) as {
        name: string;
        path: string;
      }[];
      volumes = [];
      for (const v of volumeConfig) {
        const volumeName = buildVolumeName(service.id, v.name);
        await createVolume(volumeName);
        volumes.push({ name: volumeName, path: v.path });
      }
      await appendLog(deploymentId, `Created ${volumes.length} volume(s)\n`);
    }

    let fileMounts: FileMount[] | undefined;
    const commandOptions = buildContainerCommandOptions(service.command);
    let entrypoint = commandOptions.entrypoint;
    let command = commandOptions.command;

    const garageRuntime = prepareGarageRuntime(service);
    if (garageRuntime) {
      fileMounts = garageRuntime.fileMounts;
      command = garageRuntime.command;
      await appendLog(deploymentId, garageRuntime.logMessage);
    }

    const isPostgres = service.imageUrl?.includes("postgres") ?? false;
    if (service.serviceType === "database" && isPostgres && !service.command) {
      const sslAssets = await preparePostgresSSLAssets(service.id);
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
          containerPath: "/usr/local/bin/frost-postgres-bootstrap.sh",
        },
      ];
      entrypoint = "/usr/local/bin/frost-postgres-bootstrap.sh";
      await appendLog(deploymentId, "SSL enabled for postgres\n");
    }

    const hasPublicPorts =
      environment.type !== "preview" &&
      (desiredPublicPorts !== undefined
        ? desiredPublicPorts.length > 0
        : await hasServicePublicPorts(service.id));

    await db
      .updateTable("deployments")
      .set({
        envVarsSnapshot: JSON.stringify(envVarsList),
        containerPort: effectiveService.containerPort,
        healthCheckPath: effectiveService.healthCheckPath,
        healthCheckTimeout: effectiveService.healthCheckTimeout,
        volumes: service.volumes,
        scaleToZeroMinutes:
          service.serviceType === "app" && !hasPublicPorts
            ? effectiveService.scaleToZeroMinutes
            : null,
      })
      .where("id", "=", deploymentId)
      .execute();

    if (await isDeploymentCancelled(deploymentId, claim)) {
      return;
    }

    if (service.currentDeploymentId) {
      await appendLog(
        deploymentId,
        "Starting new container (zero-downtime)...\n",
      );
    }

    const gitInfo =
      service.deployType === "repo" && service.branch
        ? { commitSha: currentCommitSha, branch: service.branch }
        : undefined;
    const frostEnvVars = buildFrostEnvVars(
      deploymentId,
      service,
      project,
      gitInfo,
    );
    const runtimeEnvVars = { ...frostEnvVars, ...envVars };

    const internalHostname = service.hostname ?? slugify(service.name);
    const replicaCount = effectiveService.replicaCount ?? 1;
    const primaryContainerPort = effectiveService.containerPort ?? 8080;
    const extraContainerPorts =
      environment.type === "preview"
        ? []
        : desiredPublicPorts !== undefined
          ? Array.from(
              new Set(
                desiredPublicPorts
                  .map((p) => p.containerPort)
                  .filter((p) => p !== primaryContainerPort),
              ),
            )
          : await getServiceExtraContainerPorts(
              service.id,
              primaryContainerPort,
            );

    const startedReplicas = await startReplicas({
      deploymentId,
      replicaCount,
      containerName,
      imageName,
      containerPort: effectiveService.containerPort ?? undefined,
      portBinding: await getServicePortBinding(deploymentId, service),
      extraContainerPorts,
      runtimeEnvVars,
      networkName,
      internalHostname,
      baseLabels,
      volumes,
      fileMounts,
      entrypoint,
      command,
      memoryLimit: effectiveService.memoryLimit ?? undefined,
      cpuLimit: effectiveService.cpuLimit ?? undefined,
      shutdownTimeout: effectiveService.shutdownTimeout ?? undefined,
      getRemainingTimeoutMs,
    });

    if (await isDeploymentCancelled(deploymentId, claim)) {
      await cleanupCancelledDeployment(deploymentId);
      return;
    }

    await healthCheckReplicas(
      deploymentId,
      startedReplicas,
      replicaCount,
      effectiveService.healthCheckPath,
      effectiveService.healthCheckTimeout,
      getRemainingTimeoutMs,
    );

    if (await isDeploymentCancelled(deploymentId, claim)) {
      await cleanupCancelledDeployment(deploymentId);
      return;
    }

    const firstReplica = startedReplicas[0];
    const markedRunning =
      await markDeploymentRunningAndSetCurrentServiceDeployment(
        deploymentId,
        service.id,
        firstReplica.containerId,
        firstReplica.hostPort,
        claim,
      );
    if (!markedRunning) {
      await cleanupCancelledDeployment(deploymentId);
      return;
    }
    shouldRestoreCurrentDeploymentOnFailure = true;

    await appendLog(
      deploymentId,
      `\nDeployment successful! App available at http://localhost:${firstReplica.hostPort}\n`,
    );
    await updateCommitStatusIfGitHub(
      service.repoUrl,
      currentCommitSha,
      "success",
      "Deployed",
      deploymentId,
    );

    try {
      await updateEnvironmentPRComment(environment.id, service.repoUrl);
    } catch (err) {
      console.warn("Failed to update PR comment:", err);
    }

    try {
      await appendLog(deploymentId, "Switching traffic to new container...\n");
      const syncResult = await syncCaddyConfigFn();
      if (syncResult.synced) {
        await appendLog(deploymentId, "Caddy config synced\n");
      }
      if (desiredPublicPorts !== undefined) {
        await syncServicePublicPortsFromConfig(service.id, desiredPublicPorts);
      }
      const activePublicPorts = await reconcileServicePublicPorts(service.id, {
        listenRetries: 1,
      });
      if (activePublicPorts > 0) {
        await appendLog(
          deploymentId,
          `Public TCP ports synced (${activePublicPorts} active)\n`,
        );
      }
      trafficSwitched = true;
      shouldRestoreCurrentDeploymentOnFailure = false;
    } catch (err: any) {
      shouldRestoreCurrentDeploymentOnFailure = true;
      const syncErrorMessage =
        err instanceof Error
          ? err.message
          : String(err ?? "Unknown traffic switch error");
      throw new Error(`Failed to switch traffic: ${syncErrorMessage}`);
    }

    await finalizeLiveDeployment(
      deploymentId,
      service.id,
      effectiveService.drainTimeout ?? 30,
      effectiveService.shutdownTimeout ?? 30,
    );
  } catch (err: any) {
    const errorMessage = err.message || "Unknown error";
    if (await isDeploymentCancelled(deploymentId, claim)) {
      await cleanupCancelledDeployment(deploymentId);
      return;
    }

    if (shouldRestoreCurrentDeploymentOnFailure) {
      await markDeploymentFailedAndRestoreCurrentServiceDeployment(
        deploymentId,
        service.id,
        previousCurrentDeploymentId,
        errorMessage,
      );
    } else {
      if (!trafficSwitched) {
        await stopDeploymentContainers(deploymentId);
        await db
          .updateTable("replicas")
          .set({ status: "failed" })
          .where("deploymentId", "=", deploymentId)
          .execute();
      }
      await failDeployment(deploymentId, {
        errorMessage,
        finishedAt: Date.now(),
      });
    }
    await appendLog(deploymentId, `\nError: ${errorMessage}\n`);
    await updateCommitStatusIfGitHub(
      service.repoUrl,
      currentCommitSha,
      "failure",
      "Deployment failed",
      deploymentId,
    );

    try {
      await updateEnvironmentPRComment(environment.id, service.repoUrl);
    } catch (err) {
      console.warn("Failed to update PR comment:", err);
    }
  } finally {
    if (clonedRepoPath) {
      removeClonedRepo(clonedRepoPath);
    }
    await releaseServiceDeploymentClaim(claim);
  }
}

const ROLLBACK_ELIGIBLE_COUNT = 5;

async function finalizeLiveDeployment(
  deploymentId: string,
  serviceId: string,
  drainTimeout: number,
  shutdownTimeout: number,
): Promise<void> {
  try {
    await stopServiceActivator(serviceId);
  } catch (err) {
    await logPostSwitchWarning(
      deploymentId,
      "Failed to stop standby activator",
      err,
    );
  }

  try {
    await updateRollbackEligible(serviceId);
  } catch (err) {
    await logPostSwitchWarning(
      deploymentId,
      "Failed to update rollback eligibility",
      err,
    );
  }

  try {
    await drainPreviousDeployments(
      deploymentId,
      serviceId,
      drainTimeout,
      shutdownTimeout,
    );
  } catch (err) {
    await logPostSwitchWarning(
      deploymentId,
      "Failed to drain previous deployment",
      err,
    );
  }
}

async function logPostSwitchWarning(
  deploymentId: string,
  context: string,
  err: unknown,
): Promise<void> {
  const message = err instanceof Error ? err.message : String(err);
  console.warn(`[deploy ${deploymentId}] ${context}:`, err);
  try {
    await appendLog(deploymentId, `\nWarning: ${context}: ${message}\n`);
  } catch {}
}

/**
 * Only the latest ROLLBACK_ELIGIBLE_COUNT successful deployments (running, or
 * stopped after being replaced) keep their image as a rollback target; every
 * other deployment of the service is cleared. Cleanup never deletes images of
 * eligible deployments, so stale flags would keep old images forever.
 */
export async function updateRollbackEligible(serviceId: string): Promise<void> {
  const service = await db
    .selectFrom("services")
    .select("volumes")
    .where("id", "=", serviceId)
    .executeTakeFirst();

  const hasVolumes = service?.volumes && service.volumes !== "[]";

  const eligibleIds = hasVolumes
    ? []
    : (
        await db
          .selectFrom("deployments")
          .select("id")
          .where("serviceId", "=", serviceId)
          .where("status", "in", ["running", "stopped"])
          .where("imageName", "is not", null)
          .orderBy("createdAt", "desc")
          .limit(ROLLBACK_ELIGIBLE_COUNT)
          .execute()
      ).map((d) => d.id);

  await db.transaction().execute(async (trx) => {
    let clear = trx
      .updateTable("deployments")
      .set({ rollbackEligible: false })
      .where("serviceId", "=", serviceId)
      .where("rollbackEligible", "=", true);
    if (eligibleIds.length > 0) {
      clear = clear.where("id", "not in", eligibleIds);
    }
    await clear.execute();

    if (eligibleIds.length > 0) {
      await trx
        .updateTable("deployments")
        .set({ rollbackEligible: true })
        .where("id", "in", eligibleIds)
        .execute();
    }
  });
}

export async function rollbackDeployment(
  deploymentId: string,
): Promise<string> {
  const targetDeployment = await db
    .selectFrom("deployments")
    .selectAll()
    .where("id", "=", deploymentId)
    .executeTakeFirst();

  if (!targetDeployment) {
    throw new Error("Deployment not found");
  }

  if (!targetDeployment.imageName) {
    throw new Error("Deployment has no image snapshot");
  }

  const service = await db
    .selectFrom("services")
    .selectAll()
    .where("id", "=", targetDeployment.serviceId)
    .executeTakeFirst();

  if (!service) {
    throw new Error("Service not found");
  }

  if (service.volumes && service.volumes !== "[]") {
    throw new Error("Cannot rollback services with volumes");
  }

  if (targetDeployment.id === service.currentDeploymentId) {
    throw new Error("Deployment is already running");
  }

  const environment = await db
    .selectFrom("environments")
    .selectAll()
    .where("id", "=", targetDeployment.environmentId)
    .executeTakeFirst();

  if (!environment) {
    throw new Error("Environment not found");
  }

  const project = await db
    .selectFrom("projects")
    .selectAll()
    .where("id", "=", environment.projectId)
    .executeTakeFirst();

  if (!project) {
    throw new Error("Project not found");
  }

  const exists = await imageExists(targetDeployment.imageName);
  if (!exists) {
    throw new Error("Image no longer available");
  }

  return withServiceDeploymentLock(service.id, async function rollbackTask() {
    const lockedService = await db
      .selectFrom("services")
      .selectAll()
      .where("id", "=", service.id)
      .executeTakeFirst();
    if (!lockedService) {
      throw new Error("Service not found");
    }
    if (lockedService.currentDeploymentId === deploymentId) {
      throw new Error("Deployment is already running");
    }

    const restarted = await transitionDeploymentStatus(
      deploymentId,
      ROLLBACK_SOURCE_DEPLOYMENT_STATUSES,
      "deploying",
      {
        trigger: "rollback",
        createdAt: Date.now(),
        finishedAt: null,
        errorMessage: null,
      },
    );
    if (!restarted) {
      throw new Error("Deployment is already running");
    }

    const claim = await claimServiceDeployment(service.id, deploymentId);
    await cancelActiveDeployments(service.id, deploymentId);

    runRollbackDeployment(
      deploymentId,
      targetDeployment,
      lockedService,
      environment,
      project,
      claim,
    ).catch((err) => {
      console.error("Rollback deployment failed:", err);
    });

    return deploymentId;
  });
}

async function runRollbackDeployment(
  deploymentId: string,
  sourceDeployment: {
    id: string;
    imageName: string | null;
    envVarsSnapshot: string | null;
    containerPort: number | null;
    healthCheckPath: string | null;
    healthCheckTimeout: number | null;
    gitCommitSha: string | null;
    gitBranch: string | null;
  },
  service: Selectable<Services>,
  environment: Selectable<Environments>,
  project: Selectable<Projects>,
  claim: DeploymentClaim,
) {
  const rollbackStartedAt = Date.now();
  const rollbackTimeoutMs = getDeployTimeoutMs();
  const getRemainingTimeoutMs = createRemainingDeployTimeoutMsGetter(
    rollbackStartedAt,
    rollbackTimeoutMs,
  );
  const containerName = sanitizeDockerName(
    `frost-${service.id}-${deploymentId}`,
  );
  const networkName = sanitizeDockerName(
    `frost-net-${project.id}-${environment.id}`,
  );
  const baseLabels = {
    "frost.managed": "true",
    "frost.project.id": project.id,
    "frost.service.id": service.id,
    "frost.service.name": service.name,
  };
  const previousCurrentDeploymentId = service.currentDeploymentId ?? null;
  let shouldRestoreCurrentDeploymentOnFailure = false;
  let trafficSwitched = false;

  const envVarsList: EnvVar[] = sourceDeployment.envVarsSnapshot
    ? JSON.parse(sourceDeployment.envVarsSnapshot)
    : [];
  const envVars = Object.fromEntries(envVarsList.map((e) => [e.key, e.value]));
  const runtimeEnvBase = { ...envVars };

  try {
    await appendLog(
      deploymentId,
      `Rolling back to image ${sourceDeployment.imageName}...\n`,
    );

    await createNetwork(networkName, baseLabels);

    const gitInfo =
      sourceDeployment.gitCommitSha && sourceDeployment.gitBranch
        ? {
            commitSha: sourceDeployment.gitCommitSha,
            branch: sourceDeployment.gitBranch,
          }
        : undefined;
    const frostEnvVars = buildFrostEnvVars(
      deploymentId,
      service,
      project,
      gitInfo,
    );
    const runtimeEnvVars = { ...frostEnvVars, ...runtimeEnvBase };

    if (!sourceDeployment.imageName) {
      throw new Error("Source deployment has no image");
    }

    let effectiveService = service;
    let desiredPublicPorts: PublicPortInput[] | undefined;
    try {
      const repoConfig = await getEffectiveServiceForRollback(
        deploymentId,
        service,
        sourceDeployment.gitBranch ?? service.branch,
        getRemainingTimeoutMs(),
        environment.type === "preview",
      );
      effectiveService = repoConfig.service;
      desiredPublicPorts = repoConfig.desiredPublicPorts;
    } catch (err: any) {
      await appendLog(
        deploymentId,
        `Warning: Failed to load rollback config: ${err.message}\n`,
      );
    }
    const internalHostname = service.hostname ?? slugify(service.name);
    const replicaCount = effectiveService.replicaCount ?? 1;
    const commandOptions = buildContainerCommandOptions(service.command);

    if (await isDeploymentCancelled(deploymentId, claim)) {
      return;
    }

    const primaryContainerPort =
      sourceDeployment.containerPort ?? effectiveService.containerPort ?? 8080;
    const rollbackExtraContainerPorts =
      environment.type === "preview"
        ? []
        : desiredPublicPorts !== undefined
          ? Array.from(
              new Set(
                desiredPublicPorts
                  .map((p) => p.containerPort)
                  .filter((p) => p !== primaryContainerPort),
              ),
            )
          : await getServiceExtraContainerPorts(
              service.id,
              primaryContainerPort,
            );

    const startedReplicas = await startReplicas({
      deploymentId,
      replicaCount,
      containerName,
      imageName: sourceDeployment.imageName,
      containerPort: sourceDeployment.containerPort ?? undefined,
      portBinding: await getServicePortBinding(deploymentId, service),
      extraContainerPorts: rollbackExtraContainerPorts,
      runtimeEnvVars,
      networkName,
      internalHostname,
      baseLabels,
      entrypoint: commandOptions.entrypoint,
      command: commandOptions.command,
      memoryLimit: effectiveService.memoryLimit ?? undefined,
      cpuLimit: effectiveService.cpuLimit ?? undefined,
      shutdownTimeout: effectiveService.shutdownTimeout ?? undefined,
      getRemainingTimeoutMs,
    });

    if (await isDeploymentCancelled(deploymentId, claim)) {
      await cleanupCancelledDeployment(deploymentId);
      return;
    }

    await healthCheckReplicas(
      deploymentId,
      startedReplicas,
      replicaCount,
      sourceDeployment.healthCheckPath,
      sourceDeployment.healthCheckTimeout,
      getRemainingTimeoutMs,
    );

    if (await isDeploymentCancelled(deploymentId, claim)) {
      await cleanupCancelledDeployment(deploymentId);
      return;
    }

    const firstReplica = startedReplicas[0];
    const markedRunning =
      await markDeploymentRunningAndSetCurrentServiceDeployment(
        deploymentId,
        service.id,
        firstReplica.containerId,
        firstReplica.hostPort,
        claim,
      );
    if (!markedRunning) {
      await cleanupCancelledDeployment(deploymentId);
      return;
    }
    shouldRestoreCurrentDeploymentOnFailure = true;

    await appendLog(
      deploymentId,
      `\nRollback successful! App available at http://localhost:${firstReplica.hostPort}\n`,
    );

    try {
      const syncResult = await syncCaddyConfigFn();
      if (syncResult.synced) {
        await appendLog(deploymentId, "Caddy config synced\n");
      }
      if (desiredPublicPorts !== undefined) {
        await syncServicePublicPortsFromConfig(service.id, desiredPublicPorts);
      }
      const activePublicPorts = await reconcileServicePublicPorts(service.id, {
        listenRetries: 1,
      });
      if (activePublicPorts > 0) {
        await appendLog(
          deploymentId,
          `Public TCP ports synced (${activePublicPorts} active)\n`,
        );
      }
      trafficSwitched = true;
      shouldRestoreCurrentDeploymentOnFailure = false;
    } catch (err: any) {
      shouldRestoreCurrentDeploymentOnFailure = true;
      const syncErrorMessage =
        err instanceof Error
          ? err.message
          : String(err ?? "Unknown traffic switch error");
      throw new Error(`Failed to switch traffic: ${syncErrorMessage}`);
    }

    await finalizeLiveDeployment(
      deploymentId,
      service.id,
      effectiveService.drainTimeout ?? 30,
      effectiveService.shutdownTimeout ?? 30,
    );
  } catch (err: any) {
    const errorMessage = err.message || "Unknown error";
    if (await isDeploymentCancelled(deploymentId, claim)) {
      await cleanupCancelledDeployment(deploymentId);
      return;
    }

    if (shouldRestoreCurrentDeploymentOnFailure) {
      await markDeploymentFailedAndRestoreCurrentServiceDeployment(
        deploymentId,
        service.id,
        previousCurrentDeploymentId,
        errorMessage,
      );
    } else {
      if (!trafficSwitched) {
        await stopDeploymentContainers(deploymentId);
        await db
          .updateTable("replicas")
          .set({ status: "failed" })
          .where("deploymentId", "=", deploymentId)
          .execute();
      }
      await failDeployment(deploymentId, {
        errorMessage,
        finishedAt: Date.now(),
      });
    }
    await appendLog(deploymentId, `\nError: ${errorMessage}\n`);
  } finally {
    await releaseServiceDeploymentClaim(claim);
  }
}
