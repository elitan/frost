import { oc } from "@orpc/contract";
import { z } from "zod";
import {
  deploymentsSchema,
  servicePublicPortProxyProtocolSchema,
  servicePublicPortsSchema,
  servicesSchema,
} from "@/lib/db-schemas";
import {
  SCALE_TO_ZERO_MAX_MINUTES,
  SCALE_TO_ZERO_MIN_MINUTES,
} from "@/lib/scale-to-zero-config";
import {
  envVarSchema,
  serviceWithDeploymentSchema,
  volumeConfigSchema,
} from "./shared";

const volumeInfoSchema = z.object({
  name: z.string(),
  path: z.string(),
  sizeBytes: z.number().nullable(),
});

const servicePublicPortWithStatusSchema = servicePublicPortsSchema.extend({
  active: z.boolean(),
  redeployRequired: z.boolean(),
  gatewayIp: z.string().nullable().optional(),
});

const endpointProbeResultSchema = z.object({
  target: z.string(),
  outcome: z.enum([
    "tls_ok",
    "responded",
    "open",
    "early_close",
    "refused",
    "failed",
    "unavailable",
  ]),
  latencyMs: z.number(),
  detail: z.string(),
});

const publicPortDiagnosticResultSchema = z.object({
  portId: z.string(),
  hostPort: z.number().int(),
  containerPort: z.number().int(),
  proxyProtocol: servicePublicPortProxyProtocolSchema,
  probeMode: z.enum(["tcp", "tls"]),
  gatewayListening: z.boolean(),
  gatewayIp: z.string().nullable(),
  publishedRoute: endpointProbeResultSchema.nullable(),
  containerLoopback: endpointProbeResultSchema.nullable(),
  verdict: z.enum([
    "healthy",
    "open_no_banner",
    "gateway_rejected",
    "backend_failed",
    "listener_inactive",
  ]),
  summary: z.string(),
  failedConnection: z.string().nullable(),
  guidance: z.array(z.string()),
});

export const servicesContract = {
  get: oc
    .route({ method: "GET", path: "/services/{serviceId}" })
    .input(z.object({ serviceId: z.string() }))
    .output(serviceWithDeploymentSchema),

  list: oc
    .route({ method: "GET", path: "/environments/{environmentId}/services" })
    .input(z.object({ environmentId: z.string() }))
    .output(z.array(serviceWithDeploymentSchema)),

  create: oc
    .route({ method: "POST", path: "/environments/{environmentId}/services" })
    .input(
      z.object({
        environmentId: z.string(),
        name: z.string().min(1),
        hostname: z
          .string()
          .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/)
          .optional(),
        deployType: z.enum(["repo", "image"]).default("repo"),
        repoUrl: z.string().optional(),
        branch: z.string().default("main"),
        dockerfilePath: z.string().default("Dockerfile"),
        buildContext: z.string().optional(),
        imageUrl: z.string().optional(),
        envVars: z.array(envVarSchema).default([]),
        containerPort: z.number().int().min(1).max(65535).optional(),
        serviceTemplateId: z.string().optional(),
        healthCheckPath: z.string().optional(),
        healthCheckTimeout: z.number().int().min(1).max(300).optional(),
        memoryLimit: z
          .string()
          .regex(/^\d+[kmg]$/i)
          .optional(),
        cpuLimit: z.number().min(0.1).max(64).optional(),
        shutdownTimeout: z.number().int().min(1).max(300).optional(),
        drainTimeout: z.number().int().min(0).max(300).optional(),
        registryId: z.string().optional(),
        frostFilePath: z.string().optional(),
        replicaCount: z.number().int().min(1).max(10).optional(),
      }),
    )
    .output(servicesSchema),

  update: oc
    .route({ method: "PATCH", path: "/services/{serviceId}" })
    .input(
      z.object({
        serviceId: z.string(),
        name: z.string().min(1).optional(),
        hostname: z
          .string()
          .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/)
          .optional(),
        envVars: z.array(envVarSchema).optional(),
        containerPort: z.number().int().min(1).max(65535).optional(),
        branch: z.string().optional(),
        dockerfilePath: z.string().optional(),
        buildContext: z.string().nullable().optional(),
        repoUrl: z.string().optional(),
        imageUrl: z.string().optional(),
        healthCheckPath: z.string().nullable().optional(),
        healthCheckTimeout: z.number().int().min(1).max(300).optional(),
        autoDeployEnabled: z.boolean().optional(),
        memoryLimit: z
          .string()
          .regex(/^\d+[kmg]$/i)
          .nullable()
          .optional(),
        cpuLimit: z.number().min(0.1).max(64).nullable().optional(),
        shutdownTimeout: z.number().int().min(1).max(300).nullable().optional(),
        drainTimeout: z.number().int().min(0).max(300).nullable().optional(),
        requestTimeout: z.number().int().min(1).max(3600).nullable().optional(),
        scaleToZeroMinutes: z
          .number()
          .int()
          .min(SCALE_TO_ZERO_MIN_MINUTES)
          .max(SCALE_TO_ZERO_MAX_MINUTES)
          .nullable()
          .optional(),
        volumes: z.array(volumeConfigSchema).optional(),
        registryId: z.string().nullable().optional(),
        command: z.string().nullable().optional(),
        frostFilePath: z.string().nullable().optional(),
        replicaCount: z.number().int().min(1).max(10).optional(),
      }),
    )
    .output(servicesSchema),

  delete: oc
    .route({ method: "DELETE", path: "/services/{serviceId}" })
    .input(z.object({ serviceId: z.string() }))
    .output(z.object({ success: z.boolean() })),

  deploy: oc
    .route({ method: "POST", path: "/services/{serviceId}/deploy" })
    .input(z.object({ serviceId: z.string() }))
    .output(z.object({ deploymentId: z.string() })),

  wake: oc
    .route({ method: "POST", path: "/services/{serviceId}/wake" })
    .input(z.object({ serviceId: z.string() }))
    .output(z.object({ success: z.boolean() })),

  sleep: oc
    .route({ method: "POST", path: "/services/{serviceId}/sleep" })
    .input(z.object({ serviceId: z.string() }))
    .output(z.object({ success: z.boolean() })),

  listDeployments: oc
    .route({ method: "GET", path: "/services/{serviceId}/deployments" })
    .input(z.object({ serviceId: z.string() }))
    .output(z.array(deploymentsSchema)),

  getVolumes: oc
    .route({ method: "GET", path: "/services/{serviceId}/volumes" })
    .input(z.object({ serviceId: z.string() }))
    .output(z.array(volumeInfoSchema)),

  listPublicPorts: oc
    .route({ method: "GET", path: "/services/{serviceId}/public-ports" })
    .input(z.object({ serviceId: z.string() }))
    .output(z.array(servicePublicPortWithStatusSchema)),

  addPublicPort: oc
    .route({ method: "POST", path: "/services/{serviceId}/public-ports" })
    .input(
      z.object({
        serviceId: z.string(),
        hostPort: z.number().int().min(1).max(65535),
        containerPort: z.number().int().min(1).max(65535),
        proxyProtocol: servicePublicPortProxyProtocolSchema.default("off"),
      }),
    )
    .output(servicePublicPortWithStatusSchema),

  removePublicPort: oc
    .route({
      method: "DELETE",
      path: "/services/{serviceId}/public-ports/{portId}",
    })
    .input(z.object({ serviceId: z.string(), portId: z.string() }))
    .output(z.object({ success: z.boolean() })),

  diagnosePublicPort: oc
    .route({
      method: "POST",
      path: "/services/{serviceId}/public-ports/{portId}/diagnose",
    })
    .input(
      z.object({
        serviceId: z.string(),
        portId: z.string(),
        mode: z.enum(["auto", "tcp", "tls"]).default("auto"),
        servername: z.string().max(255).optional(),
      }),
    )
    .output(publicPortDiagnosticResultSchema),

  createBatch: oc
    .route({
      method: "POST",
      path: "/environments/{environmentId}/services/batch",
    })
    .input(
      z.object({
        environmentId: z.string(),
        repoUrl: z.string(),
        branch: z.string(),
        services: z.array(
          z.object({
            name: z.string().min(1),
            dockerfilePath: z.string(),
            buildContext: z.string(),
            containerPort: z.number().int().min(1).max(65535).optional(),
            healthCheckPath: z.string().optional(),
            healthCheckTimeout: z.number().int().min(1).max(300).optional(),
            memoryLimit: z
              .string()
              .regex(/^\d+[kmg]$/i)
              .optional(),
            cpuLimit: z.number().min(0.1).max(64).optional(),
            frostFilePath: z.string().optional(),
          }),
        ),
      }),
    )
    .output(
      z.object({
        created: z.array(servicesSchema),
        errors: z.array(
          z.object({
            name: z.string(),
            error: z.string(),
          }),
        ),
      }),
    ),
};
