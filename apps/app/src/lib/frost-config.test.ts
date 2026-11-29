import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FrostConfig } from "./frost-config";
import {
  loadFrostConfig,
  mergeConfigWithService,
  parseFrostConfig,
} from "./frost-config";

describe("parseFrostConfig", () => {
  test("parses minimal config", () => {
    const config = parseFrostConfig("port: 3000");
    expect(config.port).toBe(3000);
  });

  test("parses full config", () => {
    const yaml = `
port: 4000
dockerfile: Dockerfile.prod
health_check:
  path: /health
  timeout: 30
resources:
  memory: 512m
  cpu: 0.5
`;
    const config = parseFrostConfig(yaml);
    expect(config.port).toBe(4000);
    expect(config.dockerfile).toBe("Dockerfile.prod");
    expect(config.health_check?.path).toBe("/health");
    expect(config.health_check?.timeout).toBe(30);
    expect(config.resources?.memory).toBe("512m");
    expect(config.resources?.cpu).toBe(0.5);
  });

  test("parses config with only health_check", () => {
    const yaml = `
health_check:
  path: /api/health
`;
    const config = parseFrostConfig(yaml);
    expect(config.health_check?.path).toBe("/api/health");
    expect(config.health_check?.timeout).toBeUndefined();
    expect(config.port).toBeUndefined();
  });

  test("parses empty config", () => {
    const config = parseFrostConfig("{}");
    expect(config.port).toBeUndefined();
    expect(config.dockerfile).toBeUndefined();
  });

  test("throws on invalid port - too low", () => {
    expect(() => parseFrostConfig("port: 0")).toThrow();
  });

  test("throws on invalid port - too high", () => {
    expect(() => parseFrostConfig("port: 70000")).toThrow();
  });

  test("throws on invalid memory format", () => {
    expect(() => parseFrostConfig("resources:\n  memory: 512mb")).toThrow();
  });

  test("throws on invalid cpu - too low", () => {
    expect(() => parseFrostConfig("resources:\n  cpu: 0.05")).toThrow();
  });

  test("throws on invalid cpu - too high", () => {
    expect(() => parseFrostConfig("resources:\n  cpu: 100")).toThrow();
  });

  test("accepts valid memory formats", () => {
    expect(
      parseFrostConfig("resources:\n  memory: 256k").resources?.memory,
    ).toBe("256k");
    expect(
      parseFrostConfig("resources:\n  memory: 512m").resources?.memory,
    ).toBe("512m");
    expect(parseFrostConfig("resources:\n  memory: 2g").resources?.memory).toBe(
      "2g",
    );
    expect(
      parseFrostConfig("resources:\n  memory: 256K").resources?.memory,
    ).toBe("256K");
    expect(
      parseFrostConfig("resources:\n  memory: 512M").resources?.memory,
    ).toBe("512M");
    expect(parseFrostConfig("resources:\n  memory: 2G").resources?.memory).toBe(
      "2G",
    );
  });

  test("throws on invalid timeout - too low", () => {
    expect(() => parseFrostConfig("health_check:\n  timeout: 0")).toThrow();
  });

  test("throws on invalid timeout - too high", () => {
    expect(() => parseFrostConfig("health_check:\n  timeout: 500")).toThrow();
  });

  test("throws on unknown keys (strict mode)", () => {
    expect(() => parseFrostConfig("unknown_key: value")).toThrow();
  });

  test("parses deploy.replicas", () => {
    const config = parseFrostConfig("deploy:\n  replicas: 3");
    expect(config.deploy?.replicas).toBe(3);
  });

  test("throws on replicas < 1", () => {
    expect(() => parseFrostConfig("deploy:\n  replicas: 0")).toThrow();
  });

  test("throws on replicas > 10", () => {
    expect(() => parseFrostConfig("deploy:\n  replicas: 11")).toThrow();
  });

  test("parses deploy with replicas + drain_timeout", () => {
    const config = parseFrostConfig(
      "deploy:\n  replicas: 3\n  drain_timeout: 30",
    );
    expect(config.deploy?.replicas).toBe(3);
    expect(config.deploy?.drain_timeout).toBe(30);
  });

  test("parses public_ports", () => {
    const yaml = `
port: 8080
public_ports:
  - host_port: 25
    container_port: 25
    proxy_protocol: v2
  - host_port: 465
    container_port: 465
  - host_port: 993
    container_port: 993
`;
    const config = parseFrostConfig(yaml);
    expect(config.public_ports).toEqual([
      { host_port: 25, container_port: 25, proxy_protocol: "v2" },
      { host_port: 465, container_port: 465 },
      { host_port: 993, container_port: 993 },
    ]);
  });

  test("rejects invalid public_ports", () => {
    expect(() =>
      parseFrostConfig(
        "public_ports:\n  - host_port: 0\n    container_port: 25",
      ),
    ).toThrow();
    expect(() =>
      parseFrostConfig(
        "public_ports:\n  - host_port: 25\n    container_port: 25\n    proxy_protocol: v1",
      ),
    ).toThrow();
  });
});

function makeService(overrides: Record<string, unknown> = {}) {
  return {
    dockerfilePath: "Dockerfile",
    containerPort: 8080,
    healthCheckPath: null as string | null,
    healthCheckTimeout: null as number | null,
    memoryLimit: null as string | null,
    cpuLimit: null as number | null,
    shutdownTimeout: null as number | null,
    drainTimeout: null as number | null,
    replicaCount: 1,
    scaleToZeroMinutes: null as number | null,
    ...overrides,
  };
}

describe("mergeConfigWithService", () => {
  test("no frost config dockerfile keeps service default", () => {
    const service = makeService();
    const config: FrostConfig = { port: 3000 };
    const result = mergeConfigWithService(service, config);
    expect(result.dockerfilePath).toBe("Dockerfile");
    expect(result.containerPort).toBe(3000);
  });

  test("config.dockerfile overrides service dockerfilePath", () => {
    const service = makeService({ dockerfilePath: "old/Dockerfile" });
    const config: FrostConfig = { dockerfile: "new/Dockerfile.prod" };
    const result = mergeConfigWithService(service, config);
    expect(result.dockerfilePath).toBe("new/Dockerfile.prod");
  });

  test("merges all config fields", () => {
    const service = makeService();
    const config: FrostConfig = {
      dockerfile: "Dockerfile.prod",
      port: 3000,
      health_check: { path: "/health", timeout: 60 },
      resources: { memory: "1g", cpu: 2 },
    };
    const result = mergeConfigWithService(service, config);
    expect(result.dockerfilePath).toBe("Dockerfile.prod");
    expect(result.containerPort).toBe(3000);
    expect(result.healthCheckPath).toBe("/health");
    expect(result.healthCheckTimeout).toBe(60);
    expect(result.memoryLimit).toBe("1g");
    expect(result.cpuLimit).toBe(2);
  });

  test("config.deploy.replicas overrides service replicaCount", () => {
    const service = makeService({ replicaCount: 1 });
    const config: FrostConfig = { deploy: { replicas: 3 } };
    const result = mergeConfigWithService(service, config);
    expect(result.replicaCount).toBe(3);
  });

  test("service replicaCount preserved when config omits replicas", () => {
    const service = makeService({ replicaCount: 1 });
    const config: FrostConfig = { port: 3000 };
    const result = mergeConfigWithService(service, config);
    expect(result.replicaCount).toBe(1);
  });
});

describe("mergeConfigWithService replicas with volumes", () => {
  test("rejects replicas > 1 when service has volumes", () => {
    const service = {
      ...makeService({ replicaCount: 1 }),
      volumes: JSON.stringify([{ name: "data", path: "/data" }]),
    };
    expect(() =>
      mergeConfigWithService(service, { deploy: { replicas: 2 } }),
    ).toThrow(/volumes/);
  });

  test("allows replicas > 1 without volumes", () => {
    const service = { ...makeService({ replicaCount: 1 }), volumes: "[]" };
    const result = mergeConfigWithService(service, { deploy: { replicas: 2 } });
    expect(result.replicaCount).toBe(2);
  });
});

describe("scale_to_zero_minutes", () => {
  test("parses minutes and false", () => {
    expect(
      parseFrostConfig("deploy:\n  scale_to_zero_minutes: 15\n").deploy
        ?.scale_to_zero_minutes,
    ).toBe(15);
    expect(
      parseFrostConfig("deploy:\n  scale_to_zero_minutes: false\n").deploy
        ?.scale_to_zero_minutes,
    ).toBe(false);
  });

  test("rejects out-of-range and fractional values", () => {
    expect(() =>
      parseFrostConfig("deploy:\n  scale_to_zero_minutes: 0\n"),
    ).toThrow();
    expect(() =>
      parseFrostConfig("deploy:\n  scale_to_zero_minutes: 1.5\n"),
    ).toThrow();
    expect(() =>
      parseFrostConfig("deploy:\n  scale_to_zero_minutes: true\n"),
    ).toThrow();
  });

  test("merge: config overrides, false disables, unset keeps service value", () => {
    const service = makeService({ scaleToZeroMinutes: 30 });
    expect(
      mergeConfigWithService(service, {
        deploy: { scale_to_zero_minutes: 5 },
      }).scaleToZeroMinutes,
    ).toBe(5);
    expect(
      mergeConfigWithService(service, {
        deploy: { scale_to_zero_minutes: false },
      }).scaleToZeroMinutes,
    ).toBeNull();
    expect(
      mergeConfigWithService(service, { deploy: {} }).scaleToZeroMinutes,
    ).toBe(30);
  });
});

describe("loadFrostConfig path safety", () => {
  test("rejects frostFilePath escaping repo root", () => {
    const dir = mkdtempSync(join(tmpdir(), "frost-config-path-"));
    try {
      writeFileSync(join(dir, "frost.yaml"), "port: 3000\n");
      const result = loadFrostConfig(dir, "../etc/passwd");
      expect(result.found).toBe(true);
      expect(result.error).toContain("outside the repository");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("parseFrostConfig strictness and integer bounds", () => {
  test("rejects fractional integer fields", () => {
    expect(() => parseFrostConfig("port: 3000.5\n")).toThrow();
    expect(() => parseFrostConfig("deploy:\n  replicas: 2.5\n")).toThrow();
    expect(() => parseFrostConfig("deploy:\n  drain_timeout: 5.5\n")).toThrow();
    expect(() =>
      parseFrostConfig("health_check:\n  timeout: 10.5\n"),
    ).toThrow();
  });

  test("rejects unknown keys inside nested blocks", () => {
    expect(() => parseFrostConfig("deploy:\n  replica: 2\n")).toThrow();
    expect(() => parseFrostConfig("resources:\n  mem: 512m\n")).toThrow();
    expect(() => parseFrostConfig("health_check:\n  url: /ok\n")).toThrow();
  });
});
