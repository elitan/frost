import { afterEach, describe, expect, test } from "bun:test";
import { call } from "@orpc/server";
import { nanoid } from "nanoid";
import { environments } from "@/server/environments";
import { projects } from "@/server/projects";
import { services } from "@/server/services";
import {
  listDatabasesWithRuntimeByProject,
  listDatabasesWithRuntimeByProjects,
} from "./database-runtime";
import { db } from "./db";
import {
  addLatestDeploymentSummariesWithRuntimeStatus,
  addLatestDeploymentsWithRuntimeStatus,
  addLatestDeploymentWithRuntimeStatus,
} from "./deployment-runtime";
import {
  listObjectStoragesByProject,
  listObjectStoragesByProjects,
} from "./object-storage";

const originalFetch = globalThis.fetch;
const originalNodeEnv = process.env.NODE_ENV;

afterEach(function restoreGlobals() {
  globalThis.fetch = originalFetch;
  (process.env as Record<string, string | undefined>).NODE_ENV =
    originalNodeEnv;
});

interface CleanupTracker {
  projectIds: string[];
  environmentIds: string[];
  serviceIds: string[];
  databaseIds: string[];
  objectStorageIds: string[];
}

function createTracker(): CleanupTracker {
  return {
    projectIds: [],
    environmentIds: [],
    serviceIds: [],
    databaseIds: [],
    objectStorageIds: [],
  };
}

async function cleanupTracker(tracker: CleanupTracker): Promise<void> {
  if (tracker.objectStorageIds.length > 0) {
    await db
      .deleteFrom("objectStorages")
      .where("id", "in", tracker.objectStorageIds)
      .execute();
  }
  if (tracker.databaseIds.length > 0) {
    const targets = await db
      .selectFrom("databaseTargets")
      .select("id")
      .where("databaseId", "in", tracker.databaseIds)
      .execute();
    const targetIds = targets.map((t) => t.id);
    if (targetIds.length > 0) {
      await db
        .deleteFrom("databaseTargetDeployments")
        .where("targetId", "in", targetIds)
        .execute();
      await db
        .deleteFrom("databaseTargets")
        .where("id", "in", targetIds)
        .execute();
    }
    await db
      .deleteFrom("databases")
      .where("id", "in", tracker.databaseIds)
      .execute();
  }
  if (tracker.serviceIds.length > 0) {
    await db
      .updateTable("services")
      .set({ currentDeploymentId: null })
      .where("id", "in", tracker.serviceIds)
      .execute();
    await db
      .deleteFrom("domains")
      .where("serviceId", "in", tracker.serviceIds)
      .execute();
    await db
      .deleteFrom("deployments")
      .where("serviceId", "in", tracker.serviceIds)
      .execute();
    await db
      .deleteFrom("services")
      .where("id", "in", tracker.serviceIds)
      .execute();
  }
  if (tracker.environmentIds.length > 0) {
    await db
      .deleteFrom("environments")
      .where("id", "in", tracker.environmentIds)
      .execute();
  }
  if (tracker.projectIds.length > 0) {
    await db
      .deleteFrom("projects")
      .where("id", "in", tracker.projectIds)
      .execute();
  }
}

async function insertProjectWithProdEnv(
  tracker: CleanupTracker,
  options?: { skipProdEnv?: boolean; name?: string },
) {
  const suffix = nanoid(8);
  const projectId = `proj-list-test-${suffix}`;
  const envId = `env-list-test-${suffix}`;
  const now = Date.now();

  await db
    .insertInto("projects")
    .values({
      id: projectId,
      name: options?.name ?? `list-test-${suffix}`,
      hostname: `list-test-${suffix}`.toLowerCase(),
      envVars: "[]",
      createdAt: now,
    })
    .execute();
  tracker.projectIds.push(projectId);

  if (options?.skipProdEnv) {
    return { projectId, envId: null };
  }

  await db
    .insertInto("environments")
    .values({
      id: envId,
      projectId,
      name: "production",
      type: "production",
      isEphemeral: false,
      createdAt: now,
    })
    .execute();
  tracker.environmentIds.push(envId);

  return { projectId, envId };
}

describe("batched latest deployment runtime helpers", function describeDeployments() {
  test("returns empty array for empty input", async function testEmpty() {
    expect(await addLatestDeploymentsWithRuntimeStatus([])).toEqual([]);
    expect(await addLatestDeploymentSummariesWithRuntimeStatus([])).toEqual([]);
  });

  test("derives runtime status across sleeping, stopped, failed, updating, undeployed, and equal createdAt ties", async function testStatusesAndTies() {
    const tracker = createTracker();
    try {
      const { envId } = await insertProjectWithProdEnv(tracker);
      if (!envId) throw new Error("expected production env");

      const base = 1_710_000_000_000;
      const suffix = nanoid(6);
      const ids = {
        undeployed: `svc-undeployed-${suffix}`,
        stoppedCurrent: `svc-stopped-${suffix}`,
        sleepingFailed: `svc-sleeping-${suffix}`,
        updating: `svc-updating-${suffix}`,
        tied: `svc-tied-${suffix}`,
      };

      const serviceValues = [
        {
          id: ids.undeployed,
          name: "undeployed",
          sleepingSince: null,
        },
        {
          id: ids.stoppedCurrent,
          name: "stopped",
          sleepingSince: null,
        },
        {
          id: ids.sleepingFailed,
          name: "sleeping",
          sleepingSince: base + 1000,
        },
        {
          id: ids.updating,
          name: "updating",
          sleepingSince: null,
        },
        {
          id: ids.tied,
          name: "tied",
          sleepingSince: null,
        },
      ];

      for (const svc of serviceValues) {
        await db
          .insertInto("services")
          .values({
            id: svc.id,
            environmentId: envId,
            name: svc.name,
            deployType: "image",
            imageUrl: "nginx:alpine",
            envVars: "[]",
            createdAt: base,
            sleepingSince: svc.sleepingSince,
          })
          .execute();
        tracker.serviceIds.push(svc.id);
      }

      // stoppedCurrent: latest deployment is stopped and matches currentDeploymentId
      const depStopped = `dep-stopped-${suffix}`;
      await db
        .insertInto("deployments")
        .values({
          id: depStopped,
          serviceId: ids.stoppedCurrent,
          environmentId: envId,
          commitSha: "aaa",
          status: "stopped",
          buildLog: "x".repeat(4096),
          createdAt: base + 10,
        })
        .execute();
      await db
        .updateTable("services")
        .set({ currentDeploymentId: depStopped })
        .where("id", "=", ids.stoppedCurrent)
        .execute();

      // sleepingFailed: running current deployment + newer failed deployment
      const depSleepCurrent = `dep-sleep-cur-${suffix}`;
      const depSleepFailed = `dep-sleep-fail-${suffix}`;
      await db
        .insertInto("deployments")
        .values([
          {
            id: depSleepCurrent,
            serviceId: ids.sleepingFailed,
            environmentId: envId,
            commitSha: "bbb1",
            status: "running",
            hostPort: 11001,
            createdAt: base + 10,
          },
          {
            id: depSleepFailed,
            serviceId: ids.sleepingFailed,
            environmentId: envId,
            commitSha: "bbb2",
            status: "failed",
            createdAt: base + 20,
          },
        ])
        .execute();
      await db
        .updateTable("services")
        .set({ currentDeploymentId: depSleepCurrent })
        .where("id", "=", ids.sleepingFailed)
        .execute();

      // updating: running current + newer building deployment
      const depUpdCurrent = `dep-upd-cur-${suffix}`;
      const depUpdBuilding = `dep-upd-bld-${suffix}`;
      await db
        .insertInto("deployments")
        .values([
          {
            id: depUpdCurrent,
            serviceId: ids.updating,
            environmentId: envId,
            commitSha: "ccc1",
            status: "running",
            hostPort: 11002,
            createdAt: base + 10,
          },
          {
            id: depUpdBuilding,
            serviceId: ids.updating,
            environmentId: envId,
            commitSha: "ccc2",
            status: "building",
            createdAt: base + 20,
          },
        ])
        .execute();
      await db
        .updateTable("services")
        .set({ currentDeploymentId: depUpdCurrent })
        .where("id", "=", ids.updating)
        .execute();

      // tied: two deployments with IDENTICAL createdAt — later-inserted row must win
      // (deliberately give the earlier row a lexicographically larger id to verify rowid ordering)
      const depTieFirst = `dep-zzz-first-${suffix}`;
      const depTieSecond = `dep-aaa-second-${suffix}`;
      await db
        .insertInto("deployments")
        .values({
          id: depTieFirst,
          serviceId: ids.tied,
          environmentId: envId,
          commitSha: "ddd1",
          status: "failed",
          createdAt: base + 50,
        })
        .execute();
      await db
        .insertInto("deployments")
        .values({
          id: depTieSecond,
          serviceId: ids.tied,
          environmentId: envId,
          commitSha: "ddd2",
          status: "running",
          hostPort: 11003,
          createdAt: base + 50,
        })
        .execute();
      await db
        .updateTable("services")
        .set({ currentDeploymentId: depTieSecond })
        .where("id", "=", ids.tied)
        .execute();

      const rows = await db
        .selectFrom("services")
        .selectAll()
        .where("id", "in", Object.values(ids))
        .execute();

      const batchedFull = await addLatestDeploymentsWithRuntimeStatus(rows);
      const batchedSummary =
        await addLatestDeploymentSummariesWithRuntimeStatus(rows);
      const singleById = new Map(
        await Promise.all(
          rows.map(
            async (row) =>
              [
                row.id,
                await addLatestDeploymentWithRuntimeStatus(row),
              ] as const,
          ),
        ),
      );

      const fullById = new Map(batchedFull.map((s) => [s.id, s]));
      const summaryById = new Map(batchedSummary.map((s) => [s.id, s]));

      for (const row of rows) {
        expect(fullById.get(row.id)).toEqual(singleById.get(row.id));
        expect(summaryById.get(row.id)?.runtimeStatus).toBe(
          fullById.get(row.id)?.runtimeStatus,
        );
        expect(summaryById.get(row.id)?.attentionStatus).toBe(
          fullById.get(row.id)?.attentionStatus,
        );
      }

      expect(fullById.get(ids.undeployed)?.runtimeStatus).toBe("not-deployed");
      expect(fullById.get(ids.undeployed)?.latestDeployment).toBeNull();

      expect(fullById.get(ids.stoppedCurrent)?.currentDeploymentId).toBeNull();
      expect(fullById.get(ids.stoppedCurrent)?.runtimeStatus).toBe("offline");
      expect(
        "buildLog" in
          (summaryById.get(ids.stoppedCurrent)?.latestDeployment ?? {}),
      ).toBe(false);

      expect(fullById.get(ids.sleepingFailed)?.runtimeStatus).toBe("sleeping");
      expect(fullById.get(ids.sleepingFailed)?.attentionStatus).toBe(
        "last-deploy-failed",
      );

      expect(fullById.get(ids.updating)?.runtimeStatus).toBe("online");
      expect(fullById.get(ids.updating)?.attentionStatus).toBe("updating");

      expect(fullById.get(ids.tied)?.latestDeployment?.id).toBe(depTieSecond);
      expect(fullById.get(ids.tied)?.runtimeStatus).toBe("online");
      expect(fullById.get(ids.tied)?.attentionStatus).toBeNull();
    } finally {
      await cleanupTracker(tracker);
    }
  });
});

describe("batched database runtime listing", function describeDatabases() {
  test("handles empty input and derives runtime state from latest main target deployment only", async function testDatabases() {
    expect(await listDatabasesWithRuntimeByProjects([])).toEqual(new Map());

    const tracker = createTracker();
    try {
      const p1 = await insertProjectWithProdEnv(tracker);
      const p2 = await insertProjectWithProdEnv(tracker);
      const suffix = nanoid(6);
      const base = 1_710_000_000_000;

      const dbHealthyId = `db-healthy-${suffix}`;
      const dbFailedId = `db-failed-${suffix}`;
      const dbStoppedId = `db-stopped-${suffix}`;

      await db
        .insertInto("databases")
        .values([
          {
            id: dbHealthyId,
            projectId: p1.projectId,
            name: "pg-healthy",
            engine: "postgres",
            provider: "postgres-docker",
            createdAt: base,
          },
          {
            id: dbFailedId,
            projectId: p1.projectId,
            name: "pg-failed",
            engine: "postgres",
            provider: "postgres-docker",
            createdAt: base + 10,
          },
          {
            id: dbStoppedId,
            projectId: p1.projectId,
            name: "pg-stopped",
            engine: "postgres",
            provider: "postgres-docker",
            createdAt: base + 20,
          },
        ])
        .execute();
      tracker.databaseIds.push(dbHealthyId, dbFailedId, dbStoppedId);

      const tHealthy = `dbt-healthy-${suffix}`;
      const tHealthyBranch = `dbt-healthy-dev-${suffix}`;
      const tFailed = `dbt-failed-${suffix}`;
      const tStopped = `dbt-stopped-${suffix}`;

      await db
        .insertInto("databaseTargets")
        .values([
          {
            id: tHealthy,
            databaseId: dbHealthyId,
            name: "main",
            kind: "branch",
            lifecycleStatus: "active",
            providerRefJson: "{}",
            createdAt: base,
            runtimeServiceId: `rsvc-${tHealthy}`,
            hostname: "main",
          },
          {
            id: tHealthyBranch,
            databaseId: dbHealthyId,
            name: "dev",
            kind: "branch",
            lifecycleStatus: "active",
            providerRefJson: "{}",
            createdAt: base + 1,
            runtimeServiceId: `rsvc-${tHealthyBranch}`,
            hostname: "dev",
          },
          {
            id: tFailed,
            databaseId: dbFailedId,
            name: "main",
            kind: "branch",
            lifecycleStatus: "active",
            providerRefJson: "{}",
            createdAt: base,
            runtimeServiceId: `rsvc-${tFailed}`,
            hostname: "main",
          },
          {
            id: tStopped,
            databaseId: dbStoppedId,
            name: "main",
            kind: "branch",
            lifecycleStatus: "stopped",
            providerRefJson: "{}",
            createdAt: base,
            runtimeServiceId: `rsvc-${tStopped}`,
            hostname: "main",
          },
        ])
        .execute();

      // Older failed + newer running (plus equal-timestamp tie where later row is running)
      await db
        .insertInto("databaseTargetDeployments")
        .values({
          id: `dbtd-h1-${suffix}`,
          targetId: tHealthy,
          action: "deploy",
          status: "failed",
          createdAt: base + 100,
          finishedAt: base + 100,
        })
        .execute();
      await db
        .insertInto("databaseTargetDeployments")
        .values({
          id: `dbtd-h2-${suffix}`,
          targetId: tHealthy,
          action: "deploy",
          status: "running",
          createdAt: base + 100,
          finishedAt: base + 100,
        })
        .execute();
      // Failed non-main branch must NOT affect database runtime state
      await db
        .insertInto("databaseTargetDeployments")
        .values({
          id: `dbtd-dev-${suffix}`,
          targetId: tHealthyBranch,
          action: "deploy",
          status: "failed",
          createdAt: base + 999,
          finishedAt: base + 999,
        })
        .execute();

      // dbFailed: older running + newer failed -> online with last-deploy-failed
      await db
        .insertInto("databaseTargetDeployments")
        .values([
          {
            id: `dbtd-f1-${suffix}`,
            targetId: tFailed,
            action: "create",
            status: "running",
            createdAt: base + 10,
            finishedAt: base + 10,
          },
          {
            id: `dbtd-f2-${suffix}`,
            targetId: tFailed,
            action: "deploy",
            status: "failed",
            createdAt: base + 20,
            finishedAt: base + 20,
          },
        ])
        .execute();

      // dbStopped: stopped main target -> offline
      await db
        .insertInto("databaseTargetDeployments")
        .values({
          id: `dbtd-s1-${suffix}`,
          targetId: tStopped,
          action: "stop",
          status: "stopped",
          createdAt: base + 10,
          finishedAt: base + 10,
        })
        .execute();

      const singleP1 = await listDatabasesWithRuntimeByProject(p1.projectId);
      const singleP2 = await listDatabasesWithRuntimeByProject(p2.projectId);
      const batched = await listDatabasesWithRuntimeByProjects([
        p1.projectId,
        p2.projectId,
      ]);

      expect(batched.get(p1.projectId)).toEqual(singleP1);
      expect(batched.get(p2.projectId)).toEqual(singleP2);
      expect(singleP2).toEqual([]);

      expect(
        singleP1.map((d) => ({
          id: d.id,
          runtimeStatus: d.runtimeStatus,
          attentionStatus: d.attentionStatus,
        })),
      ).toEqual([
        { id: dbHealthyId, runtimeStatus: "online", attentionStatus: null },
        {
          id: dbFailedId,
          runtimeStatus: "online",
          attentionStatus: "last-deploy-failed",
        },
        { id: dbStoppedId, runtimeStatus: "offline", attentionStatus: null },
      ]);
    } finally {
      await cleanupTracker(tracker);
    }
  });
});

describe("batched object storage runtime listing", function describeObjectStorages() {
  test("skips server IP lookup when empty, all rows have externalEndpoint, or resolveServerIp is false", async function testLazyServerIp() {
    const tracker = createTracker();
    let fetchCalls = 0;
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    globalThis.fetch = async function mockFetch() {
      fetchCalls += 1;
      return new Response("198.51.100.42", { status: 200 });
    } as unknown as typeof fetch;

    try {
      const emptyProj = await insertProjectWithProdEnv(tracker);
      const extProj = await insertProjectWithProdEnv(tracker);
      const fallbackProj = await insertProjectWithProdEnv(tracker);
      if (!extProj.envId || !fallbackProj.envId) {
        throw new Error("expected production envs");
      }

      const suffix = nanoid(6);
      const base = 1_710_000_000_000;

      // 1. Empty project: 0 fetch calls
      expect(await listObjectStoragesByProject(emptyProj.projectId)).toEqual(
        [],
      );
      expect(fetchCalls).toBe(0);

      // 2. Project where object storage already has externalEndpoint
      const rsvcExt = `rsvc-os-ext-${suffix}`;
      const depExt = `dep-os-ext-${suffix}`;
      const osExt = `os-ext-${suffix}`;
      await db
        .insertInto("services")
        .values({
          id: rsvcExt,
          environmentId: extProj.envId,
          name: `object-storage-ext-${suffix}`,
          deployType: "image",
          serviceType: "object-storage",
          imageUrl: "dxflrs/garage:v2.0.0",
          envVars: "[]",
          createdAt: base,
        })
        .execute();
      tracker.serviceIds.push(rsvcExt);
      await db
        .insertInto("deployments")
        .values({
          id: depExt,
          serviceId: rsvcExt,
          environmentId: extProj.envId,
          commitSha: "HEAD",
          status: "running",
          hostPort: 16001,
          createdAt: base,
        })
        .execute();
      await db
        .updateTable("services")
        .set({ currentDeploymentId: depExt })
        .where("id", "=", rsvcExt)
        .execute();
      await db
        .insertInto("objectStorages")
        .values({
          id: osExt,
          projectId: extProj.projectId,
          environmentId: extProj.envId,
          name: "ext-store",
          slug: "ext-store",
          engine: "garage",
          runtimeServiceId: rsvcExt,
          region: "garage",
          internalEndpoint: "http://s3-ext:3900",
          externalEndpoint: "https://s3-ext.example.com",
          adminTokenEncrypted: "enc",
          metricsTokenEncrypted: "enc",
          createdAt: base,
        })
        .execute();
      tracker.objectStorageIds.push(osExt);

      const extRows = await listObjectStoragesByProject(extProj.projectId);
      expect(fetchCalls).toBe(0);
      expect(extRows).toHaveLength(1);
      expect(extRows[0].endpoint).toBe("https://s3-ext.example.com");
      expect(extRows[0].runtimeStatus).toBe("online");
      expect(extRows[0].hostPort).toBe(16001);

      // 3. Project with two fallback object storages (no externalEndpoint, with hostPort)
      const rsvcFb1 = `rsvc-os-fb1-${suffix}`;
      const rsvcFb2 = `rsvc-os-fb2-${suffix}`;
      const depFb1 = `dep-os-fb1-${suffix}`;
      const depFb2 = `dep-os-fb2-${suffix}`;
      const osFb1 = `os-fb1-${suffix}`;
      const osFb2 = `os-fb2-${suffix}`;

      for (const [rsvc, dep, osId, slug, port] of [
        [rsvcFb1, depFb1, osFb1, "fb-1", 16002],
        [rsvcFb2, depFb2, osFb2, "fb-2", 16003],
      ] as const) {
        await db
          .insertInto("services")
          .values({
            id: rsvc,
            environmentId: fallbackProj.envId,
            name: `object-storage-${slug}-${suffix}`,
            deployType: "image",
            serviceType: "object-storage",
            imageUrl: "dxflrs/garage:v2.0.0",
            envVars: "[]",
            createdAt: base,
          })
          .execute();
        tracker.serviceIds.push(rsvc);
        await db
          .insertInto("deployments")
          .values({
            id: dep,
            serviceId: rsvc,
            environmentId: fallbackProj.envId,
            commitSha: "HEAD",
            status: "running",
            hostPort: port,
            createdAt: base,
          })
          .execute();
        await db
          .updateTable("services")
          .set({ currentDeploymentId: dep })
          .where("id", "=", rsvc)
          .execute();
        await db
          .insertInto("objectStorages")
          .values({
            id: osId,
            projectId: fallbackProj.projectId,
            environmentId: fallbackProj.envId,
            name: slug,
            slug,
            engine: "garage",
            runtimeServiceId: rsvc,
            region: "garage",
            internalEndpoint: `http://s3-${slug}:3900`,
            externalEndpoint: null,
            adminTokenEncrypted: "enc",
            metricsTokenEncrypted: "enc",
            createdAt: base,
          })
          .execute();
        tracker.objectStorageIds.push(osId);
      }

      // resolveServerIp: false skips fetch completely
      const withoutIp = await listObjectStoragesByProjects(
        [emptyProj.projectId, extProj.projectId, fallbackProj.projectId],
        { resolveServerIp: false },
      );
      expect(fetchCalls).toBe(0);
      expect(
        withoutIp.get(fallbackProj.projectId)?.map((s) => s.runtimeStatus),
      ).toEqual(["online", "online"]);

      // Default listObjectStoragesByProject fetches server IP only ONCE for both fallback rows
      const fbRows = await listObjectStoragesByProject(fallbackProj.projectId);
      expect(fetchCalls).toBe(1);
      expect(fbRows.map((s) => s.endpoint)).toEqual([
        "http://198.51.100.42:16002",
        "http://198.51.100.42:16003",
      ]);
    } finally {
      await cleanupTracker(tracker);
    }
  });
});

describe("batched projects, environments, and services listing handlers", function describeHandlers() {
  test("projects.list handles empty, missing prod env, domains, fallback ports, and zero prod fetches", async function testProjectListingHandlers() {
    const tracker = createTracker();
    let fetchCalls = 0;
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    globalThis.fetch = async function mockFetch() {
      fetchCalls += 1;
      return new Response("198.51.100.99", { status: 200 });
    } as unknown as typeof fetch;

    const ctx = { context: { headers: new Headers(), requestId: "test" } };

    try {
      const noProd = await insertProjectWithProdEnv(tracker, {
        skipProdEnv: true,
        name: "NoProd",
      });
      const active = await insertProjectWithProdEnv(tracker, {
        name: "Active",
      });
      if (!active.envId) throw new Error("expected production env");

      const suffix = nanoid(6);
      const base = 1_710_000_000_000;
      const svcId = `svc-handler-${suffix}`;
      const depId = `dep-handler-${suffix}`;

      await db
        .insertInto("services")
        .values({
          id: svcId,
          environmentId: active.envId,
          name: "web",
          deployType: "repo",
          repoUrl: "https://github.com/org/web",
          branch: "main",
          envVars: "[]",
          createdAt: base,
        })
        .execute();
      tracker.serviceIds.push(svcId);

      await db
        .insertInto("deployments")
        .values({
          id: depId,
          serviceId: svcId,
          environmentId: active.envId,
          commitSha: "abc123",
          commitMessage: "initial deploy",
          status: "running",
          hostPort: 12345,
          createdAt: base + 10,
        })
        .execute();
      await db
        .updateTable("services")
        .set({ currentDeploymentId: depId })
        .where("id", "=", svcId)
        .execute();

      await db
        .insertInto("domains")
        .values([
          {
            id: `dom-sys-${suffix}`,
            serviceId: svcId,
            environmentId: active.envId,
            domain: `web-${suffix}.apps.example.com`,
            type: "proxy",
            dnsVerified: true,
            sslStatus: "active",
            isSystem: true,
            createdAt: base + 10,
          },
          {
            id: `dom-custom-${suffix}`,
            serviceId: svcId,
            environmentId: active.envId,
            domain: `custom-${suffix}.example.com`,
            type: "proxy",
            dnsVerified: true,
            sslStatus: "active",
            isSystem: false,
            createdAt: base + 20,
          },
        ])
        .execute();

      // Add an object storage without externalEndpoint to verify projects.list still makes 0 fetches
      const rsvcOs = `rsvc-projlist-os-${suffix}`;
      const depOs = `dep-projlist-os-${suffix}`;
      const osId = `os-projlist-${suffix}`;
      await db
        .insertInto("services")
        .values({
          id: rsvcOs,
          environmentId: active.envId,
          name: `object-storage-main-${suffix}`,
          deployType: "image",
          serviceType: "object-storage",
          imageUrl: "dxflrs/garage:v2.0.0",
          envVars: "[]",
          createdAt: base,
        })
        .execute();
      tracker.serviceIds.push(rsvcOs);
      await db
        .insertInto("deployments")
        .values({
          id: depOs,
          serviceId: rsvcOs,
          environmentId: active.envId,
          commitSha: "HEAD",
          status: "running",
          hostPort: 16111,
          createdAt: base + 5,
        })
        .execute();
      await db
        .updateTable("services")
        .set({ currentDeploymentId: depOs })
        .where("id", "=", rsvcOs)
        .execute();
      await db
        .insertInto("objectStorages")
        .values({
          id: osId,
          projectId: active.projectId,
          environmentId: active.envId,
          name: "assets",
          slug: "assets",
          engine: "garage",
          runtimeServiceId: rsvcOs,
          region: "garage",
          internalEndpoint: "http://s3-assets:3900",
          externalEndpoint: null,
          adminTokenEncrypted: "enc",
          metricsTokenEncrypted: "enc",
          createdAt: base,
        })
        .execute();
      tracker.objectStorageIds.push(osId);

      const listResult = await call(projects.list, undefined, ctx);
      expect(fetchCalls).toBe(0);

      const activeItem = listResult.find((p) => p.id === active.projectId);
      const noProdItem = listResult.find((p) => p.id === noProd.projectId);

      expect(activeItem?.servicesCount).toBe(1);
      expect(activeItem?.repoUrl).toBe("https://github.com/org/web");
      expect(activeItem?.runningUrl).toBe(`custom-${suffix}.example.com`);
      expect(activeItem?.latestDeployment).toEqual({
        status: "running",
        commitMessage: "initial deploy",
        createdAt: base + 10,
        branch: "main",
      });
      expect(activeItem?.resourceSummary).toEqual({
        serviceCount: 1,
        databaseCount: 0,
        objectStorageCount: 1,
        totalCount: 2,
        onlineCount: 2,
        sleepingCount: 0,
        attentionCount: 0,
      });

      expect(noProdItem?.servicesCount).toBe(0);
      expect(noProdItem?.services).toEqual([]);
      expect(noProdItem?.latestDeployment).toBeNull();
      expect(noProdItem?.runningUrl).toBeNull();

      const projectDetail = await call(
        projects.get,
        { projectId: active.projectId },
        ctx,
      );
      expect(projectDetail.services).toHaveLength(1);
      expect(projectDetail.services[0].latestDeployment?.id).toBe(depId);

      const envDetail = await call(
        environments.get,
        { envId: active.envId },
        ctx,
      );
      expect(envDetail.services).toHaveLength(1);
      expect(envDetail.services[0].latestDeployment?.id).toBe(depId);

      const svcList = await call(
        services.list,
        { environmentId: active.envId },
        ctx,
      );
      expect(svcList).toHaveLength(1);
      expect(svcList[0].latestDeployment?.id).toBe(depId);
    } finally {
      await cleanupTracker(tracker);
    }
  });
});
