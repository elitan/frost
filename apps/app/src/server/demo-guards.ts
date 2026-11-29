import { ORPCError } from "@orpc/server";
import { db } from "@/lib/db";
import {
  DEMO_MODE_LIMITS,
  type DemoResourceLimitInput,
  getDemoModeBlockedMessage,
  getDemoResourceLimitError,
  isDemoMode,
  isLocalRepoUrl,
} from "@/lib/demo-mode";

function throwDemoError(message: string): never {
  throw new ORPCError("BAD_REQUEST", { message });
}

export function assertDemoWriteAllowed(target: string): void {
  if (!isDemoMode()) return;
  throwDemoError(getDemoModeBlockedMessage(target));
}

export function assertDemoRepoUrlAllowed(
  repoUrl: string | null | undefined,
): void {
  if (!isDemoMode() || !repoUrl) return;
  if (isLocalRepoUrl(repoUrl)) {
    throwDemoError(getDemoModeBlockedMessage("local repository paths"));
  }
}

export async function assertDemoProjectCreateAllowed(): Promise<void> {
  if (!isDemoMode()) return;

  const row = await db
    .selectFrom("projects")
    .select(db.fn.count("id").as("count"))
    .executeTakeFirst();
  const count = Number(row?.count ?? 0);

  if (count >= DEMO_MODE_LIMITS.maxProjects) {
    throwDemoError(
      `demo limit reached: max ${DEMO_MODE_LIMITS.maxProjects} projects`,
    );
  }
}

export async function assertDemoEnvironmentCreateAllowed(
  projectId: string,
): Promise<void> {
  if (!isDemoMode()) return;

  const row = await db
    .selectFrom("environments")
    .select(db.fn.count("id").as("count"))
    .where("projectId", "=", projectId)
    .executeTakeFirst();
  const count = Number(row?.count ?? 0);

  if (count >= DEMO_MODE_LIMITS.maxEnvironmentsPerProject) {
    throwDemoError(
      `demo limit reached: max ${DEMO_MODE_LIMITS.maxEnvironmentsPerProject} environments per project`,
    );
  }
}

export async function assertDemoServiceCreateAllowed(
  environmentId: string,
  requestedCount = 1,
): Promise<void> {
  if (!isDemoMode()) return;

  const row = await db
    .selectFrom("services")
    .select(db.fn.count("id").as("count"))
    .where("environmentId", "=", environmentId)
    .executeTakeFirst();
  const count = Number(row?.count ?? 0);

  if (count + requestedCount > DEMO_MODE_LIMITS.maxServicesPerEnvironment) {
    throwDemoError(
      `demo limit reached: max ${DEMO_MODE_LIMITS.maxServicesPerEnvironment} services per environment`,
    );
  }
}

export function assertDemoResourceLimits(input: DemoResourceLimitInput): void {
  const error = getDemoResourceLimitError(input);
  if (error) {
    throwDemoError(error);
  }
}

export async function assertDemoDeployRateLimit(
  serviceId: string,
): Promise<void> {
  if (!isDemoMode()) return;

  const fromTimestamp = Date.now() - DEMO_MODE_LIMITS.deployWindowMs;
  const row = await db
    .selectFrom("deployments")
    .select(db.fn.count("id").as("count"))
    .where("serviceId", "=", serviceId)
    .where("createdAt", ">=", fromTimestamp)
    .executeTakeFirst();
  const count = Number(row?.count ?? 0);

  if (count >= DEMO_MODE_LIMITS.deploysPerServiceWindow) {
    throwDemoError(
      `demo limit reached: max ${DEMO_MODE_LIMITS.deploysPerServiceWindow} deploys per service per 10 minutes`,
    );
  }
}
