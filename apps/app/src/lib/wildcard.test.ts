import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call, ORPCError } from "@orpc/server";
import { settings as settingsRouter } from "../server/settings";
import { getSetting, setSetting } from "./auth";
import { isCaddyConfigDrifted } from "./caddy-reconcile";
import { db } from "./db";
import {
  applyWildcardConfig,
  computeDesiredCaddyConfig,
  removeWildcardConfig,
  WildcardCaddySyncError,
} from "./domains";
import {
  newDeploymentId,
  newDomainId,
  newEnvironmentId,
  newProjectId,
  newServiceId,
} from "./id";
import { runMigrations } from "./migrate";

interface MockCaddyController {
  url: string;
  lastAcceptedConfig: unknown;
  rejectNext: { status: number; body: string } | null;
  requests: unknown[];
  close: () => Promise<void>;
}

async function startMockCaddyAdmin(): Promise<MockCaddyController> {
  const controller: MockCaddyController = {
    url: "",
    lastAcceptedConfig: null,
    rejectNext: null,
    requests: [],
    close: async () => {},
  };

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      if (req.method === "POST" && req.url === "/load") {
        const parsed = bodyStr ? JSON.parse(bodyStr) : null;
        controller.requests.push(parsed);
        if (controller.rejectNext) {
          const { status, body } = controller.rejectNext;
          controller.rejectNext = null;
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(body);
          return;
        }
        controller.lastAcceptedConfig = parsed;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      if (req.method === "GET" && req.url === "/config/") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(controller.lastAcceptedConfig ?? {}));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind mock Caddy admin server");
  }
  controller.url = `http://127.0.0.1:${addr.port}`;
  controller.close = () =>
    new Promise<void>((resolve) => server.close(() => resolve()));
  return controller;
}

const SETTING_KEYS = [
  "domain",
  "email",
  "ssl_enabled",
  "ssl_staging",
  "wildcard_domain",
  "dns_provider",
  "dns_api_token",
  "wildcard_requested_domain",
  "wildcard_last_error",
] as const;

describe("wildcard switch, rollback, redaction, and domain migration", () => {
  const originalSettings = new Map<string, string | null>();
  const originalCaddyAdmin = process.env.FROST_CADDY_ADMIN_URL;
  const projectIdsToClean: string[] = [];
  let mockCaddy: MockCaddyController;

  beforeAll(async () => {
    runMigrations();
    for (const key of SETTING_KEYS) {
      originalSettings.set(key, await getSetting(key));
    }
    mockCaddy = await startMockCaddyAdmin();
    process.env.FROST_CADDY_ADMIN_URL = mockCaddy.url;
  });

  afterEach(async () => {
    for (const projectId of projectIdsToClean.splice(0)) {
      await db.deleteFrom("projects").where("id", "=", projectId).execute();
    }
    mockCaddy.rejectNext = null;
    mockCaddy.requests = [];
    mockCaddy.lastAcceptedConfig = null;
  });

  afterAll(async () => {
    await mockCaddy.close();
    if (originalCaddyAdmin === undefined) {
      delete process.env.FROST_CADDY_ADMIN_URL;
    } else {
      process.env.FROST_CADDY_ADMIN_URL = originalCaddyAdmin;
    }
    for (const key of SETTING_KEYS) {
      const val = originalSettings.get(key);
      if (val === null || val === undefined) {
        await db.deleteFrom("settings").where("key", "=", key).execute();
      } else {
        await setSetting(key, val);
      }
    }
  });

  async function seedRunningService(opts: {
    projectId: string;
    environmentId: string;
    name: string;
    hostname: string;
    hostPort: number;
    serviceType?: "app" | "database" | "object-storage";
  }) {
    const now = Date.now();
    const serviceId = newServiceId();
    const deploymentId = newDeploymentId();
    await db
      .insertInto("services")
      .values({
        id: serviceId,
        environmentId: opts.environmentId,
        name: opts.name,
        hostname: opts.hostname,
        deployType: "image",
        serviceType: opts.serviceType ?? "app",
        imageUrl: "nginx:alpine",
        containerPort: 80,
        createdAt: now,
      })
      .execute();
    await db
      .insertInto("deployments")
      .values({
        id: deploymentId,
        serviceId,
        environmentId: opts.environmentId,
        commitSha: "abc123",
        status: "running",
        hostPort: opts.hostPort,
        createdAt: now,
      })
      .execute();
    await db
      .updateTable("services")
      .set({ currentDeploymentId: deploymentId })
      .where("id", "=", serviceId)
      .execute();
    return { serviceId, deploymentId };
  }

  test("rejects failed Caddy switch without mutating active wildcard or leaking tokens, then migrates all route types on success", async () => {
    const now = Date.now();
    const suffix = `${now}`;
    const base1 = `apps-${suffix}-a.example.com`;
    const base2 = `apps-${suffix}-b.example.com`;
    const frostDomain = `frost-${suffix}.example.com`;
    const token1 = "cfut_first_token_value_1234567890abcdefghijklmnopqrst";
    const token2 = "cfut_second_53char_token_abcdefghijklmnopqrstuvwxyz12";
    expect(token2.length).toBe(53);

    await setSetting("domain", frostDomain);
    await setSetting("email", "ops@example.com");
    await setSetting("ssl_enabled", "true");
    await setSetting("ssl_staging", "false");
    await setSetting("wildcard_domain", "");
    await setSetting("dns_provider", "");
    await setSetting("dns_api_token", "");
    await setSetting("wildcard_requested_domain", "");
    await setSetting("wildcard_last_error", "");

    const projectId = newProjectId();
    projectIdsToClean.push(projectId);
    const projectHostname = `proj${suffix.slice(-5)}`;
    await db
      .insertInto("projects")
      .values({
        id: projectId,
        name: "Wildcard Test",
        hostname: projectHostname,
        createdAt: now,
      })
      .execute();

    const prodEnvId = newEnvironmentId();
    const previewEnvId = newEnvironmentId();
    await db
      .insertInto("environments")
      .values([
        {
          id: prodEnvId,
          projectId,
          name: "production",
          type: "production",
          isEphemeral: false,
          createdAt: now,
        },
        {
          id: previewEnvId,
          projectId,
          name: "pr-42",
          type: "preview",
          isEphemeral: true,
          createdAt: now,
        },
      ])
      .execute();

    const prodSvc = await seedRunningService({
      projectId,
      environmentId: prodEnvId,
      name: "api",
      hostname: "api",
      hostPort: 14101,
    });
    const previewSvc = await seedRunningService({
      projectId,
      environmentId: previewEnvId,
      name: "web",
      hostname: "web",
      hostPort: 14102,
    });
    const customLabelSvc = await seedRunningService({
      projectId,
      environmentId: prodEnvId,
      name: "docs",
      hostname: "docs",
      hostPort: 14103,
    });
    const preexistingDestSvc = await seedRunningService({
      projectId,
      environmentId: prodEnvId,
      name: "app",
      hostname: "app",
      hostPort: 14104,
    });
    const collidingSvc = await seedRunningService({
      projectId,
      environmentId: prodEnvId,
      name: "worker",
      hostname: "worker",
      hostPort: 14105,
    });

    // 1. Initial wildcard activation on base1
    const firstResult = await applyWildcardConfig({
      wildcardDomain: base1,
      dnsProvider: "cloudflare",
      dnsApiToken: token1,
    });
    expect(firstResult.activeWildcardDomain).toBe(base1);
    expect(firstResult.backfilledCount).toBe(5);
    expect(firstResult.migratedCount).toBe(0);

    // Customize label on customLabelSvc's system domain
    const customLabelName = `fancy-docs-${suffix.slice(-4)}`;
    await db
      .updateTable("domains")
      .set({ domain: `${customLabelName}.${base1}` })
      .where("serviceId", "=", customLabelSvc.serviceId)
      .where("isSystem", "=", true)
      .execute();

    // Add explicit custom domain + redirect targeting prodSvc's old generated domain
    const explicitCustomDomain = `custom-${suffix}.example.org`;
    const redirectCustomDomain = `www-${suffix}.example.org`;
    const prodOldDomain = `api-${projectHostname}.${base1}`;
    await db
      .insertInto("domains")
      .values([
        {
          id: newDomainId(),
          serviceId: prodSvc.serviceId,
          environmentId: prodEnvId,
          domain: explicitCustomDomain,
          type: "proxy",
          redirectTarget: null,
          redirectCode: null,
          dnsVerified: true,
          sslStatus: "active",
          isSystem: false,
          createdAt: now + 1,
        },
        {
          id: newDomainId(),
          serviceId: prodSvc.serviceId,
          environmentId: prodEnvId,
          domain: redirectCustomDomain,
          type: "redirect",
          redirectTarget: prodOldDomain,
          redirectCode: 301,
          dnsVerified: true,
          sslStatus: "active",
          isSystem: false,
          createdAt: now + 2,
        },
      ])
      .execute();

    // Add a pre-existing destination route on the SAME service (unverified custom proxy)
    const preexistingDestDomain = `app-${projectHostname}.${base2}`;
    await db
      .insertInto("domains")
      .values({
        id: newDomainId(),
        serviceId: preexistingDestSvc.serviceId,
        environmentId: prodEnvId,
        domain: preexistingDestDomain,
        type: "proxy",
        redirectTarget: null,
        redirectCode: null,
        dnsVerified: false,
        sslStatus: "pending",
        isSystem: false,
        createdAt: now + 3,
      })
      .execute();

    // Add a domain on prodSvc that collides with collidingSvc's destination on base2
    const collidingDestDomain = `worker-${projectHostname}.${base2}`;
    await db
      .insertInto("domains")
      .values({
        id: newDomainId(),
        serviceId: prodSvc.serviceId,
        environmentId: prodEnvId,
        domain: collidingDestDomain,
        type: "proxy",
        redirectTarget: null,
        redirectCode: null,
        dnsVerified: true,
        sslStatus: "active",
        isSystem: false,
        createdAt: now + 4,
      })
      .execute();

    // Also create a new service with NO system domain yet to verify backfill on switch
    const unbackfilledSvc = await seedRunningService({
      projectId,
      environmentId: prodEnvId,
      name: "fresh",
      hostname: "fresh",
      hostPort: 14106,
    });

    const domainsBeforeFailedSwitch = await db
      .selectFrom("domains")
      .select(["id", "serviceId", "domain", "isSystem", "redirectTarget"])
      .orderBy("id", "asc")
      .execute();
    const caddyConfigBeforeFailedSwitch = mockCaddy.lastAcceptedConfig;

    // 2. Attempt switch to base2 when Caddy rejects with raw token embedded
    mockCaddy.rejectNext = {
      status: 400,
      body: JSON.stringify({
        error: `loading new config: provisioning tls: API token '${token2}' appears invalid`,
      }),
    };

    let caughtError: unknown = null;
    try {
      await applyWildcardConfig({
        wildcardDomain: base2,
        dnsProvider: "cloudflare",
        dnsApiToken: token2,
      });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(WildcardCaddySyncError);
    const syncErr = caughtError as WildcardCaddySyncError;
    expect(syncErr.activeWildcardDomain).toBe(base1);
    expect(syncErr.requestedWildcardDomain).toBe(base2);
    expect(syncErr.message).not.toContain(token2);
    expect(syncErr.message).not.toContain(token1);
    expect(syncErr.message).toContain("[REDACTED]");

    // Active wildcard remains base1; requested + redacted error are recorded
    expect(await getSetting("wildcard_domain")).toBe(base1);
    expect(await getSetting("wildcard_requested_domain")).toBe(base2);
    const storedLastError = await getSetting("wildcard_last_error");
    expect(storedLastError).toBeTruthy();
    expect(storedLastError).not.toContain(token2);
    expect(storedLastError).toContain("[REDACTED]");

    // Existing DB domains and active Caddy config are completely untouched
    const domainsAfterFailedSwitch = await db
      .selectFrom("domains")
      .select(["id", "serviceId", "domain", "isSystem", "redirectTarget"])
      .orderBy("id", "asc")
      .execute();
    expect(domainsAfterFailedSwitch).toEqual(domainsBeforeFailedSwitch);
    expect(mockCaddy.lastAcceptedConfig).toEqual(caddyConfigBeforeFailedSwitch);

    // 3. Retry switch to base2 when Caddy accepts
    const switchResult = await applyWildcardConfig({
      wildcardDomain: base2,
      dnsProvider: "cloudflare",
      dnsApiToken: token2,
    });
    expect(switchResult.activeWildcardDomain).toBe(base2);
    expect(switchResult.requestedWildcardDomain).toBe(base2);
    expect(switchResult.migratedCount).toBe(5);
    expect(switchResult.backfilledCount).toBe(1);

    // Active updated; failed request state cleared
    expect(await getSetting("wildcard_domain")).toBe(base2);
    expect(await getSetting("wildcard_requested_domain")).toBe("");
    expect(await getSetting("wildcard_last_error")).toBe("");

    // Verify migrated domains for every service
    const byService = async (serviceId: string) =>
      db
        .selectFrom("domains")
        .selectAll()
        .where("serviceId", "=", serviceId)
        .execute();

    // Production service: system domain migrated, explicit custom preserved, redirect retargeted, colliding custom preserved
    const prodDomains = await byService(prodSvc.serviceId);
    expect(prodDomains.find((d) => Boolean(d.isSystem))?.domain).toBe(
      `api-${projectHostname}.${base2}`,
    );
    expect(
      prodDomains.find((d) => d.domain === explicitCustomDomain && !d.isSystem),
    ).toBeTruthy();
    expect(
      prodDomains.find((d) => d.domain === collidingDestDomain && !d.isSystem),
    ).toBeTruthy();
    expect(
      prodDomains.find((d) => d.domain === redirectCustomDomain)
        ?.redirectTarget,
    ).toBe(`api-${projectHostname}.${base2}`);

    // Preview service migrated
    const previewDomains = await byService(previewSvc.serviceId);
    expect(previewDomains).toHaveLength(1);
    expect(previewDomains[0]?.domain).toBe(
      `web-pr-42-${projectHostname}.${base2}`,
    );

    // Customized label preserved on new suffix
    const customLabelDomains = await byService(customLabelSvc.serviceId);
    expect(customLabelDomains).toHaveLength(1);
    expect(customLabelDomains[0]?.domain).toBe(`${customLabelName}.${base2}`);

    // Pre-existing destination route on the SAME service consolidated without duplication
    const preexistingDomains = await byService(preexistingDestSvc.serviceId);
    expect(preexistingDomains).toHaveLength(1);
    expect(preexistingDomains[0]?.domain).toBe(preexistingDestDomain);
    expect(Boolean(preexistingDomains[0]?.isSystem)).toBe(true);
    expect(Boolean(preexistingDomains[0]?.dnsVerified)).toBe(true);
    expect(preexistingDomains[0]?.sslStatus).toBe("active");

    // Colliding service disambiguated without stealing prodSvc's explicit custom domain
    const collidingDomains = await byService(collidingSvc.serviceId);
    expect(collidingDomains).toHaveLength(1);
    expect(collidingDomains[0]?.domain).toBe(
      `worker-${projectHostname}-2.${base2}`,
    );

    // Previously un-backfilled service got a new system domain on base2
    const unbackfilledDomains = await byService(unbackfilledSvc.serviceId);
    expect(unbackfilledDomains).toHaveLength(1);
    expect(unbackfilledDomains[0]?.domain).toBe(
      `fresh-${projectHostname}.${base2}`,
    );

    // Loaded Caddy config matches post-commit desired config (no drift!)
    const postCommitDesired = await computeDesiredCaddyConfig();
    expect(
      isCaddyConfigDrifted(
        postCommitDesired.config,
        mockCaddy.lastAcceptedConfig,
      ),
    ).toBe(false);

    // 4. Removal rejects cleanly without wiping active settings if Caddy fails
    mockCaddy.rejectNext = {
      status: 500,
      body: `error referencing ${token2}`,
    };
    let deleteErr: unknown = null;
    try {
      await removeWildcardConfig();
    } catch (err) {
      deleteErr = err;
    }
    expect(deleteErr).toBeInstanceOf(Error);
    expect((deleteErr as Error).message).not.toContain(token2);
    expect(await getSetting("wildcard_domain")).toBe(base2);

    // Removal succeeds when Caddy accepts
    await removeWildcardConfig();
    expect(await getSetting("wildcard_domain")).toBe("");
    expect(await getSetting("dns_provider")).toBe("");
    expect(await getSetting("dns_api_token")).toBe("");
  });

  test("API settings.wildcard endpoints distinguish active vs requested and never log or return tokens on failure", async () => {
    const now = Date.now();
    const suffix = `${now}`;
    const base1 = `api-a-${suffix}.example.com`;
    const base2 = `api-b-${suffix}.example.com`;
    const token1 = "cfut_api_active_token_1234567890abcdefghijklmnopqrstu";
    const token2 = "cfut_api_failed_53char_token_abcdefghijklmnopqrstuv12";
    expect(token2.length).toBe(53);

    await setSetting("domain", `frost-api-${suffix}.example.com`);
    await setSetting("email", "api-ops@example.com");
    await setSetting("ssl_enabled", "true");
    await setSetting("wildcard_domain", "");
    await setSetting("dns_provider", "");
    await setSetting("dns_api_token", "");
    await setSetting("wildcard_requested_domain", "");
    await setSetting("wildcard_last_error", "");

    // Set base1 active via applyWildcardConfig (skips external Cloudflare DNS call)
    await applyWildcardConfig({
      wildcardDomain: base1,
      dnsProvider: "cloudflare",
      dnsApiToken: token1,
    });

    const testContext = {
      headers: new Headers(),
      requestId: "test-wildcard",
    };

    const beforeGet = await call(settingsRouter.wildcard.get, undefined, {
      context: testContext,
    });
    expect(beforeGet.wildcardDomain).toBe(base1);
    expect(beforeGet.activeWildcardDomain).toBe(base1);
    expect(beforeGet.requestedWildcardDomain).toBeNull();
    expect(beforeGet.lastError).toBeNull();
    expect(beforeGet.configured).toBe(true);

    // Reject switch via settings.wildcard.set and capture console.error
    mockCaddy.rejectNext = {
      status: 400,
      body: `loading new config: API token '${token2}' appears invalid`,
    };
    const logged: string[] = [];
    const origConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map((a) => String(a)).join(" "));
    };

    let apiError: unknown = null;
    try {
      await call(
        settingsRouter.wildcard.set,
        {
          wildcardDomain: base2,
          dnsProvider: "cloudflare",
          dnsApiToken: token2,
        },
        { context: testContext },
      );
    } catch (err) {
      apiError = err;
    } finally {
      console.error = origConsoleError;
    }

    expect(apiError).toBeInstanceOf(ORPCError);
    const orpcErr = apiError as ORPCError<string, unknown>;
    expect(orpcErr.status).toBe(502);
    expect(orpcErr.message).not.toContain(token2);
    expect(orpcErr.message).not.toContain(token1);
    expect(orpcErr.message).toContain("[REDACTED]");
    expect(logged.join("\n")).not.toContain(token2);
    expect(logged.join("\n")).not.toContain(token1);

    const afterFailedGet = await call(settingsRouter.wildcard.get, undefined, {
      context: testContext,
    });
    expect(afterFailedGet.wildcardDomain).toBe(base1);
    expect(afterFailedGet.activeWildcardDomain).toBe(base1);
    expect(afterFailedGet.requestedWildcardDomain).toBe(base2);
    expect(afterFailedGet.configured).toBe(true);
    expect(afterFailedGet.lastError).toBeTruthy();
    expect(afterFailedGet.lastError).not.toContain(token2);
    expect(afterFailedGet.lastError).toContain("[REDACTED]");
  });
});

describe("install/update script caddy_cloudflare_version_ok helper", () => {
  function runScriptHelper(scriptPath: string, modulesOutput: string): number {
    const content = readFileSync(scriptPath, "utf8");
    const minMatch = content.match(/CADDY_CLOUDFLARE_MIN_VERSION="([^"]+)"/);
    const fnMatch = content.match(
      /caddy_cloudflare_version_ok\(\) \{[\s\S]*?\n\}/,
    );
    if (!minMatch || !fnMatch) {
      throw new Error(`Helper not found in ${scriptPath}`);
    }

    const dir = mkdtempSync(join(tmpdir(), "frost-caddy-ver-"));
    try {
      const fakeCaddy = join(dir, "caddy");
      writeFileSync(
        fakeCaddy,
        `#!/bin/sh\ncat <<'EOF'\n${modulesOutput}\nEOF\n`,
      );
      chmodSync(fakeCaddy, 0o755);

      const runner = `${minMatch[0]}\n${fnMatch[0]}\ncaddy_cloudflare_version_ok "${fakeCaddy}"\n`;
      try {
        execFileSync("bash", ["-c", runner], { stdio: "ignore" });
        return 0;
      } catch (err) {
        return (err as { status?: number }).status ?? 1;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  for (const relPath of [
    "../../install.sh",
    "../../update.sh",
    "../marketing/public/install.sh",
  ]) {
    test(`enforces >= v0.2.4 in ${relPath}`, () => {
      const fullPath = join(import.meta.dir, "..", "..", relPath);
      expect(
        runScriptHelper(
          fullPath,
          "dns.providers.cloudflare v0.2.2 github.com/caddy-dns/cloudflare",
        ),
      ).toBe(1);
      expect(
        runScriptHelper(
          fullPath,
          "dns.providers.cloudflare v0.2.3 github.com/caddy-dns/cloudflare",
        ),
      ).toBe(1);
      expect(
        runScriptHelper(
          fullPath,
          "dns.providers.cloudflare v0.2.4-rc.1 github.com/caddy-dns/cloudflare",
        ),
      ).toBe(1);
      expect(
        runScriptHelper(fullPath, "dns.providers.cloudflare (devel)"),
      ).toBe(1);
      expect(runScriptHelper(fullPath, "http.handlers.reverse_proxy")).toBe(1);
      expect(
        runScriptHelper(
          fullPath,
          "dns.providers.cloudflare v0.2.4 github.com/caddy-dns/cloudflare",
        ),
      ).toBe(0);
      expect(
        runScriptHelper(
          fullPath,
          "dns.providers.cloudflare v0.2.5 github.com/caddy-dns/cloudflare",
        ),
      ).toBe(0);
      expect(
        runScriptHelper(
          fullPath,
          "dns.providers.cloudflare v0.10.0 github.com/caddy-dns/cloudflare",
        ),
      ).toBe(0);
    });
  }
});
