import { describe, expect, test } from "bun:test";
import type { Deployment } from "@/lib/api";
import { parseImageTag } from "./deployer";
import { getCurrentDeployment } from "./deployment-utils";

function deployment(id: string, status: string): Deployment {
  return { id, status } as Deployment;
}

describe("getCurrentDeployment", () => {
  test("returns current deployment when active", () => {
    const result = getCurrentDeployment({ currentDeploymentId: "d-1" }, [
      deployment("d-1", "running"),
      deployment("d-2", "stopped"),
    ]);

    expect(result?.id).toBe("d-1");
  });

  test("returns null when current deployment is stopped", () => {
    const result = getCurrentDeployment({ currentDeploymentId: "d-1" }, [
      deployment("d-1", "stopped"),
    ]);

    expect(result).toBeNull();
  });

  test("falls back to active deployment when current id is missing", () => {
    const result = getCurrentDeployment({ currentDeploymentId: null }, [
      deployment("d-2", "stopped"),
      deployment("d-3", "running"),
    ]);

    expect(result?.id).toBe("d-3");
  });

  test("keeps older running deployment when latest deploy failed", () => {
    const result = getCurrentDeployment({ currentDeploymentId: "d-1" }, [
      deployment("d-2", "failed"),
      deployment("d-1", "running"),
    ]);

    expect(result?.id).toBe("d-1");
  });

  test("returns in-progress deployment when current id is missing", () => {
    const result = getCurrentDeployment({ currentDeploymentId: null }, [
      deployment("d-2", "failed"),
      deployment("d-3", "deploying"),
    ]);

    expect(result?.id).toBe("d-3");
  });
});

describe("parseImageTag", () => {
  test("parses tags with and without registry ports", () => {
    expect(parseImageTag("nginx:1.27-alpine")).toBe("1.27-alpine");
    expect(parseImageTag("nginx")).toBe("latest");
    expect(parseImageTag("registry.example.com:5000/app:v1")).toBe("v1");
    expect(parseImageTag("localhost:5000/org/app")).toBe("latest");
    expect(parseImageTag("registry.example.com:5000/app:v2@sha256:abc")).toBe(
      "v2",
    );
    expect(parseImageTag("ghcr.io/org/app@sha256:abc")).toBe("latest");
  });
});
