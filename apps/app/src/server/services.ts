import { ORPCError } from "@orpc/server";
import type { Selectable } from "kysely";
import { db } from "@/lib/db";
import type { Services } from "@/lib/db-types";
import { deployService } from "@/lib/deployer";
import {
  addLatestDeploymentsWithRuntimeStatus,
  addLatestDeploymentWithRuntimeStatus,
} from "@/lib/deployment-runtime";
import { syncCaddyConfig } from "@/lib/domains";
import { cleanupService } from "@/lib/lifecycle";
import {
  addServicePublicPort,
  diagnoseServicePublicPort,
  hasServicePublicPorts,
  listServicePublicPortsWithStatus,
  removeServicePublicPort,
  ServicePublicPortConflictError,
  ServicePublicPortValidationError,
} from "@/lib/service-public-ports";
import {
  ensureServiceAwake,
  ServiceWakeError,
  sleepService,
} from "@/lib/service-scale-to-zero";
import {
  isUserFacingServiceType,
  type ServiceType,
  USER_FACING_SERVICE_TYPES,
} from "@/lib/service-visibility";
import { createService } from "@/lib/services";
import { slugifyWithFallback } from "@/lib/slugify";
import { getTemplate, resolveTemplateServices } from "@/lib/templates";
import { buildVolumeName, getVolumeSize } from "@/lib/volumes";
import {
  assertDemoDeployRateLimit,
  assertDemoRepoUrlAllowed,
  assertDemoResourceLimits,
  assertDemoServiceCreateAllowed,
  assertDemoWriteAllowed,
} from "./demo-guards";
import { os } from "./orpc";

async function assertRegistryExists(registryId: string): Promise<void> {
  const registry = await db
    .selectFrom("registries")
    .select("id")
    .where("id", "=", registryId)
    .executeTakeFirst();
  if (!registry) {
    throw new ORPCError("BAD_REQUEST", { message: "Registry not found" });
  }
}

function assertUserService(service: { serviceType: ServiceType }): void {
  if (!isUserFacingServiceType(service.serviceType)) {
    throw new ORPCError("NOT_FOUND", { message: "Service not found" });
  }
}

export const services = {
  get: os.services.get.handler(async ({ input }) => {
    const service = await db
      .selectFrom("services")
      .selectAll()
      .where("id", "=", input.serviceId)
      .executeTakeFirst();

    if (!service) {
      throw new ORPCError("NOT_FOUND", { message: "Service not found" });
    }
    assertUserService(service);

    return addLatestDeploymentWithRuntimeStatus(service);
  }),

  list: os.services.list.handler(async ({ input }) => {
    const services = await db
      .selectFrom("services")
      .selectAll()
      .where("environmentId", "=", input.environmentId)
      .where("serviceType", "in", USER_FACING_SERVICE_TYPES)
      .execute();

    return addLatestDeploymentsWithRuntimeStatus(services);
  }),

  create: os.services.create.handler(async ({ input }) => {
    if (input.deployType === "repo" && !input.repoUrl) {
      throw new ORPCError("BAD_REQUEST", {
        message: "repoUrl is required for repo deployments",
      });
    }
    if (
      input.deployType === "image" &&
      !input.imageUrl &&
      !input.serviceTemplateId
    ) {
      throw new ORPCError("BAD_REQUEST", {
        message: "imageUrl is required for image deployments",
      });
    }

    const environment = await db
      .selectFrom("environments")
      .selectAll()
      .where("id", "=", input.environmentId)
      .executeTakeFirst();

    if (!environment) {
      throw new ORPCError("NOT_FOUND", { message: "Environment not found" });
    }

    const project = await db
      .selectFrom("projects")
      .select(["id", "name", "hostname"])
      .where("id", "=", environment.projectId)
      .executeTakeFirst();

    if (!project) {
      throw new ORPCError("NOT_FOUND", { message: "Project not found" });
    }

    await assertDemoServiceCreateAllowed(input.environmentId);
    assertDemoRepoUrlAllowed(input.repoUrl);
    assertDemoResourceLimits({
      cpuLimit: input.cpuLimit,
      memoryLimit: input.memoryLimit,
      replicaCount: input.replicaCount,
    });

    const existing = await db
      .selectFrom("services")
      .select("id")
      .where("environmentId", "=", input.environmentId)
      .where("name", "=", input.name)
      .executeTakeFirst();

    if (existing) {
      throw new ORPCError("CONFLICT", {
        message: "Service with this name already exists in environment",
      });
    }

    const hostname =
      input.hostname ?? slugifyWithFallback(input.name, "service");

    const existingHostname = await db
      .selectFrom("services")
      .select("id")
      .where("environmentId", "=", input.environmentId)
      .where("hostname", "=", hostname)
      .executeTakeFirst();

    if (existingHostname) {
      throw new ORPCError("CONFLICT", {
        message: "Service with this hostname already exists in environment",
      });
    }

    const projectHostname =
      project.hostname ?? slugifyWithFallback(project.name, "project");
    const envName =
      environment.type === "production"
        ? undefined
        : slugifyWithFallback(environment.name, "env");

    if (input.deployType === "image" && input.registryId) {
      await assertRegistryExists(input.registryId);
    }

    let service: Selectable<Services>;

    if (input.serviceTemplateId) {
      const template = getTemplate(input.serviceTemplateId);
      if (!template) {
        throw new ORPCError("BAD_REQUEST", {
          message: "Unknown service template",
        });
      }
      if (template.type !== "service") {
        throw new ORPCError("BAD_REQUEST", {
          message: "Template is not a service template",
        });
      }
      const resolved = resolveTemplateServices(template);
      const serviceConfig = resolved[0];

      assertDemoResourceLimits({ replicaCount: 1 });

      service = await createService({
        environmentId: input.environmentId,
        name: input.name,
        hostname,
        deployType: "image",
        imageUrl: serviceConfig.image,
        envVars: serviceConfig.envVars,
        containerPort: serviceConfig.port,
        healthCheckPath: serviceConfig.healthCheckPath,
        healthCheckTimeout: serviceConfig.healthCheckTimeout,
        volumes: serviceConfig.volumes,
        command: serviceConfig.command,
        icon: serviceConfig.icon,
        wildcardDomain: { projectHostname, environmentName: envName },
      });
    } else {
      service = await createService({
        environmentId: input.environmentId,
        name: input.name,
        hostname,
        deployType: input.deployType,
        repoUrl: input.deployType === "repo" ? input.repoUrl : null,
        branch: input.deployType === "repo" ? input.branch : null,
        dockerfilePath:
          input.deployType === "repo" ? input.dockerfilePath : null,
        buildContext: input.deployType === "repo" ? input.buildContext : null,
        imageUrl: input.deployType === "image" ? input.imageUrl : null,
        registryId: input.deployType === "image" ? input.registryId : null,
        envVars: input.envVars,
        containerPort: input.containerPort,
        healthCheckPath: input.healthCheckPath,
        healthCheckTimeout: input.healthCheckTimeout,
        memoryLimit: input.memoryLimit,
        cpuLimit: input.cpuLimit,
        shutdownTimeout: input.shutdownTimeout,
        drainTimeout: input.drainTimeout,
        autoDeploy: input.deployType === "repo",
        frostFilePath: input.deployType === "repo" ? input.frostFilePath : null,
        replicaCount: input.replicaCount,
        wildcardDomain: { projectHostname, environmentName: envName },
      });
    }

    deployService(service.id).catch((err) => {
      console.error(`Auto-deploy failed for service ${service.id}:`, err);
    });

    return service;
  }),

  update: os.services.update.handler(async ({ input }) => {
    const service = await db
      .selectFrom("services")
      .selectAll()
      .where("id", "=", input.serviceId)
      .executeTakeFirst();

    if (!service) {
      throw new ORPCError("NOT_FOUND", { message: "Service not found" });
    }
    assertUserService(service);

    assertDemoRepoUrlAllowed(input.repoUrl);
    assertDemoResourceLimits({
      cpuLimit: input.cpuLimit,
      memoryLimit: input.memoryLimit,
      replicaCount: input.replicaCount,
    });

    if (input.name !== undefined && input.name !== service.name) {
      const existingName = await db
        .selectFrom("services")
        .select("id")
        .where("environmentId", "=", service.environmentId)
        .where("name", "=", input.name)
        .where("id", "!=", input.serviceId)
        .executeTakeFirst();

      if (existingName) {
        throw new ORPCError("CONFLICT", {
          message: "Service with this name already exists in environment",
        });
      }
    }

    if (input.registryId) {
      await assertRegistryExists(input.registryId);
    }

    const nextVolumes =
      input.volumes ??
      (service.volumes
        ? (JSON.parse(service.volumes) as { name: string; path: string }[])
        : []);
    const nextReplicas = input.replicaCount ?? service.replicaCount;
    if (nextReplicas > 1 && nextVolumes.length > 0) {
      throw new ORPCError("BAD_REQUEST", {
        message: "Cannot use replicas with volumes",
      });
    }

    if (input.hostname !== undefined) {
      const existingHostname = await db
        .selectFrom("services")
        .select("id")
        .where("environmentId", "=", service.environmentId)
        .where("hostname", "=", input.hostname)
        .where("id", "!=", input.serviceId)
        .executeTakeFirst();

      if (existingHostname) {
        throw new ORPCError("CONFLICT", {
          message: "Service with this hostname already exists in environment",
        });
      }
    }

    const updates: Record<string, unknown> = {};
    if (input.name !== undefined) updates.name = input.name;
    if (input.hostname !== undefined) updates.hostname = input.hostname;
    if (input.envVars !== undefined)
      updates.envVars = JSON.stringify(input.envVars);
    if (input.containerPort !== undefined)
      updates.containerPort = input.containerPort;
    if (service.deployType === "repo") {
      if (input.branch !== undefined) updates.branch = input.branch;
      if (input.dockerfilePath !== undefined)
        updates.dockerfilePath = input.dockerfilePath;
      if (input.buildContext !== undefined)
        updates.buildContext = input.buildContext;
      if (input.repoUrl !== undefined) updates.repoUrl = input.repoUrl;
    }
    if (service.deployType === "image" && input.imageUrl !== undefined) {
      updates.imageUrl = input.imageUrl;
    }
    if (input.healthCheckPath !== undefined)
      updates.healthCheckPath = input.healthCheckPath;
    if (input.healthCheckTimeout !== undefined)
      updates.healthCheckTimeout = input.healthCheckTimeout;
    if (input.autoDeployEnabled !== undefined)
      updates.autoDeploy = input.autoDeployEnabled;
    if (input.memoryLimit !== undefined)
      updates.memoryLimit = input.memoryLimit;
    if (input.cpuLimit !== undefined) updates.cpuLimit = input.cpuLimit;
    if (input.shutdownTimeout !== undefined)
      updates.shutdownTimeout = input.shutdownTimeout;
    if (input.drainTimeout !== undefined)
      updates.drainTimeout = input.drainTimeout;
    if (input.requestTimeout !== undefined)
      updates.requestTimeout = input.requestTimeout;
    if (input.scaleToZeroMinutes !== undefined) {
      if (
        input.scaleToZeroMinutes !== null &&
        (await hasServicePublicPorts(input.serviceId))
      ) {
        throw new ORPCError("BAD_REQUEST", {
          message: "Remove public TCP ports before enabling scale-to-zero",
        });
      }
      updates.scaleToZeroMinutes = input.scaleToZeroMinutes;
    }
    if (input.volumes !== undefined)
      updates.volumes = JSON.stringify(input.volumes);
    if (input.registryId !== undefined) updates.registryId = input.registryId;
    if (input.command !== undefined) updates.command = input.command;
    if (service.deployType === "repo" && input.frostFilePath !== undefined) {
      updates.frostFilePath = input.frostFilePath;
    }
    if (input.replicaCount !== undefined) {
      updates.replicaCount = input.replicaCount;
    }

    if (Object.keys(updates).length > 0) {
      await db
        .updateTable("services")
        .set(updates)
        .where("id", "=", input.serviceId)
        .execute();
    }

    const updated = await db
      .selectFrom("services")
      .selectAll()
      .where("id", "=", input.serviceId)
      .executeTakeFirst();

    if (!updated) {
      throw new ORPCError("NOT_FOUND", { message: "Service not found" });
    }

    return updated;
  }),

  delete: os.services.delete.handler(async ({ input }) => {
    const service = await db
      .selectFrom("services")
      .select(["id", "serviceType"])
      .where("id", "=", input.serviceId)
      .executeTakeFirst();

    if (!service) {
      throw new ORPCError("NOT_FOUND", { message: "Service not found" });
    }
    assertUserService(service);

    await cleanupService(input.serviceId);
    await db.deleteFrom("services").where("id", "=", input.serviceId).execute();

    try {
      await syncCaddyConfig();
    } catch {}

    return { success: true };
  }),

  deploy: os.services.deploy.handler(async ({ input }) => {
    const service = await db
      .selectFrom("services")
      .select(["id", "serviceType"])
      .where("id", "=", input.serviceId)
      .executeTakeFirst();

    if (!service) {
      throw new ORPCError("NOT_FOUND", { message: "Service not found" });
    }
    assertUserService(service);

    await assertDemoDeployRateLimit(input.serviceId);

    const deploymentId = await deployService(input.serviceId);
    return { deploymentId };
  }),

  wake: os.services.wake.handler(async ({ input }) => {
    const service = await db
      .selectFrom("services")
      .select(["id", "serviceType"])
      .where("id", "=", input.serviceId)
      .executeTakeFirst();

    if (!service) {
      throw new ORPCError("NOT_FOUND", { message: "Service not found" });
    }
    assertUserService(service);

    try {
      await ensureServiceAwake(input.serviceId);
    } catch (error) {
      if (error instanceof ServiceWakeError) {
        throw new ORPCError("CONFLICT", { message: error.message });
      }
      throw error;
    }
    return { success: true };
  }),

  sleep: os.services.sleep.handler(async ({ input }) => {
    const service = await db
      .selectFrom("services")
      .select(["id", "serviceType", "sleepingSince"])
      .where("id", "=", input.serviceId)
      .executeTakeFirst();

    if (!service) {
      throw new ORPCError("NOT_FOUND", { message: "Service not found" });
    }
    assertUserService(service);

    if (service.sleepingSince !== null) {
      return { success: true };
    }
    const slept = await sleepService(input.serviceId, { force: true });
    if (!slept) {
      throw new ORPCError("CONFLICT", {
        message: "Service has no running deployment to put to sleep",
      });
    }
    return { success: true };
  }),

  listDeployments: os.services.listDeployments.handler(async ({ input }) => {
    const service = await db
      .selectFrom("services")
      .select(["id", "serviceType"])
      .where("id", "=", input.serviceId)
      .executeTakeFirst();

    if (!service) {
      throw new ORPCError("NOT_FOUND", { message: "Service not found" });
    }
    assertUserService(service);

    return db
      .selectFrom("deployments")
      .selectAll()
      .where("serviceId", "=", input.serviceId)
      .orderBy("createdAt", "desc")
      .limit(20)
      .execute();
  }),

  getVolumes: os.services.getVolumes.handler(async ({ input }) => {
    const service = await db
      .selectFrom("services")
      .select(["volumes", "serviceType"])
      .where("id", "=", input.serviceId)
      .executeTakeFirst();

    if (!service) {
      throw new ORPCError("NOT_FOUND", { message: "Service not found" });
    }
    assertUserService(service);

    if (!service.volumes || service.volumes === "[]") {
      return [];
    }

    const volumeConfig = JSON.parse(service.volumes) as {
      name: string;
      path: string;
    }[];

    return Promise.all(
      volumeConfig.map(async (v) => {
        const dockerVolumeName = buildVolumeName(input.serviceId, v.name);
        const sizeBytes = await getVolumeSize(dockerVolumeName);
        return { name: v.name, path: v.path, sizeBytes };
      }),
    );
  }),

  listPublicPorts: os.services.listPublicPorts.handler(async ({ input }) => {
    const service = await db
      .selectFrom("services")
      .select(["id", "serviceType"])
      .where("id", "=", input.serviceId)
      .executeTakeFirst();

    if (!service) {
      throw new ORPCError("NOT_FOUND", { message: "Service not found" });
    }
    assertUserService(service);

    return listServicePublicPortsWithStatus(input.serviceId);
  }),

  addPublicPort: os.services.addPublicPort.handler(async ({ input }) => {
    assertDemoWriteAllowed("public TCP ports");

    const service = await db
      .selectFrom("services")
      .select(["id", "serviceType"])
      .where("id", "=", input.serviceId)
      .executeTakeFirst();

    if (!service) {
      throw new ORPCError("NOT_FOUND", { message: "Service not found" });
    }
    assertUserService(service);

    try {
      return await addServicePublicPort(input.serviceId, {
        hostPort: input.hostPort,
        containerPort: input.containerPort,
        proxyProtocol: input.proxyProtocol,
      });
    } catch (error) {
      if (error instanceof ServicePublicPortConflictError) {
        throw new ORPCError("CONFLICT", { message: error.message });
      }
      if (error instanceof ServicePublicPortValidationError) {
        throw new ORPCError("BAD_REQUEST", { message: error.message });
      }
      throw error;
    }
  }),

  removePublicPort: os.services.removePublicPort.handler(async ({ input }) => {
    assertDemoWriteAllowed("public TCP ports");

    const service = await db
      .selectFrom("services")
      .select(["id", "serviceType"])
      .where("id", "=", input.serviceId)
      .executeTakeFirst();

    if (!service) {
      throw new ORPCError("NOT_FOUND", { message: "Service not found" });
    }
    assertUserService(service);

    const removed = await removeServicePublicPort(
      input.serviceId,
      input.portId,
    );
    if (!removed) {
      throw new ORPCError("NOT_FOUND", { message: "Public port not found" });
    }

    return { success: true };
  }),

  diagnosePublicPort: os.services.diagnosePublicPort.handler(
    async ({ input }) => {
      const service = await db
        .selectFrom("services")
        .select(["id", "serviceType"])
        .where("id", "=", input.serviceId)
        .executeTakeFirst();

      if (!service) {
        throw new ORPCError("NOT_FOUND", { message: "Service not found" });
      }
      assertUserService(service);

      const result = await diagnoseServicePublicPort(
        input.serviceId,
        input.portId,
        {
          mode: input.mode,
          servername: input.servername,
        },
      );
      if (!result) {
        throw new ORPCError("NOT_FOUND", { message: "Public port not found" });
      }

      return result;
    },
  ),

  createBatch: os.services.createBatch.handler(async ({ input }) => {
    const environment = await db
      .selectFrom("environments")
      .selectAll()
      .where("id", "=", input.environmentId)
      .executeTakeFirst();

    if (!environment) {
      throw new ORPCError("NOT_FOUND", { message: "Environment not found" });
    }

    const project = await db
      .selectFrom("projects")
      .select(["id", "name", "hostname"])
      .where("id", "=", environment.projectId)
      .executeTakeFirst();

    if (!project) {
      throw new ORPCError("NOT_FOUND", { message: "Project not found" });
    }

    await assertDemoServiceCreateAllowed(
      input.environmentId,
      input.services.length,
    );
    assertDemoRepoUrlAllowed(input.repoUrl);
    for (const svc of input.services) {
      assertDemoResourceLimits({
        cpuLimit: svc.cpuLimit,
        memoryLimit: svc.memoryLimit,
        replicaCount: 1,
      });
    }

    const existingServices = await db
      .selectFrom("services")
      .select(["name", "hostname"])
      .where("environmentId", "=", input.environmentId)
      .execute();

    const existingNames = new Set(existingServices.map((s) => s.name));
    const existingHostnames = new Set(
      existingServices
        .map((s) => s.hostname)
        .filter((h): h is string => h !== null),
    );

    function generateUniqueName(
      baseName: string,
      usedNames: Set<string>,
    ): string {
      if (!usedNames.has(baseName)) return baseName;
      let counter = 2;
      while (usedNames.has(`${baseName}-${counter}`)) counter++;
      return `${baseName}-${counter}`;
    }

    const projectHostname =
      project.hostname ?? slugifyWithFallback(project.name, "project");
    const envName =
      environment.type === "production"
        ? undefined
        : slugifyWithFallback(environment.name, "env");

    const usedNames = new Set(existingNames);
    const usedHostnames = new Set(existingHostnames);

    const created: Selectable<Services>[] = [];
    const errors: { name: string; error: string }[] = [];

    for (const svc of input.services) {
      const uniqueName = generateUniqueName(svc.name, usedNames);
      const hostname = slugifyWithFallback(uniqueName, "service");
      const uniqueHostname = generateUniqueName(hostname, usedHostnames);

      usedNames.add(uniqueName);
      usedHostnames.add(uniqueHostname);

      try {
        const service = await createService({
          environmentId: input.environmentId,
          name: uniqueName,
          hostname: uniqueHostname,
          deployType: "repo",
          repoUrl: input.repoUrl,
          branch: input.branch,
          dockerfilePath: svc.dockerfilePath,
          buildContext: svc.buildContext === "." ? null : svc.buildContext,
          containerPort: svc.containerPort,
          healthCheckPath: svc.healthCheckPath,
          healthCheckTimeout: svc.healthCheckTimeout,
          memoryLimit: svc.memoryLimit,
          cpuLimit: svc.cpuLimit,
          frostFilePath: svc.frostFilePath,
          autoDeploy: true,
          wildcardDomain: { projectHostname, environmentName: envName },
        });

        created.push(service);

        deployService(service.id).catch((err) => {
          console.error(`Auto-deploy failed for service ${service.id}:`, err);
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unknown error";
        errors.push({ name: uniqueName, error: message });
      }
    }

    return { created, errors };
  }),
};
