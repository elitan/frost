import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Selectable } from "kysely";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { Services } from "./db-types";
import { assertPathInside } from "./path-safety";
import {
  SCALE_TO_ZERO_MAX_MINUTES,
  SCALE_TO_ZERO_MIN_MINUTES,
} from "./scale-to-zero-config";

export const frostConfigSchema = z
  .object({
    dockerfile: z.string().optional(),
    port: z.number().int().min(1).max(65535).optional(),
    public_ports: z
      .array(
        z
          .object({
            host_port: z.number().int().min(1).max(65535),
            container_port: z.number().int().min(1).max(65535),
            proxy_protocol: z.enum(["off", "v2"]).optional(),
          })
          .strict(),
      )
      .optional(),
    health_check: z
      .object({
        path: z.string().optional(),
        timeout: z.number().int().min(1).max(300).optional(),
      })
      .strict()
      .optional(),
    resources: z
      .object({
        memory: z
          .string()
          .regex(/^\d+[kmg]$/i)
          .optional(),
        cpu: z.number().min(0.1).max(64).optional(),
      })
      .strict()
      .optional(),
    deploy: z
      .object({
        drain_timeout: z.number().int().min(0).max(300).optional(),
        shutdown_timeout: z.number().int().min(1).max(300).optional(),
        replicas: z.number().int().min(1).max(10).optional(),
        // Minutes without traffic before the service sleeps; false disables.
        scale_to_zero_minutes: z
          .union([
            z
              .number()
              .int()
              .min(SCALE_TO_ZERO_MIN_MINUTES)
              .max(SCALE_TO_ZERO_MAX_MINUTES),
            z.literal(false),
          ])
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type FrostConfig = z.infer<typeof frostConfigSchema>;

export function parseFrostConfig(content: string): FrostConfig {
  const parsed = parseYaml(content);
  return frostConfigSchema.parse(parsed);
}

export type FrostConfigResult =
  | {
      found: false;
      error?: undefined;
      config?: undefined;
      filename?: undefined;
    }
  | { found: true; error: string; config?: undefined; filename?: undefined }
  | { found: true; error?: undefined; config: FrostConfig; filename: string };

export function loadFrostConfig(
  repoPath: string,
  frostFilePath: string,
): FrostConfigResult {
  const root = resolve(repoPath);
  const basePath = frostFilePath.replace(/\.(yaml|yml)$/, "");
  const yamlPath = resolve(root, `${basePath}.yaml`);
  const ymlPath = resolve(root, `${basePath}.yml`);

  try {
    assertPathInside(root, yamlPath, "Frost config path", frostFilePath);
    assertPathInside(root, ymlPath, "Frost config path", frostFilePath);
  } catch (err) {
    return {
      found: true,
      error: err instanceof Error ? err.message : "Invalid frost config path",
    };
  }

  const yamlExists = existsSync(yamlPath);
  const ymlExists = existsSync(ymlPath);

  if (yamlExists && ymlExists) {
    return {
      found: true,
      error: `Both ${basePath}.yaml and ${basePath}.yml exist. Remove one.`,
    };
  }

  if (!yamlExists && !ymlExists) {
    return { found: false };
  }

  const filePath = yamlExists ? yamlPath : ymlPath;
  const filename = yamlExists ? `${basePath}.yaml` : `${basePath}.yml`;

  let content: string;
  try {
    content = readFileSync(filePath, "utf-8");
  } catch (err: any) {
    return { found: true, error: `Failed to read config: ${err.message}` };
  }

  if (!content.trim()) {
    return { found: false };
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(content);
  } catch (err: any) {
    return { found: true, error: `Invalid YAML: ${err.message}` };
  }

  if (parsed === null || parsed === undefined) {
    return { found: false };
  }

  const result = frostConfigSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    return { found: true, error: issues };
  }

  return { found: true, config: result.data, filename };
}

type EffectiveService = Pick<
  Selectable<Services>,
  | "dockerfilePath"
  | "containerPort"
  | "healthCheckPath"
  | "healthCheckTimeout"
  | "memoryLimit"
  | "cpuLimit"
  | "drainTimeout"
  | "shutdownTimeout"
  | "replicaCount"
  | "scaleToZeroMinutes"
>;

function hasVolumes(volumes: string | null | undefined): boolean {
  if (!volumes) return false;
  try {
    const parsed = JSON.parse(volumes);
    return Array.isArray(parsed) ? parsed.length > 0 : true;
  } catch {
    return volumes !== "[]";
  }
}

function resolveScaleToZeroMinutes(
  configValue: number | false | undefined,
  serviceValue: number | null,
): number | null {
  if (configValue === undefined) return serviceValue;
  if (configValue === false) return null;
  return configValue;
}

export function mergeConfigWithService<
  T extends EffectiveService & { volumes?: string | null },
>(service: T, config: FrostConfig): T {
  const merged: T = {
    ...service,
    dockerfilePath: config.dockerfile ?? service.dockerfilePath,
    containerPort: config.port ?? service.containerPort,
    healthCheckPath: config.health_check?.path ?? service.healthCheckPath,
    healthCheckTimeout:
      config.health_check?.timeout ?? service.healthCheckTimeout,
    memoryLimit: config.resources?.memory ?? service.memoryLimit,
    cpuLimit: config.resources?.cpu ?? service.cpuLimit,
    drainTimeout: config.deploy?.drain_timeout ?? service.drainTimeout,
    shutdownTimeout: config.deploy?.shutdown_timeout ?? service.shutdownTimeout,
    replicaCount: config.deploy?.replicas ?? service.replicaCount,
    scaleToZeroMinutes: resolveScaleToZeroMinutes(
      config.deploy?.scale_to_zero_minutes,
      service.scaleToZeroMinutes,
    ),
  };

  if ((merged.replicaCount ?? 1) > 1 && hasVolumes(service.volumes)) {
    throw new Error(
      `frost.yaml: deploy.replicas=${merged.replicaCount} is not allowed for services with volumes (volumes cannot be shared between replicas)`,
    );
  }

  return merged;
}
