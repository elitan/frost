import { z } from "zod";
import { DEPLOYMENT_STATUSES, REPLICA_STATUSES } from "./deployment-statuses";

export const migrationsSchema = z.object({
  id: z.number(),
  name: z.string(),
  appliedAt: z.number(),
});

export const newMigrationsSchema = z.object({
  id: z.number().optional(),
  name: z.string(),
  appliedAt: z.number(),
});

export const migrationsUpdateSchema = z.object({
  id: z.number().optional(),
  name: z.string().optional(),
  appliedAt: z.number().optional(),
});

export type Migrations = z.infer<typeof migrationsSchema>;

export type NewMigrations = z.infer<typeof newMigrationsSchema>;

export type MigrationsUpdate = z.infer<typeof migrationsUpdateSchema>;

export const apiKeysSchema = z.object({
  id: z.string(),
  name: z.string(),
  keyPrefix: z.string(),
  keyHash: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
});

export const newApiKeysSchema = z.object({
  id: z.string(),
  name: z.string(),
  keyPrefix: z.string(),
  keyHash: z.string(),
  createdAt: z.string().optional(),
  lastUsedAt: z.string().nullable(),
});

export const apiKeysUpdateSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  keyPrefix: z.string().optional(),
  keyHash: z.string().optional(),
  createdAt: z.string().optional(),
  lastUsedAt: z.string().nullable().optional(),
});

export type ApiKeys = z.infer<typeof apiKeysSchema>;

export type NewApiKeys = z.infer<typeof newApiKeysSchema>;

export type ApiKeysUpdate = z.infer<typeof apiKeysUpdateSchema>;

export const environmentTypeSchema = z.enum([
  "production",
  "preview",
  "manual",
]);

export const environmentsSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  type: environmentTypeSchema,
  prNumber: z.number().nullable(),
  prBranch: z.string().nullable(),
  isEphemeral: z.coerce.boolean().nullable(),
  createdAt: z.number(),
});

export const newEnvironmentsSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  type: environmentTypeSchema.optional(),
  prNumber: z.number().nullable(),
  prBranch: z.string().nullable(),
  isEphemeral: z.coerce.boolean().nullable().optional(),
  createdAt: z.number(),
});

export const environmentsUpdateSchema = z.object({
  id: z.string().optional(),
  projectId: z.string().optional(),
  name: z.string().optional(),
  type: environmentTypeSchema.optional(),
  prNumber: z.number().nullable().optional(),
  prBranch: z.string().nullable().optional(),
  isEphemeral: z.coerce.boolean().nullable().optional(),
  createdAt: z.number().optional(),
});

export type Environments = z.infer<typeof environmentsSchema>;
export type NewEnvironments = z.infer<typeof newEnvironmentsSchema>;
export type EnvironmentsUpdate = z.infer<typeof environmentsUpdateSchema>;

export const deploymentStatusSchema = z.enum(DEPLOYMENT_STATUSES);

export const deploymentsSchema = z.object({
  id: z.string(),
  serviceId: z.string(),
  environmentId: z.string(),
  commitSha: z.string(),
  commitMessage: z.string().nullable(),
  status: deploymentStatusSchema,
  containerId: z.string().nullable(),
  hostPort: z.number().nullable(),
  buildLog: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.number(),
  finishedAt: z.number().nullable(),
  imageName: z.string().nullable(),
  envVarsSnapshot: z.string().nullable(),
  containerPort: z.number().nullable(),
  healthCheckPath: z.string().nullable(),
  healthCheckTimeout: z.number().nullable(),
  volumes: z.string().nullable(),
  rollbackEligible: z.coerce.boolean().nullable(),
  rollbackSourceId: z.string().nullable(),
  gitCommitSha: z.string().nullable(),
  gitBranch: z.string().nullable(),
  trigger: z.string().nullable(),
  triggeredByUsername: z.string().nullable(),
  triggeredByAvatarUrl: z.string().nullable(),
  scaleToZeroMinutes: z.number().nullable(),
});

export const newDeploymentsSchema = z.object({
  id: z.string(),
  serviceId: z.string(),
  environmentId: z.string(),
  commitSha: z.string(),
  commitMessage: z.string().nullable(),
  status: deploymentStatusSchema.optional(),
  containerId: z.string().nullable(),
  hostPort: z.number().nullable(),
  buildLog: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.number(),
  finishedAt: z.number().nullable(),
  imageName: z.string().nullable(),
  envVarsSnapshot: z.string().nullable(),
  containerPort: z.number().nullable(),
  healthCheckPath: z.string().nullable(),
  healthCheckTimeout: z.number().nullable(),
  volumes: z.string().nullable(),
  rollbackEligible: z.coerce.boolean().nullable().optional(),
  rollbackSourceId: z.string().nullable(),
  gitCommitSha: z.string().nullable(),
  gitBranch: z.string().nullable(),
  trigger: z.string().nullable().optional(),
  triggeredByUsername: z.string().nullable().optional(),
  triggeredByAvatarUrl: z.string().nullable().optional(),
  scaleToZeroMinutes: z.number().nullable().optional(),
});

export const deploymentsUpdateSchema = z.object({
  id: z.string().optional(),
  serviceId: z.string().optional(),
  environmentId: z.string().optional(),
  commitSha: z.string().optional(),
  commitMessage: z.string().nullable().optional(),
  status: deploymentStatusSchema.optional(),
  containerId: z.string().nullable().optional(),
  hostPort: z.number().nullable().optional(),
  buildLog: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  createdAt: z.number().optional(),
  finishedAt: z.number().nullable().optional(),
  imageName: z.string().nullable().optional(),
  envVarsSnapshot: z.string().nullable().optional(),
  containerPort: z.number().nullable().optional(),
  healthCheckPath: z.string().nullable().optional(),
  healthCheckTimeout: z.number().nullable().optional(),
  volumes: z.string().nullable().optional(),
  rollbackEligible: z.coerce.boolean().nullable().optional(),
  rollbackSourceId: z.string().nullable().optional(),
  gitCommitSha: z.string().nullable().optional(),
  gitBranch: z.string().nullable().optional(),
  trigger: z.string().nullable().optional(),
  triggeredByUsername: z.string().nullable().optional(),
  triggeredByAvatarUrl: z.string().nullable().optional(),
  scaleToZeroMinutes: z.number().nullable().optional(),
});

export type Deployments = z.infer<typeof deploymentsSchema>;

export type NewDeployments = z.infer<typeof newDeploymentsSchema>;

export type DeploymentsUpdate = z.infer<typeof deploymentsUpdateSchema>;

export const domainsSchema = z.object({
  id: z.string(),
  serviceId: z.string(),
  environmentId: z.string(),
  domain: z.string(),
  type: z.enum(["proxy", "redirect"]),
  redirectTarget: z.string().nullable(),
  redirectCode: z.union([z.literal(301), z.literal(307)]).nullable(),
  dnsVerified: z.coerce.boolean().nullable(),
  sslStatus: z.enum(["pending", "active", "failed"]).nullable(),
  createdAt: z.number(),
  isSystem: z.coerce.boolean().nullable(),
});

export const newDomainsSchema = z.object({
  id: z.string(),
  serviceId: z.string(),
  environmentId: z.string(),
  domain: z.string(),
  type: z.enum(["proxy", "redirect"]).optional(),
  redirectTarget: z.string().nullable(),
  redirectCode: z
    .union([z.literal(301), z.literal(307)])
    .nullable()
    .optional(),
  dnsVerified: z.coerce.boolean().nullable().optional(),
  sslStatus: z.enum(["pending", "active", "failed"]).nullable().optional(),
  createdAt: z.number(),
  isSystem: z.coerce.boolean().nullable().optional(),
});

export const domainsUpdateSchema = z.object({
  id: z.string().optional(),
  serviceId: z.string().optional(),
  environmentId: z.string().optional(),
  domain: z.string().optional(),
  type: z.enum(["proxy", "redirect"]).optional(),
  redirectTarget: z.string().nullable().optional(),
  redirectCode: z
    .union([z.literal(301), z.literal(307)])
    .nullable()
    .optional(),
  dnsVerified: z.coerce.boolean().nullable().optional(),
  sslStatus: z.enum(["pending", "active", "failed"]).nullable().optional(),
  createdAt: z.number().optional(),
  isSystem: z.coerce.boolean().nullable().optional(),
});

export type Domains = z.infer<typeof domainsSchema>;

export type NewDomains = z.infer<typeof newDomainsSchema>;

export type DomainsUpdate = z.infer<typeof domainsUpdateSchema>;

export const githubInstallationsSchema = z.object({
  id: z.string(),
  installationId: z.string(),
  accountLogin: z.string(),
  accountType: z.string(),
  createdAt: z.number(),
});

export const newGithubInstallationsSchema = z.object({
  id: z.string(),
  installationId: z.string(),
  accountLogin: z.string(),
  accountType: z.string().optional(),
  createdAt: z.number(),
});

export const githubInstallationsUpdateSchema = z.object({
  id: z.string().optional(),
  installationId: z.string().optional(),
  accountLogin: z.string().optional(),
  accountType: z.string().optional(),
  createdAt: z.number().optional(),
});

export type GithubInstallations = z.infer<typeof githubInstallationsSchema>;

export type NewGithubInstallations = z.infer<
  typeof newGithubInstallationsSchema
>;

export type GithubInstallationsUpdate = z.infer<
  typeof githubInstallationsUpdateSchema
>;

export const metricsSchema = z.object({
  id: z.number(),
  timestamp: z.number(),
  type: z.string(),
  containerId: z.string().nullable(),
  serviceId: z.string().nullable(),
  cpuPercent: z.number(),
  memoryPercent: z.number(),
  memoryBytes: z.number().nullable(),
  networkRx: z.number().nullable(),
  networkTx: z.number().nullable(),
  diskPercent: z.number().nullable(),
  createdAt: z.string().nullable(),
});

export const newMetricsSchema = z.object({
  id: z.number().optional(),
  timestamp: z.number(),
  type: z.string(),
  containerId: z.string().nullable(),
  serviceId: z.string().nullable(),
  cpuPercent: z.number(),
  memoryPercent: z.number(),
  memoryBytes: z.number().nullable(),
  networkRx: z.number().nullable(),
  networkTx: z.number().nullable(),
  diskPercent: z.number().nullable(),
  createdAt: z.string().nullable().optional(),
});

export const metricsUpdateSchema = z.object({
  id: z.number().optional(),
  timestamp: z.number().optional(),
  type: z.string().optional(),
  containerId: z.string().nullable().optional(),
  serviceId: z.string().nullable().optional(),
  cpuPercent: z.number().optional(),
  memoryPercent: z.number().optional(),
  memoryBytes: z.number().nullable().optional(),
  networkRx: z.number().nullable().optional(),
  networkTx: z.number().nullable().optional(),
  diskPercent: z.number().nullable().optional(),
  createdAt: z.string().nullable().optional(),
});

export type Metrics = z.infer<typeof metricsSchema>;

export type NewMetrics = z.infer<typeof newMetricsSchema>;

export type MetricsUpdate = z.infer<typeof metricsUpdateSchema>;

export const objectStoragesSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  environmentId: z.string(),
  name: z.string(),
  slug: z.string(),
  engine: z.enum(["garage"]),
  runtimeServiceId: z.string(),
  region: z.string(),
  internalEndpoint: z.string(),
  externalEndpoint: z.string().nullable(),
  adminTokenEncrypted: z.string(),
  metricsTokenEncrypted: z.string(),
  createdAt: z.number(),
});

export const newObjectStoragesSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  environmentId: z.string(),
  name: z.string(),
  slug: z.string(),
  engine: z.enum(["garage"]).optional(),
  runtimeServiceId: z.string(),
  region: z.string().optional(),
  internalEndpoint: z.string(),
  externalEndpoint: z.string().nullable(),
  adminTokenEncrypted: z.string(),
  metricsTokenEncrypted: z.string(),
  createdAt: z.number(),
});

export const objectStoragesUpdateSchema = z.object({
  id: z.string().optional(),
  projectId: z.string().optional(),
  environmentId: z.string().optional(),
  name: z.string().optional(),
  slug: z.string().optional(),
  engine: z.enum(["garage"]).optional(),
  runtimeServiceId: z.string().optional(),
  region: z.string().optional(),
  internalEndpoint: z.string().optional(),
  externalEndpoint: z.string().nullable().optional(),
  adminTokenEncrypted: z.string().optional(),
  metricsTokenEncrypted: z.string().optional(),
  createdAt: z.number().optional(),
});

export type ObjectStorages = z.infer<typeof objectStoragesSchema>;

export type NewObjectStorages = z.infer<typeof newObjectStoragesSchema>;

export type ObjectStoragesUpdate = z.infer<typeof objectStoragesUpdateSchema>;

export const objectStorageBucketsSchema = z.object({
  id: z.string(),
  objectStorageId: z.string(),
  garageBucketId: z.string().nullable(),
  name: z.string(),
  createdAt: z.number(),
});

export const newObjectStorageBucketsSchema = z.object({
  id: z.string(),
  objectStorageId: z.string(),
  garageBucketId: z.string().nullable(),
  name: z.string(),
  createdAt: z.number(),
});

export const objectStorageBucketsUpdateSchema = z.object({
  id: z.string().optional(),
  objectStorageId: z.string().optional(),
  garageBucketId: z.string().nullable().optional(),
  name: z.string().optional(),
  createdAt: z.number().optional(),
});

export type ObjectStorageBuckets = z.infer<typeof objectStorageBucketsSchema>;

export type NewObjectStorageBuckets = z.infer<
  typeof newObjectStorageBucketsSchema
>;

export type ObjectStorageBucketsUpdate = z.infer<
  typeof objectStorageBucketsUpdateSchema
>;

export const objectStorageAccessKeyPermissionSchema = z.enum([
  "read-only",
  "read-write",
  "full",
]);

export const objectStorageAccessKeysSchema = z.object({
  id: z.string(),
  objectStorageId: z.string(),
  bucketId: z.string().nullable(),
  accessKeyId: z.string(),
  name: z.string(),
  keyPrefix: z.string(),
  permissions: objectStorageAccessKeyPermissionSchema,
  secretAccessKeyEncrypted: z.string().nullable(),
  createdAt: z.number(),
  revokedAt: z.number().nullable(),
});

export const newObjectStorageAccessKeysSchema = z.object({
  id: z.string(),
  objectStorageId: z.string(),
  bucketId: z.string().nullable(),
  accessKeyId: z.string(),
  name: z.string(),
  keyPrefix: z.string(),
  permissions: objectStorageAccessKeyPermissionSchema,
  secretAccessKeyEncrypted: z.string().nullable(),
  createdAt: z.number(),
  revokedAt: z.number().nullable(),
});

export const objectStorageAccessKeysUpdateSchema = z.object({
  id: z.string().optional(),
  objectStorageId: z.string().optional(),
  bucketId: z.string().nullable().optional(),
  accessKeyId: z.string().optional(),
  name: z.string().optional(),
  keyPrefix: z.string().optional(),
  permissions: objectStorageAccessKeyPermissionSchema.optional(),
  secretAccessKeyEncrypted: z.string().nullable().optional(),
  createdAt: z.number().optional(),
  revokedAt: z.number().nullable().optional(),
});

export type ObjectStorageAccessKeys = z.infer<
  typeof objectStorageAccessKeysSchema
>;

export type NewObjectStorageAccessKeys = z.infer<
  typeof newObjectStorageAccessKeysSchema
>;

export type ObjectStorageAccessKeysUpdate = z.infer<
  typeof objectStorageAccessKeysUpdateSchema
>;

export const projectsSchema = z.object({
  id: z.string(),
  name: z.string(),
  envVars: z.string(),
  createdAt: z.number(),
  hostname: z.string().nullable(),
  previewInheritEnvVars: z.coerce.boolean(),
  previewEnvVars: z.string(),
  previewsEnabled: z.coerce.boolean(),
});

export const newProjectsSchema = z.object({
  id: z.string(),
  name: z.string(),
  envVars: z.string().optional(),
  createdAt: z.number(),
  hostname: z.string().nullable(),
  previewInheritEnvVars: z.coerce.boolean().optional(),
  previewEnvVars: z.string().optional(),
  previewsEnabled: z.coerce.boolean().optional(),
});

export const projectsUpdateSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  envVars: z.string().optional(),
  createdAt: z.number().optional(),
  hostname: z.string().nullable().optional(),
  previewInheritEnvVars: z.coerce.boolean().optional(),
  previewEnvVars: z.string().optional(),
  previewsEnabled: z.coerce.boolean().optional(),
});

export type Projects = z.infer<typeof projectsSchema>;

export type NewProjects = z.infer<typeof newProjectsSchema>;

export type ProjectsUpdate = z.infer<typeof projectsUpdateSchema>;

export const registriesSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  url: z.string().nullable(),
  username: z.string(),
  passwordEncrypted: z.string(),
  createdAt: z.number(),
});

export const newRegistriesSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  url: z.string().nullable(),
  username: z.string(),
  passwordEncrypted: z.string(),
  createdAt: z.number(),
});

export const registriesUpdateSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  type: z.string().optional(),
  url: z.string().nullable().optional(),
  username: z.string().optional(),
  passwordEncrypted: z.string().optional(),
  createdAt: z.number().optional(),
});

export type Registries = z.infer<typeof registriesSchema>;

export type NewRegistries = z.infer<typeof newRegistriesSchema>;

export type RegistriesUpdate = z.infer<typeof registriesUpdateSchema>;

export const registryOutputSchema = registriesSchema.omit({
  passwordEncrypted: true,
});
export type RegistryOutput = z.infer<typeof registryOutputSchema>;

export const servicesSchema = z.object({
  id: z.string(),
  environmentId: z.string(),
  name: z.string(),
  deployType: z.string(),
  serviceType: z.string(),
  repoUrl: z.string().nullable(),
  branch: z.string().nullable(),
  dockerfilePath: z.string().nullable(),
  buildContext: z.string().nullable(),
  imageUrl: z.string().nullable(),
  registryId: z.string().nullable(),
  envVars: z.string(),
  containerPort: z.number().nullable(),
  healthCheckPath: z.string().nullable(),
  healthCheckTimeout: z.number().nullable(),
  autoDeploy: z.coerce.boolean().nullable(),
  volumes: z.string().nullable(),
  tcpProxyPort: z.number().nullable(),
  memoryLimit: z.string().nullable(),
  cpuLimit: z.number().nullable(),
  shutdownTimeout: z.number().nullable(),
  drainTimeout: z.number().nullable(),
  requestTimeout: z.number().nullable(),
  command: z.string().nullable(),
  icon: z.string().nullable(),
  hostname: z.string().nullable(),
  currentDeploymentId: z.string().nullable(),
  frostFilePath: z.string().nullable(),
  replicaCount: z.number(),
  createdAt: z.number(),
  scaleToZeroMinutes: z.number().nullable(),
  lastActivityAt: z.number().nullable(),
  sleepingSince: z.number().nullable(),
});

export const newServicesSchema = z.object({
  id: z.string(),
  environmentId: z.string(),
  name: z.string(),
  deployType: z.string().optional(),
  serviceType: z.string().optional(),
  repoUrl: z.string().nullable(),
  branch: z.string().nullable().optional(),
  dockerfilePath: z.string().nullable().optional(),
  buildContext: z.string().nullable(),
  imageUrl: z.string().nullable(),
  registryId: z.string().nullable(),
  envVars: z.string().optional(),
  containerPort: z.number().nullable().optional(),
  healthCheckPath: z.string().nullable().optional(),
  healthCheckTimeout: z.number().nullable().optional(),
  autoDeploy: z.coerce.boolean().nullable().optional(),
  volumes: z.string().nullable().optional(),
  tcpProxyPort: z.number().nullable().optional(),
  memoryLimit: z.string().nullable(),
  cpuLimit: z.number().nullable(),
  shutdownTimeout: z.number().nullable(),
  drainTimeout: z.number().nullable(),
  requestTimeout: z.number().nullable(),
  command: z.string().nullable(),
  icon: z.string().nullable(),
  hostname: z.string().nullable(),
  currentDeploymentId: z.string().nullable(),
  frostFilePath: z.string().nullable().optional(),
  replicaCount: z.number().optional(),
  createdAt: z.number(),
  scaleToZeroMinutes: z.number().nullable().optional(),
  lastActivityAt: z.number().nullable().optional(),
  sleepingSince: z.number().nullable().optional(),
});

export const servicesUpdateSchema = z.object({
  id: z.string().optional(),
  environmentId: z.string().optional(),
  name: z.string().optional(),
  deployType: z.string().optional(),
  serviceType: z.string().optional(),
  repoUrl: z.string().nullable().optional(),
  branch: z.string().nullable().optional(),
  dockerfilePath: z.string().nullable().optional(),
  buildContext: z.string().nullable().optional(),
  imageUrl: z.string().nullable().optional(),
  registryId: z.string().nullable().optional(),
  envVars: z.string().optional(),
  containerPort: z.number().nullable().optional(),
  healthCheckPath: z.string().nullable().optional(),
  healthCheckTimeout: z.number().nullable().optional(),
  autoDeploy: z.coerce.boolean().nullable().optional(),
  volumes: z.string().nullable().optional(),
  tcpProxyPort: z.number().nullable().optional(),
  memoryLimit: z.string().nullable().optional(),
  cpuLimit: z.number().nullable().optional(),
  shutdownTimeout: z.number().nullable().optional(),
  drainTimeout: z.number().nullable().optional(),
  requestTimeout: z.number().nullable().optional(),
  command: z.string().nullable().optional(),
  icon: z.string().nullable().optional(),
  hostname: z.string().nullable().optional(),
  currentDeploymentId: z.string().nullable().optional(),
  frostFilePath: z.string().nullable().optional(),
  replicaCount: z.number().optional(),
  createdAt: z.number().optional(),
  scaleToZeroMinutes: z.number().nullable().optional(),
  lastActivityAt: z.number().nullable().optional(),
  sleepingSince: z.number().nullable().optional(),
});

export type Services = z.infer<typeof servicesSchema>;

export type NewServices = z.infer<typeof newServicesSchema>;

export type ServicesUpdate = z.infer<typeof servicesUpdateSchema>;

export const replicaStatusSchema = z.enum(REPLICA_STATUSES);

export const replicasSchema = z.object({
  id: z.string(),
  deploymentId: z.string(),
  replicaIndex: z.number(),
  containerId: z.string().nullable(),
  hostPort: z.number().nullable(),
  portMappings: z.string().nullable(),
  status: replicaStatusSchema,
  createdAt: z.number(),
});

export const newReplicasSchema = z.object({
  id: z.string(),
  deploymentId: z.string(),
  replicaIndex: z.number(),
  containerId: z.string().nullable(),
  hostPort: z.number().nullable(),
  portMappings: z.string().nullable().optional(),
  status: replicaStatusSchema.optional(),
  createdAt: z.number().optional(),
});

export const replicasUpdateSchema = z.object({
  id: z.string().optional(),
  deploymentId: z.string().optional(),
  replicaIndex: z.number().optional(),
  containerId: z.string().nullable().optional(),
  hostPort: z.number().nullable().optional(),
  portMappings: z.string().nullable().optional(),
  status: replicaStatusSchema.optional(),
  createdAt: z.number().optional(),
});

export type Replicas = z.infer<typeof replicasSchema>;
export type NewReplicas = z.infer<typeof newReplicasSchema>;
export type ReplicasUpdate = z.infer<typeof replicasUpdateSchema>;

export const servicePublicPortProtocolSchema = z.enum(["tcp"]);
export const servicePublicPortProxyProtocolSchema = z.enum(["off", "v2"]);

export const servicePublicPortsSchema = z.object({
  id: z.string(),
  serviceId: z.string(),
  hostPort: z.number().int().min(1).max(65535),
  containerPort: z.number().int().min(1).max(65535),
  protocol: servicePublicPortProtocolSchema,
  proxyProtocol: servicePublicPortProxyProtocolSchema,
  createdAt: z.number(),
});

export type ServicePublicPort = z.infer<typeof servicePublicPortsSchema>;

export const databasesSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  engine: z.enum(["postgres", "mysql"]),
  provider: z.enum(["postgres-docker", "mysql-docker"]),
  createdAt: z.number(),
});

export const newDatabasesSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  engine: z.enum(["postgres", "mysql"]),
  provider: z.enum(["postgres-docker", "mysql-docker"]),
  createdAt: z.number(),
});

export const databasesUpdateSchema = z.object({
  id: z.string().optional(),
  projectId: z.string().optional(),
  name: z.string().optional(),
  engine: z.enum(["postgres", "mysql"]).optional(),
  provider: z.enum(["postgres-docker", "mysql-docker"]).optional(),
  createdAt: z.number().optional(),
});

export type Databases = z.infer<typeof databasesSchema>;
export type NewDatabases = z.infer<typeof newDatabasesSchema>;
export type DatabasesUpdate = z.infer<typeof databasesUpdateSchema>;

export const databaseTargetsSchema = z.object({
  id: z.string(),
  databaseId: z.string(),
  name: z.string(),
  hostname: z.string(),
  kind: z.enum(["branch", "instance"]),
  sourceTargetId: z.string().nullable(),
  runtimeServiceId: z.string(),
  lifecycleStatus: z.enum(["active", "stopped", "expired"]),
  stoppedReason: z.enum(["idle", "failed"]).nullable(),
  providerRefJson: z.string(),
  ttlValue: z.number().nullable(),
  ttlUnit: z.enum(["hours", "days"]).nullable(),
  scaleToZeroMinutes: z.number().nullable(),
  lastActivityAt: z.number().nullable(),
  runtimeHostPort: z.number().nullable(),
  createdAt: z.number(),
});

export const newDatabaseTargetsSchema = z.object({
  id: z.string(),
  databaseId: z.string(),
  name: z.string(),
  hostname: z.string().optional(),
  kind: z.enum(["branch", "instance"]),
  sourceTargetId: z.string().nullable(),
  runtimeServiceId: z.string(),
  lifecycleStatus: z.enum(["active", "stopped", "expired"]).optional(),
  stoppedReason: z.enum(["idle", "failed"]).nullable(),
  providerRefJson: z.string().optional(),
  ttlValue: z.number().nullable(),
  ttlUnit: z.enum(["hours", "days"]).nullable(),
  scaleToZeroMinutes: z.number().nullable(),
  lastActivityAt: z.number().nullable(),
  runtimeHostPort: z.number().nullable(),
  createdAt: z.number(),
});

export const databaseTargetsUpdateSchema = z.object({
  id: z.string().optional(),
  databaseId: z.string().optional(),
  name: z.string().optional(),
  hostname: z.string().optional(),
  kind: z.enum(["branch", "instance"]).optional(),
  sourceTargetId: z.string().nullable().optional(),
  runtimeServiceId: z.string().optional(),
  lifecycleStatus: z.enum(["active", "stopped", "expired"]).optional(),
  stoppedReason: z.enum(["idle", "failed"]).nullable().optional(),
  providerRefJson: z.string().optional(),
  ttlValue: z.number().nullable().optional(),
  ttlUnit: z.enum(["hours", "days"]).nullable().optional(),
  scaleToZeroMinutes: z.number().nullable().optional(),
  lastActivityAt: z.number().nullable().optional(),
  runtimeHostPort: z.number().nullable().optional(),
  createdAt: z.number().optional(),
});

export type DatabaseTargets = z.infer<typeof databaseTargetsSchema>;
export type NewDatabaseTargets = z.infer<typeof newDatabaseTargetsSchema>;
export type DatabaseTargetsUpdate = z.infer<typeof databaseTargetsUpdateSchema>;

export const databaseTargetDeploymentsSchema = z.object({
  id: z.string(),
  targetId: z.string(),
  action: z.enum(["create", "deploy", "reset", "start", "stop"]),
  status: z.enum(["running", "failed", "stopped"]),
  message: z.string().nullable(),
  createdAt: z.number(),
  finishedAt: z.number().nullable(),
});

export const newDatabaseTargetDeploymentsSchema = z.object({
  id: z.string(),
  targetId: z.string(),
  action: z.enum(["create", "deploy", "reset", "start", "stop"]),
  status: z.enum(["running", "failed", "stopped"]),
  message: z.string().nullable(),
  createdAt: z.number(),
  finishedAt: z.number().nullable(),
});

export const databaseTargetDeploymentsUpdateSchema = z.object({
  id: z.string().optional(),
  targetId: z.string().optional(),
  action: z.enum(["create", "deploy", "reset", "start", "stop"]).optional(),
  status: z.enum(["running", "failed", "stopped"]).optional(),
  message: z.string().nullable().optional(),
  createdAt: z.number().optional(),
  finishedAt: z.number().nullable().optional(),
});

export type DatabaseTargetDeployments = z.infer<
  typeof databaseTargetDeploymentsSchema
>;
export type NewDatabaseTargetDeployments = z.infer<
  typeof newDatabaseTargetDeploymentsSchema
>;
export type DatabaseTargetDeploymentsUpdate = z.infer<
  typeof databaseTargetDeploymentsUpdateSchema
>;

export const environmentDatabaseAttachmentsSchema = z.object({
  id: z.string(),
  environmentId: z.string(),
  databaseId: z.string(),
  targetId: z.string(),
  mode: z.enum(["managed", "manual"]),
  createdAt: z.number(),
});

export const newEnvironmentDatabaseAttachmentsSchema = z.object({
  id: z.string(),
  environmentId: z.string(),
  databaseId: z.string(),
  targetId: z.string(),
  mode: z.enum(["managed", "manual"]),
  createdAt: z.number(),
});

export const environmentDatabaseAttachmentsUpdateSchema = z.object({
  id: z.string().optional(),
  environmentId: z.string().optional(),
  databaseId: z.string().optional(),
  targetId: z.string().optional(),
  mode: z.enum(["managed", "manual"]).optional(),
  createdAt: z.number().optional(),
});

export type EnvironmentDatabaseAttachments = z.infer<
  typeof environmentDatabaseAttachmentsSchema
>;
export type NewEnvironmentDatabaseAttachments = z.infer<
  typeof newEnvironmentDatabaseAttachmentsSchema
>;
export type EnvironmentDatabaseAttachmentsUpdate = z.infer<
  typeof environmentDatabaseAttachmentsUpdateSchema
>;

export const serviceDatabaseBindingsSchema = z.object({
  id: z.string(),
  serviceId: z.string(),
  databaseId: z.string(),
  envVarKey: z.string(),
  createdAt: z.number(),
});

export const newServiceDatabaseBindingsSchema = z.object({
  id: z.string(),
  serviceId: z.string(),
  databaseId: z.string(),
  envVarKey: z.string(),
  createdAt: z.number(),
});

export const serviceDatabaseBindingsUpdateSchema = z.object({
  id: z.string().optional(),
  serviceId: z.string().optional(),
  databaseId: z.string().optional(),
  envVarKey: z.string().optional(),
  createdAt: z.number().optional(),
});

export type ServiceDatabaseBindings = z.infer<
  typeof serviceDatabaseBindingsSchema
>;
export type NewServiceDatabaseBindings = z.infer<
  typeof newServiceDatabaseBindingsSchema
>;
export type ServiceDatabaseBindingsUpdate = z.infer<
  typeof serviceDatabaseBindingsUpdateSchema
>;

export const databaseImportJobsSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  databaseId: z.string().nullable(),
  targetName: z.string(),
  engine: z.enum(["postgres"]),
  strategy: z.enum(["dump-restore", "logical-replication"]),
  sourceUrlEncrypted: z.string().nullable(),
  sourceHost: z.string(),
  sourcePort: z.number(),
  sourceDatabase: z.string(),
  sourceUsername: z.string(),
  sourceSslMode: z.string(),
  stage: z.enum([
    "source",
    "preflight",
    "target",
    "importing",
    "imported",
    "verifying",
    "ready-for-cutover",
    "completed",
    "failed",
  ]),
  progressStep: z.string().nullable(),
  sourceSummaryJson: z.string(),
  checkResultsJson: z.string(),
  verifyResultJson: z.string(),
  logText: z.string(),
  errorMessage: z.string().nullable(),
  cutoverConfirmedAt: z.number().nullable(),
  completedAt: z.number().nullable(),
  failedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const newDatabaseImportJobsSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  databaseId: z.string().nullable(),
  targetName: z.string(),
  engine: z.enum(["postgres"]).optional(),
  strategy: z.enum(["dump-restore", "logical-replication"]).optional(),
  sourceUrlEncrypted: z.string().nullable().optional(),
  sourceHost: z.string(),
  sourcePort: z.number(),
  sourceDatabase: z.string(),
  sourceUsername: z.string(),
  sourceSslMode: z.string(),
  stage: z
    .enum([
      "source",
      "preflight",
      "target",
      "importing",
      "imported",
      "verifying",
      "ready-for-cutover",
      "completed",
      "failed",
    ])
    .optional(),
  progressStep: z.string().nullable().optional(),
  sourceSummaryJson: z.string().optional(),
  checkResultsJson: z.string().optional(),
  verifyResultJson: z.string().optional(),
  logText: z.string().optional(),
  errorMessage: z.string().nullable().optional(),
  cutoverConfirmedAt: z.number().nullable().optional(),
  completedAt: z.number().nullable().optional(),
  failedAt: z.number().nullable().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const databaseImportJobsUpdateSchema = z.object({
  id: z.string().optional(),
  projectId: z.string().optional(),
  databaseId: z.string().nullable().optional(),
  targetName: z.string().optional(),
  engine: z.enum(["postgres"]).optional(),
  strategy: z.enum(["dump-restore", "logical-replication"]).optional(),
  sourceUrlEncrypted: z.string().nullable().optional(),
  sourceHost: z.string().optional(),
  sourcePort: z.number().optional(),
  sourceDatabase: z.string().optional(),
  sourceUsername: z.string().optional(),
  sourceSslMode: z.string().optional(),
  stage: z
    .enum([
      "source",
      "preflight",
      "target",
      "importing",
      "imported",
      "verifying",
      "ready-for-cutover",
      "completed",
      "failed",
    ])
    .optional(),
  progressStep: z.string().nullable().optional(),
  sourceSummaryJson: z.string().optional(),
  checkResultsJson: z.string().optional(),
  verifyResultJson: z.string().optional(),
  logText: z.string().optional(),
  errorMessage: z.string().nullable().optional(),
  cutoverConfirmedAt: z.number().nullable().optional(),
  completedAt: z.number().nullable().optional(),
  failedAt: z.number().nullable().optional(),
  createdAt: z.number().optional(),
  updatedAt: z.number().optional(),
});

export type DatabaseImportJobs = z.infer<typeof databaseImportJobsSchema>;
export type NewDatabaseImportJobs = z.infer<typeof newDatabaseImportJobsSchema>;
export type DatabaseImportJobsUpdate = z.infer<
  typeof databaseImportJobsUpdateSchema
>;

export const databaseBackupConfigsSchema = z.object({
  databaseId: z.string(),
  enabled: z.boolean(),
  selectedTargetIdsJson: z.string(),
  intervalValue: z.number(),
  intervalUnit: z.enum(["minutes", "hours", "days"]),
  retentionDays: z.number(),
  s3Provider: z.enum(["aws", "cloudflare", "backblaze", "custom"]),
  s3Endpoint: z.string().nullable(),
  s3Region: z.string().nullable(),
  s3Bucket: z.string(),
  s3Prefix: z.string(),
  s3AccessKeyId: z.string(),
  s3SecretAccessKeyEncrypted: z.string(),
  s3ForcePathStyle: z.boolean(),
  includeGlobals: z.boolean(),
  running: z.boolean(),
  lastRunAt: z.number().nullable(),
  lastSuccessAt: z.number().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const newDatabaseBackupConfigsSchema = z.object({
  databaseId: z.string(),
  enabled: z.boolean(),
  selectedTargetIdsJson: z.string(),
  intervalValue: z.number(),
  intervalUnit: z.enum(["minutes", "hours", "days"]),
  retentionDays: z.number(),
  s3Provider: z.enum(["aws", "cloudflare", "backblaze", "custom"]),
  s3Endpoint: z.string().nullable().optional(),
  s3Region: z.string().nullable().optional(),
  s3Bucket: z.string(),
  s3Prefix: z.string(),
  s3AccessKeyId: z.string(),
  s3SecretAccessKeyEncrypted: z.string(),
  s3ForcePathStyle: z.boolean(),
  includeGlobals: z.boolean(),
  running: z.boolean(),
  lastRunAt: z.number().nullable().optional(),
  lastSuccessAt: z.number().nullable().optional(),
  lastError: z.string().nullable().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const databaseBackupConfigsUpdateSchema = z.object({
  databaseId: z.string().optional(),
  enabled: z.boolean().optional(),
  selectedTargetIdsJson: z.string().optional(),
  intervalValue: z.number().optional(),
  intervalUnit: z.enum(["minutes", "hours", "days"]).optional(),
  retentionDays: z.number().optional(),
  s3Provider: z.enum(["aws", "cloudflare", "backblaze", "custom"]).optional(),
  s3Endpoint: z.string().nullable().optional(),
  s3Region: z.string().nullable().optional(),
  s3Bucket: z.string().optional(),
  s3Prefix: z.string().optional(),
  s3AccessKeyId: z.string().optional(),
  s3SecretAccessKeyEncrypted: z.string().optional(),
  s3ForcePathStyle: z.boolean().optional(),
  includeGlobals: z.boolean().optional(),
  running: z.boolean().optional(),
  lastRunAt: z.number().nullable().optional(),
  lastSuccessAt: z.number().nullable().optional(),
  lastError: z.string().nullable().optional(),
  createdAt: z.number().optional(),
  updatedAt: z.number().optional(),
});

export type DatabaseBackupConfigs = z.infer<typeof databaseBackupConfigsSchema>;
export type NewDatabaseBackupConfigs = z.infer<
  typeof newDatabaseBackupConfigsSchema
>;
export type DatabaseBackupConfigsUpdate = z.infer<
  typeof databaseBackupConfigsUpdateSchema
>;

export const settingsSchema = z.object({
  key: z.string(),
  value: z.string(),
});

export const newSettingsSchema = z.object({
  key: z.string(),
  value: z.string(),
});

export const settingsUpdateSchema = z.object({
  key: z.string().optional(),
  value: z.string().optional(),
});

export type Settings = z.infer<typeof settingsSchema>;

export type NewSettings = z.infer<typeof newSettingsSchema>;

export type SettingsUpdate = z.infer<typeof settingsUpdateSchema>;
