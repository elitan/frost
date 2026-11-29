import { createHmac, timingSafeEqual } from "node:crypto";
import { getSetting } from "./auth";
import { db } from "./db";
import { ACTIVE_DEPLOYMENT_STATUSES } from "./deployment-statuses";
import { getDomainsForService } from "./domains";
import { normalizeGitHubUrl, updatePRComment } from "./github";
import { newEnvironmentId } from "./id";
import { cleanupEnvironment } from "./lifecycle";
import {
  parseEnvVarList,
  selectClonedServiceEnvVars,
} from "./preview-env-vars";
import { getPreferredDomain } from "./service-url";
import {
  assertUserFacingServiceType,
  type ServiceType,
  USER_FACING_SERVICE_TYPES,
} from "./service-visibility";
import { createService } from "./services";
import { slugify } from "./slugify";

export function verifyWebhookSignature(
  payload: string,
  signature: string,
  secret: string,
): boolean {
  const expected = `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
  if (signature.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

export function serviceMatchesPush(
  service: { repoUrl: string | null; branch: string | null },
  push: { repoUrl: string; branch: string; defaultBranch: string },
): boolean {
  if (!service.repoUrl) return false;
  if (normalizeGitHubUrl(service.repoUrl) !== normalizeGitHubUrl(push.repoUrl))
    return false;
  const serviceBranch = service.branch?.trim() || push.defaultBranch;
  return serviceBranch === push.branch;
}

export function isSameRepoPullRequest(
  headRepoFullName: string | null | undefined,
  baseRepoFullName: string | null | undefined,
): boolean {
  if (!headRepoFullName || !baseRepoFullName) return false;
  return headRepoFullName.toLowerCase() === baseRepoFullName.toLowerCase();
}

export async function findMatchingServices(push: {
  repoUrl: string;
  branch: string;
  defaultBranch: string;
}) {
  const services = await db
    .selectFrom("services")
    .innerJoin("environments", "environments.id", "services.environmentId")
    .selectAll("services")
    .where("services.deployType", "=", "repo")
    .where("services.serviceType", "in", USER_FACING_SERVICE_TYPES)
    .where("services.autoDeploy", "=", true)
    .where("environments.type", "!=", "preview")
    .execute();

  return services.filter((service) => serviceMatchesPush(service, push));
}

export async function hasExistingDeployment(
  serviceId: string,
  commitSha: string,
): Promise<boolean> {
  const existing = await db
    .selectFrom("deployments")
    .select("id")
    .where("serviceId", "=", serviceId)
    .where("commitSha", "=", commitSha.substring(0, 7))
    .where("status", "in", [...ACTIVE_DEPLOYMENT_STATUSES])
    .executeTakeFirst();

  return existing !== undefined;
}

export async function findPreviewEnabledProductionServicesForRepo(
  webhookRepoUrl: string,
) {
  const normalizedWebhookUrl = normalizeGitHubUrl(webhookRepoUrl);

  const services = await db
    .selectFrom("services")
    .innerJoin("environments", "environments.id", "services.environmentId")
    .innerJoin("projects", "projects.id", "environments.projectId")
    .selectAll("services")
    .select([
      "projects.id as projectId",
      "projects.hostname as projectHostname",
    ])
    .where("services.deployType", "=", "repo")
    .where("services.serviceType", "in", USER_FACING_SERVICE_TYPES)
    .where("environments.type", "=", "production")
    .where("projects.previewsEnabled", "=", true)
    .execute();

  return services.filter((service) => {
    if (!service.repoUrl) return false;
    return normalizeGitHubUrl(service.repoUrl) === normalizedWebhookUrl;
  });
}

export function groupServicesByProject<T extends { projectId: string }>(
  services: T[],
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const service of services) {
    const group = groups.get(service.projectId);
    if (group) {
      group.push(service);
    } else {
      groups.set(service.projectId, [service]);
    }
  }
  return groups;
}

const PREVIEW_ENV_NAME_MAX_LENGTH = 50;

export function previewEnvironmentName(
  prNumber: number,
  prTitle: string,
): string {
  const prefix = `pr-${prNumber}`;
  const slug = slugify(prTitle);
  if (!slug) return prefix;
  return `${prefix}-${slug}`
    .substring(0, PREVIEW_ENV_NAME_MAX_LENGTH)
    .replace(/-+$/, "");
}

export async function createPreviewEnvironment(
  projectId: string,
  prNumber: number,
  prBranch: string,
  prTitle: string,
): Promise<string> {
  const existing = await db
    .selectFrom("environments")
    .select("id")
    .where("projectId", "=", projectId)
    .where("prNumber", "=", prNumber)
    .where("type", "=", "preview")
    .executeTakeFirst();

  if (existing) {
    return existing.id;
  }

  const id = newEnvironmentId();
  const now = Date.now();
  const name = previewEnvironmentName(prNumber, prTitle);

  await db
    .insertInto("environments")
    .values({
      id,
      projectId,
      name,
      type: "preview",
      prNumber,
      prBranch,
      isEphemeral: true,
      createdAt: now,
    })
    .execute();

  return id;
}

export async function updatePreviewEnvironmentName(
  projectId: string,
  prNumber: number,
  prTitle: string,
): Promise<void> {
  const name = previewEnvironmentName(prNumber, prTitle);
  await db
    .updateTable("environments")
    .set({ name })
    .where("projectId", "=", projectId)
    .where("prNumber", "=", prNumber)
    .where("type", "=", "preview")
    .execute();
}

interface CloneServiceInput {
  environmentId: string;
  projectHostname: string;
  envName: string;
  targetBranch: string;
  inheritProductionEnvVars: boolean;
}

export async function cloneServiceToEnvironment(
  sourceService: {
    id: string;
    name: string;
    hostname: string | null;
    deployType: "repo" | "image";
    serviceType: ServiceType;
    repoUrl: string | null;
    branch: string | null;
    dockerfilePath: string | null;
    buildContext: string | null;
    imageUrl: string | null;
    envVars: string;
    containerPort: number | null;
    healthCheckPath: string | null;
    healthCheckTimeout: number | null;
    memoryLimit: string | null;
    cpuLimit: number | null;
    shutdownTimeout: number | null;
    drainTimeout: number | null;
    registryId: string | null;
    command: string | null;
    volumes: string | null;
  },
  input: CloneServiceInput,
): Promise<string> {
  const existing = await db
    .selectFrom("services")
    .select("id")
    .where("environmentId", "=", input.environmentId)
    .where("name", "=", sourceService.name)
    .executeTakeFirst();

  if (existing) {
    return existing.id;
  }

  assertUserFacingServiceType(sourceService);

  const hostname = sourceService.hostname ?? slugify(sourceService.name);
  const envVars = selectClonedServiceEnvVars(
    parseEnvVarList(sourceService.envVars),
    input.inheritProductionEnvVars,
  );
  const volumes = sourceService.volumes
    ? (JSON.parse(sourceService.volumes) as { name: string; path: string }[])
    : [];

  const service = await createService({
    environmentId: input.environmentId,
    name: sourceService.name,
    hostname,
    deployType: sourceService.deployType,
    serviceType: sourceService.serviceType,
    repoUrl: sourceService.repoUrl,
    branch: input.targetBranch,
    dockerfilePath: sourceService.dockerfilePath,
    buildContext: sourceService.buildContext,
    imageUrl: sourceService.imageUrl,
    envVars,
    containerPort: sourceService.containerPort,
    healthCheckPath: sourceService.healthCheckPath,
    healthCheckTimeout: sourceService.healthCheckTimeout,
    memoryLimit: sourceService.memoryLimit,
    cpuLimit: sourceService.cpuLimit,
    shutdownTimeout: sourceService.shutdownTimeout,
    drainTimeout: sourceService.drainTimeout,
    registryId: sourceService.registryId,
    command: sourceService.command,
    volumes,
    autoDeploy: true,
    wildcardDomain: {
      projectHostname: input.projectHostname,
      environmentName: input.envName,
    },
  });

  return service.id;
}

export async function deletePreviewEnvironmentsForRepo(
  webhookRepoUrl: string,
  prNumber: number,
): Promise<number> {
  const normalizedWebhookUrl = normalizeGitHubUrl(webhookRepoUrl);

  const rows = await db
    .selectFrom("environments")
    .innerJoin("services", "services.environmentId", "environments.id")
    .select([
      "environments.id as id",
      "environments.projectId as projectId",
      "services.repoUrl as repoUrl",
    ])
    .where("environments.type", "=", "preview")
    .where("environments.prNumber", "=", prNumber)
    .execute();

  const environments = new Map<string, { id: string; projectId: string }>();
  for (const row of rows) {
    if (!row.repoUrl) continue;
    if (normalizeGitHubUrl(row.repoUrl) !== normalizedWebhookUrl) continue;
    environments.set(row.id, { id: row.id, projectId: row.projectId });
  }

  for (const environment of environments.values()) {
    await cleanupEnvironment(environment);
  }

  return environments.size;
}

export async function findPreviewEnvironment(
  projectId: string,
  prNumber: number,
) {
  return db
    .selectFrom("environments")
    .selectAll()
    .where("projectId", "=", projectId)
    .where("prNumber", "=", prNumber)
    .where("type", "=", "preview")
    .executeTakeFirst();
}

export async function updateEnvironmentPRCommentId(
  environmentId: string,
  commentId: number,
): Promise<void> {
  await db
    .updateTable("environments")
    .set({ prCommentId: commentId })
    .where("id", "=", environmentId)
    .execute();
}

export interface ServiceDeployStatus {
  id: string;
  name: string;
  hostname: string;
  status: string;
  url: string | null;
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function formatDate(date: Date): string {
  const month = MONTHS[date.getUTCMonth()];
  const day = date.getUTCDate();
  const year = date.getUTCFullYear();
  const hours24 = date.getUTCHours();
  const minutes = date.getUTCMinutes().toString().padStart(2, "0");
  const ampm = hours24 >= 12 ? "pm" : "am";
  const hours = hours24 % 12 || 12;
  return `${month} ${day}, ${year} ${hours}:${minutes}${ampm} UTC`;
}

export interface BuildPRCommentParams {
  services: ServiceDeployStatus[];
  projectId: string;
  environmentId: string;
  frostDomain: string | null;
}

const STATUS_ICON_BASE_URL = "https://frost.build/static/status";

function getStatusLabel(status: string): { label: string; iconFile: string } {
  if (status === "running") {
    return {
      label: "Ready",
      iconFile: "ready-dot.svg",
    };
  }
  if (status === "failed") {
    return {
      label: "Failed",
      iconFile: "failed-dot.svg",
    };
  }
  return {
    label: "Building",
    iconFile: "building-dot.svg",
  };
}

function getStatusCell(status: string, dashboardUrl: string | null): string {
  const { label, iconFile } = getStatusLabel(status);
  const linked = dashboardUrl ? `[${label}](${dashboardUrl})` : label;
  return `![](${STATUS_ICON_BASE_URL}/${iconFile}) ${linked}`;
}

export function buildPRCommentBody(params: BuildPRCommentParams): string {
  const { services, projectId, environmentId, frostDomain } = params;

  function dashboardUrl(serviceId: string): string | null {
    if (!frostDomain) return null;
    return `https://${frostDomain}/projects/${projectId}/environments/${environmentId}/services/${serviceId}`;
  }

  const rows = services
    .map((s) => {
      const url = dashboardUrl(s.id);
      const name = url ? `[${s.name}](${url})` : s.name;
      const status = getStatusCell(s.status, url);
      const preview = s.url ? `[Visit](${s.url})` : "-";
      return `| ${name} | ${status} | ${preview} |`;
    })
    .join("\n");

  return `| Service | Status | Preview |
|---------|--------|---------|
${rows}

*Updated: ${formatDate(new Date())}*`;
}

export async function getEnvironmentServiceStatuses(
  environmentId: string,
): Promise<ServiceDeployStatus[]> {
  const services = await db
    .selectFrom("services")
    .select(["id", "name", "hostname"])
    .where("environmentId", "=", environmentId)
    .where("serviceType", "in", USER_FACING_SERVICE_TYPES)
    .execute();

  const statuses: ServiceDeployStatus[] = [];

  for (const service of services) {
    const deployment = await db
      .selectFrom("deployments")
      .select("status")
      .where("serviceId", "=", service.id)
      .orderBy("createdAt", "desc")
      .executeTakeFirst();

    const hostname = service.hostname ?? slugify(service.name);

    let url: string | null = null;
    if (deployment?.status === "running") {
      const domains = await getDomainsForService(service.id);
      const preferred = getPreferredDomain(domains);
      if (preferred) {
        url = `https://${preferred.domain}`;
      }
    }

    statuses.push({
      id: service.id,
      name: service.name,
      hostname,
      status: deployment?.status ?? "pending",
      url,
    });
  }

  return statuses;
}

export async function updateEnvironmentPRComment(
  environmentId: string,
  repoUrl: string | null,
): Promise<void> {
  if (!repoUrl) return;

  const env = await db
    .selectFrom("environments")
    .select(["prCommentId", "prBranch", "projectId"])
    .where("id", "=", environmentId)
    .executeTakeFirst();

  if (!env?.prCommentId || !env.prBranch) return;

  const [statuses, frostDomain] = await Promise.all([
    getEnvironmentServiceStatuses(environmentId),
    getSetting("domain"),
  ]);

  const body = buildPRCommentBody({
    services: statuses,
    projectId: env.projectId,
    environmentId,
    frostDomain,
  });

  await updatePRComment(repoUrl, env.prCommentId, body);
}
