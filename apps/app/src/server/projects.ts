import { ORPCError } from "@orpc/server";
import { getSetting } from "@/lib/auth";
import { buildPostgresConnectionString } from "@/lib/connection-strings";
import {
  createDatabase,
  getDatabaseTargetConnectionInfo,
  listDatabasesWithRuntimeByProjects,
} from "@/lib/database-runtime";
import { db } from "@/lib/db";
import { deployProject, deployService } from "@/lib/deployer";
import {
  addLatestDeploymentSummariesWithRuntimeStatus,
  addLatestDeploymentsWithRuntimeStatus,
} from "@/lib/deployment-runtime";
import { newEnvironmentId, newProjectId } from "@/lib/id";
import { cleanupProject, ProjectDeletionBlockedError } from "@/lib/lifecycle";
import { listObjectStoragesByProjects } from "@/lib/object-storage";
import { getProjectResourceSummary } from "@/lib/project-resource-summary";
import { getPreferredDomain } from "@/lib/service-url";
import { USER_FACING_SERVICE_TYPES } from "@/lib/service-visibility";
import { createService } from "@/lib/services";
import { slugifyWithFallback } from "@/lib/slugify";
import {
  getManagedTemplateDatabases,
  getTemplate,
  resolveTemplateServices,
  type TemplateReferenceValues,
} from "@/lib/templates";
import {
  assertDemoDeployRateLimit,
  assertDemoProjectCreateAllowed,
  assertDemoServiceCreateAllowed,
  assertDemoWriteAllowed,
} from "./demo-guards";
import { os } from "./orpc";

function buildManagedDatabaseReferenceValues(input: {
  host: string;
  port: number;
  username: string;
  password: string;
  database: string;
}): Record<string, string> {
  return {
    HOST: input.host,
    PORT: String(input.port),
    USERNAME: input.username,
    PASSWORD: input.password,
    DATABASE: input.database,
    DATABASE_URL: buildPostgresConnectionString({
      username: input.username,
      password: input.password,
      host: input.host,
      port: input.port,
      database: input.database,
      ssl: true,
    }),
    POSTGRES_USER: input.username,
    POSTGRES_PASSWORD: input.password,
    POSTGRES_DB: input.database,
  };
}

export const projects = {
  list: os.projects.list.handler(async () => {
    const [projectRows, domain] = await Promise.all([
      db.selectFrom("projects").selectAll().execute(),
      getSetting("domain"),
    ]);

    if (projectRows.length === 0) {
      return [];
    }

    const projectIds = projectRows.map((project) => project.id);

    const [productionEnvs, databasesByProject, objectStoragesByProject] =
      await Promise.all([
        db
          .selectFrom("environments")
          .select(["id", "projectId"])
          .where("projectId", "in", projectIds)
          .where("type", "=", "production")
          .execute(),
        listDatabasesWithRuntimeByProjects(projectIds),
        listObjectStoragesByProjects(projectIds, { resolveServerIp: false }),
      ]);

    const productionEnvIdByProjectId = new Map<string, string>();
    for (const env of productionEnvs) {
      if (!productionEnvIdByProjectId.has(env.projectId)) {
        productionEnvIdByProjectId.set(env.projectId, env.id);
      }
    }

    const productionEnvIds = [...productionEnvIdByProjectId.values()];
    const serviceRows =
      productionEnvIds.length > 0
        ? await db
            .selectFrom("services")
            .select([
              "id",
              "environmentId",
              "name",
              "icon",
              "imageUrl",
              "deployType",
              "branch",
              "repoUrl",
              "currentDeploymentId",
              "sleepingSince",
            ])
            .where("environmentId", "in", productionEnvIds)
            .where("serviceType", "in", USER_FACING_SERVICE_TYPES)
            .execute()
        : [];

    const servicesWithDeployments =
      await addLatestDeploymentSummariesWithRuntimeStatus(serviceRows);

    const servicesByEnvId = new Map<string, typeof servicesWithDeployments>();
    const liveServiceIds: string[] = [];
    const envIdByLiveServiceId = new Map<string, string>();

    for (const service of servicesWithDeployments) {
      const envServices = servicesByEnvId.get(service.environmentId);
      if (envServices) {
        envServices.push(service);
      } else {
        servicesByEnvId.set(service.environmentId, [service]);
      }

      if (
        service.runtimeStatus === "online" ||
        service.runtimeStatus === "sleeping"
      ) {
        liveServiceIds.push(service.id);
        envIdByLiveServiceId.set(service.id, service.environmentId);
      }
    }

    const liveDomains =
      liveServiceIds.length > 0
        ? await db
            .selectFrom("domains")
            .select(["serviceId", "domain", "type", "dnsVerified", "isSystem"])
            .where("serviceId", "in", liveServiceIds)
            .orderBy("createdAt", "desc")
            .execute()
        : [];

    const liveDomainsByEnvId = new Map<string, typeof liveDomains>();
    for (const liveDomain of liveDomains) {
      const envId = envIdByLiveServiceId.get(liveDomain.serviceId);
      if (!envId) continue;
      const envDomains = liveDomainsByEnvId.get(envId);
      if (envDomains) {
        envDomains.push(liveDomain);
      } else {
        liveDomainsByEnvId.set(envId, [liveDomain]);
      }
    }

    return projectRows.map((project) => {
      const productionEnvId = productionEnvIdByProjectId.get(project.id);
      const projectServices = productionEnvId
        ? (servicesByEnvId.get(productionEnvId) ?? [])
        : [];
      const databases = databasesByProject.get(project.id) ?? [];
      const objectStorages = objectStoragesByProject.get(project.id) ?? [];

      const resourceSummary = getProjectResourceSummary({
        services: projectServices,
        databases,
        objectStorages,
      });

      let latestDeployment: {
        status: string;
        commitMessage: string | null;
        createdAt: number;
        branch: string | null;
      } | null = null;
      let runningHostPort: number | null = null;

      for (const service of projectServices) {
        const deployment = service.latestDeployment;

        if (deployment?.status === "running" && deployment.hostPort) {
          runningHostPort = deployment.hostPort;
        }

        if (
          deployment &&
          (!latestDeployment ||
            deployment.createdAt > latestDeployment.createdAt)
        ) {
          latestDeployment = {
            status: deployment.status,
            commitMessage: deployment.commitMessage,
            createdAt: deployment.createdAt,
            branch: service.branch,
          };
        }
      }

      const repoUrl = projectServices[0]?.repoUrl ?? null;
      const projectLiveDomains = productionEnvId
        ? (liveDomainsByEnvId.get(productionEnvId) ?? [])
        : [];
      const preferredDomain = getPreferredDomain(projectLiveDomains);

      let runningUrl: string | null = preferredDomain?.domain ?? null;
      if (!runningUrl && runningHostPort) {
        runningUrl = domain
          ? `${domain}:${runningHostPort}`
          : `localhost:${runningHostPort}`;
      }

      return {
        ...project,
        servicesCount: projectServices.length,
        latestDeployment,
        repoUrl,
        runningUrl,
        resourceSummary,
        services: projectServices.map((service) => ({
          id: service.id,
          name: service.name,
          icon: service.icon,
          imageUrl: service.imageUrl,
          deployType: service.deployType,
          runtimeStatus: service.runtimeStatus,
          attentionStatus: service.attentionStatus,
        })),
      };
    });
  }),

  get: os.projects.get.handler(async ({ input }) => {
    const project = await db
      .selectFrom("projects")
      .selectAll()
      .where("id", "=", input.projectId)
      .executeTakeFirst();

    if (!project) {
      throw new ORPCError("NOT_FOUND", { message: "Project not found" });
    }

    const productionEnv = await db
      .selectFrom("environments")
      .select("id")
      .where("projectId", "=", input.projectId)
      .where("type", "=", "production")
      .executeTakeFirst();

    const services = productionEnv
      ? await db
          .selectFrom("services")
          .selectAll()
          .where("environmentId", "=", productionEnv.id)
          .where("serviceType", "in", USER_FACING_SERVICE_TYPES)
          .execute()
      : [];

    const servicesWithDeployments =
      await addLatestDeploymentsWithRuntimeStatus(services);

    return { ...project, services: servicesWithDeployments };
  }),

  create: os.projects.create.handler(async ({ input }) => {
    await assertDemoProjectCreateAllowed();

    let template: ReturnType<typeof getTemplate> | null = null;
    let managedTemplateDatabases: ReturnType<
      typeof getManagedTemplateDatabases
    > = [];

    if (input.templateId) {
      template = getTemplate(input.templateId);
      if (!template) {
        throw new ORPCError("BAD_REQUEST", {
          message: "Unknown template",
        });
      }
      if (template.type !== "project") {
        throw new ORPCError("BAD_REQUEST", {
          message: "Template is not a project template",
        });
      }

      managedTemplateDatabases = getManagedTemplateDatabases(template);
      if (managedTemplateDatabases.length > 0) {
        assertDemoWriteAllowed("database changes");
      }
    }

    const id = newProjectId();
    const now = Date.now();
    const hostname = slugifyWithFallback(input.name, "project");

    await db
      .insertInto("projects")
      .values({
        id,
        name: input.name,
        hostname,
        envVars: JSON.stringify(input.envVars),
        createdAt: now,
      })
      .execute();

    const envId = newEnvironmentId();
    await db
      .insertInto("environments")
      .values({
        id: envId,
        projectId: id,
        name: "production",
        type: "production",
        isEphemeral: false,
        createdAt: now,
      })
      .execute();

    const project = await db
      .selectFrom("projects")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();

    if (!project) {
      throw new ORPCError("INTERNAL_SERVER_ERROR", {
        message: "Failed to create project",
      });
    }

    if (template) {
      const createdServiceIds: string[] = [];
      try {
        const excludedServices = managedTemplateDatabases.map(
          function getName(database) {
            return database.name;
          },
        );
        const templateReferenceValues: TemplateReferenceValues = {};

        for (const databaseTemplate of managedTemplateDatabases) {
          const createdDatabase = await createDatabase({
            projectId: id,
            name: databaseTemplate.name,
            engine: databaseTemplate.engine,
            image: databaseTemplate.image,
          });
          const connection = await getDatabaseTargetConnectionInfo({
            databaseId: createdDatabase.database.id,
            targetId: createdDatabase.target.id,
          });

          templateReferenceValues[databaseTemplate.name] =
            buildManagedDatabaseReferenceValues({
              host: connection.internalHost,
              port: 5432,
              username: connection.username,
              password: connection.password,
              database: connection.database,
            });
        }

        const resolvedTemplateServices = resolveTemplateServices(template, {
          excludeServices: excludedServices,
          referenceValues: templateReferenceValues,
        });

        await assertDemoServiceCreateAllowed(
          envId,
          resolvedTemplateServices.length,
        );

        for (const svc of resolvedTemplateServices) {
          const serviceHostname = slugifyWithFallback(svc.name, "service");

          const service = await createService({
            environmentId: envId,
            name: svc.name,
            hostname: serviceHostname,
            deployType: "image",
            serviceType: svc.isDatabase ? "database" : "app",
            imageUrl: svc.image,
            envVars: svc.envVars,
            containerPort: svc.port,
            healthCheckPath: svc.healthCheckPath,
            healthCheckTimeout: svc.healthCheckTimeout,
            volumes: svc.volumes,
            command: svc.command,
            icon: svc.icon,
            ssl: svc.ssl,
            wildcardDomain: { projectHostname: hostname },
          });

          createdServiceIds.push(service.id);
        }
      } catch (error) {
        await cleanupProject(id);
        throw error;
      }

      for (const serviceId of createdServiceIds) {
        deployService(serviceId).catch((err) => {
          console.error(`Auto-deploy failed for service ${serviceId}:`, err);
        });
      }
    }

    return project;
  }),

  update: os.projects.update.handler(async ({ input }) => {
    const project = await db
      .selectFrom("projects")
      .selectAll()
      .where("id", "=", input.projectId)
      .executeTakeFirst();

    if (!project) {
      throw new ORPCError("NOT_FOUND", { message: "Project not found" });
    }

    const updates: Record<string, unknown> = {};
    if (input.name !== undefined) {
      updates.name = input.name;
    }
    if (input.envVars !== undefined) {
      updates.envVars = JSON.stringify(input.envVars);
    }
    if (input.previewInheritEnvVars !== undefined) {
      updates.previewInheritEnvVars = input.previewInheritEnvVars ? 1 : 0;
    }
    if (input.previewEnvVars !== undefined) {
      updates.previewEnvVars = JSON.stringify(input.previewEnvVars);
    }
    if (input.previewsEnabled !== undefined) {
      updates.previewsEnabled = input.previewsEnabled ? 1 : 0;
    }

    if (Object.keys(updates).length > 0) {
      await db
        .updateTable("projects")
        .set(updates)
        .where("id", "=", input.projectId)
        .execute();
    }

    const updated = await db
      .selectFrom("projects")
      .selectAll()
      .where("id", "=", input.projectId)
      .executeTakeFirst();

    if (!updated) {
      throw new ORPCError("NOT_FOUND", { message: "Project not found" });
    }

    return updated;
  }),

  delete: os.projects.delete.handler(async ({ input }) => {
    try {
      await cleanupProject(input.projectId);
    } catch (error) {
      if (error instanceof ProjectDeletionBlockedError) {
        throw new ORPCError("CONFLICT", { message: error.message });
      }
      throw error;
    }
    return { success: true };
  }),

  deploy: os.projects.deploy.handler(async ({ input }) => {
    const project = await db
      .selectFrom("projects")
      .select("id")
      .where("id", "=", input.projectId)
      .executeTakeFirst();

    if (!project) {
      throw new ORPCError("NOT_FOUND", { message: "Project not found" });
    }

    const services = await db
      .selectFrom("services")
      .innerJoin("environments", "environments.id", "services.environmentId")
      .select("services.id")
      .where("environments.projectId", "=", input.projectId)
      .where("services.serviceType", "in", USER_FACING_SERVICE_TYPES)
      .execute();
    for (const service of services) {
      await assertDemoDeployRateLimit(service.id);
    }

    const deploymentIds = await deployProject(input.projectId);
    return { deploymentIds };
  }),
};
