const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

export const DEMO_MODE_LIMITS = {
  maxProjects: 5,
  maxEnvironmentsPerProject: 3,
  maxServicesPerEnvironment: 8,
  maxReplicaCount: 1,
  maxCpuLimit: 2,
  maxMemoryBytes: 2 * 1024 * 1024 * 1024,
  deployWindowMs: 10 * 60 * 1000,
  deploysPerServiceWindow: 10,
  loginWindowMs: 60 * 1000,
  loginMaxAttemptsPerWindow: 30,
} as const;

export function isDemoMode(): boolean {
  const raw = process.env.FROST_DEMO_MODE;
  if (!raw) return false;
  return TRUE_VALUES.has(raw.trim().toLowerCase());
}

export function getDemoModeBlockedMessage(target: string): string {
  return `${target} disabled in demo mode`;
}

export function getDemoPassword(): string | null {
  if (!isDemoMode()) return null;
  const raw = process.env.DEMO_PASSWORD;
  if (!raw) return "demo";
  const value = raw.trim();
  if (!value) return "demo";
  return value;
}

export function isDemoCpuLimitAllowed(cpuLimit?: number | null): boolean {
  if (cpuLimit === null || cpuLimit === undefined) return true;
  return cpuLimit <= DEMO_MODE_LIMITS.maxCpuLimit;
}

export function isDemoMemoryLimitAllowed(memoryLimit?: string | null): boolean {
  if (!memoryLimit) return true;
  const bytes = parseMemoryLimitToBytes(memoryLimit);
  if (bytes === null) return false;
  return bytes <= DEMO_MODE_LIMITS.maxMemoryBytes;
}

export interface DemoResourceLimitInput {
  cpuLimit?: number | null;
  memoryLimit?: string | null;
  replicaCount?: number | null;
}

export function getDemoResourceLimitError(
  input: DemoResourceLimitInput,
): string | null {
  if (!isDemoMode()) return null;

  if (
    input.replicaCount !== null &&
    input.replicaCount !== undefined &&
    input.replicaCount > DEMO_MODE_LIMITS.maxReplicaCount
  ) {
    return `demo limit reached: max ${DEMO_MODE_LIMITS.maxReplicaCount} replica`;
  }

  if (!isDemoCpuLimitAllowed(input.cpuLimit)) {
    return `demo limit reached: max cpu limit ${DEMO_MODE_LIMITS.maxCpuLimit}`;
  }

  if (!isDemoMemoryLimitAllowed(input.memoryLimit)) {
    return "demo limit reached: max memory limit 2g";
  }

  return null;
}

export function isLocalRepoUrl(repoUrl: string): boolean {
  const trimmed = repoUrl.trim();
  const lower = trimmed.toLowerCase();
  return (
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    lower.startsWith("file:")
  );
}

function parseMemoryLimitToBytes(value: string): number | null {
  const match = value.trim().match(/^(\d+(?:\.\d+)?)([bkmgt])b?$/i);
  if (!match) return null;

  const amount = Number.parseFloat(match[1]);
  if (!Number.isFinite(amount)) return null;
  const unit = match[2].toLowerCase();

  if (unit === "b") return amount;
  if (unit === "k") return amount * 1024;
  if (unit === "m") return amount * 1024 * 1024;
  if (unit === "g") return amount * 1024 * 1024 * 1024;
  if (unit === "t") return amount * 1024 * 1024 * 1024 * 1024;
  return null;
}
