import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, execSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import https from "node:https";
import { createServer as createNetServer } from "node:net";
import type { TLSSocket } from "node:tls";
import { getSetting, setSetting } from "./auth";
import { db } from "./db";
import {
  applyWildcardConfig,
  type CaddyConfig,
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

function hasDocker(): boolean {
  try {
    execSync("docker info", { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Expected numeric port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function startUpstreamServer(
  body: string,
): Promise<{ port: number; close: () => Promise<void> }> {
  const srv: Server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(body);
  });
  await new Promise<void>((resolve) =>
    srv.listen(0, "0.0.0.0", () => resolve()),
  );
  const addr = srv.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected numeric upstream port");
  }
  return {
    port: addr.port,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

function httpsGet(
  port: number,
  host: string,
  path = "/",
): Promise<{
  statusCode: number;
  body: string;
  location?: string;
  certAltNames?: string;
}> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: "127.0.0.1",
        port,
        servername: host,
        path,
        method: "GET",
        headers: { Host: host },
        rejectUnauthorized: false,
        timeout: 10000,
      },
      (res) => {
        const socket = res.socket as TLSSocket | null;
        const certAltNames = socket?.getPeerCertificate()?.subjectaltname;
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            location: res.headers.location,
            certAltNames,
          });
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error(`HTTPS request timed out for ${host}`));
    });
    req.end();
  });
}

async function waitForHttps(
  port: number,
  host: string,
  expectedStatus: number,
  timeoutMs = 15000,
): Promise<{
  statusCode: number;
  body: string;
  location?: string;
  certAltNames?: string;
}> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await httpsGet(port, host);
      if (res.statusCode === expectedStatus) {
        return res;
      }
      lastError = new Error(
        `Expected ${expectedStatus}, got ${res.statusCode}`,
      );
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`Timed out waiting for HTTPS ${host}`);
}

/**
 * Translates Frost's production Caddy config so it runs against a local Docker
 * Caddy instance without external ACME/Cloudflare dependencies while keeping
 * every generated HTTP/HTTPS route matcher, reverse proxy, redirect, and
 * wildcard catch-all intact.
 */
function adaptConfigForLocalCaddyContainer(config: CaddyConfig): unknown {
  const clone = JSON.parse(JSON.stringify(config)) as {
    admin?: { listen: string };
    apps: {
      http: {
        servers: {
          https: {
            listen: string[];
            routes: Array<{
              match?: Array<{ host?: string[] }>;
              handle: Array<{
                handler: string;
                upstreams?: Array<{ dial: string }>;
              }>;
            }>;
          };
          http?: unknown;
        };
      };
      tls?: {
        automation?: {
          policies?: Array<{
            subjects?: string[];
            issuers?: Array<Record<string, unknown>>;
          }>;
        };
      };
    };
  };

  clone.admin = { listen: "0.0.0.0:2019" };

  for (const route of clone.apps.http.servers.https.routes) {
    for (const handler of route.handle) {
      if (handler.handler === "reverse_proxy" && handler.upstreams) {
        handler.upstreams = handler.upstreams.map((u) => ({
          dial: u.dial
            .replace(/^127\.0\.0\.1:/, "host.docker.internal:")
            .replace(/^localhost:/, "host.docker.internal:"),
        }));
      }
    }
  }

  if (clone.apps.tls?.automation?.policies) {
    for (const policy of clone.apps.tls.automation.policies) {
      policy.issuers = [{ module: "internal" }];
    }
  }

  return clone;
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

const dockerAvailable = hasDocker();

describe.skipIf(!dockerAvailable)(
  "wildcard switch over HTTPS (Caddy Docker integration)",
  () => {
    const containerName = `frost-wildcard-caddy-${Date.now()}`;
    const originalSettings = new Map<string, string | null>();
    const originalCaddyAdmin = process.env.FROST_CADDY_ADMIN_URL;
    const projectIds: string[] = [];
    const closers: Array<() => Promise<void>> = [];

    let caddyAdminPort = 0;
    let caddyHttpsPort = 0;
    let relayRejectNext: { status: number; body: string } | null = null;
    const forwardedRawConfigs: CaddyConfig[] = [];

    beforeAll(async () => {
      runMigrations();
      for (const key of SETTING_KEYS) {
        originalSettings.set(key, await getSetting(key));
      }

      caddyAdminPort = await getFreePort();
      caddyHttpsPort = await getFreePort();

      // Start Caddy v2.10.2 container with admin API reachable from the host.
      execFileSync(
        "docker",
        [
          "run",
          "-d",
          "--rm",
          "--name",
          containerName,
          "--add-host=host.docker.internal:host-gateway",
          "-p",
          `127.0.0.1:${caddyAdminPort}:2019`,
          "-p",
          `127.0.0.1:${caddyHttpsPort}:443`,
          "caddy:2.10.2-alpine",
          "sh",
          "-c",
          "printf '{\n  admin 0.0.0.0:2019\n}\n' > /tmp/Caddyfile && exec caddy run --config /tmp/Caddyfile",
        ],
        { stdio: "ignore", timeout: 120000 },
      );

      // Wait for Caddy admin API to come up
      const deadline = Date.now() + 20000;
      let ready = false;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`http://127.0.0.1:${caddyAdminPort}/config/`);
          if (res.ok) {
            ready = true;
            break;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 200));
      }
      if (!ready) {
        throw new Error("Caddy container admin API did not become ready");
      }

      // Relay admin requests from Frost to the Caddy container, adapting only
      // ACME issuers -> internal TLS and loopback upstreams -> host.docker.internal.
      const relayServer = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", async () => {
          try {
            if (req.method === "POST" && req.url === "/load") {
              const rawConfig = JSON.parse(
                Buffer.concat(chunks).toString("utf8"),
              ) as CaddyConfig;
              forwardedRawConfigs.push(rawConfig);

              if (relayRejectNext) {
                const { status, body } = relayRejectNext;
                relayRejectNext = null;
                res.writeHead(status, { "Content-Type": "application/json" });
                res.end(body);
                return;
              }

              const adapted = adaptConfigForLocalCaddyContainer(rawConfig);
              const caddyRes = await fetch(
                `http://127.0.0.1:${caddyAdminPort}/load`,
                {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(adapted),
                },
              );
              const text = await caddyRes.text();
              res.writeHead(caddyRes.status, {
                "Content-Type": "application/json",
              });
              res.end(text);
              return;
            }

            const upstreamRes = await fetch(
              `http://127.0.0.1:${caddyAdminPort}${req.url}`,
            );
            const text = await upstreamRes.text();
            res.writeHead(upstreamRes.status, {
              "Content-Type": "application/json",
            });
            res.end(text);
          } catch (err) {
            res.writeHead(502);
            res.end(err instanceof Error ? err.message : "relay error");
          }
        });
      });

      await new Promise<void>((resolve) =>
        relayServer.listen(0, "127.0.0.1", () => resolve()),
      );
      const relayAddr = relayServer.address();
      if (!relayAddr || typeof relayAddr === "string") {
        throw new Error("Failed to bind Caddy relay");
      }
      closers.push(
        () =>
          new Promise<void>((resolve) => relayServer.close(() => resolve())),
      );
      process.env.FROST_CADDY_ADMIN_URL = `http://127.0.0.1:${relayAddr.port}`;
    }, 120000);

    afterAll(async () => {
      try {
        execFileSync("docker", ["rm", "-f", containerName], {
          stdio: "ignore",
          timeout: 15000,
        });
      } catch {}
      for (const close of closers) {
        await close();
      }
      for (const projectId of projectIds) {
        await db.deleteFrom("projects").where("id", "=", projectId).execute();
      }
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

    test("switches between two wildcard bases and serves existing prod, preview, custom-label, pre-existing-destination, and explicit custom routes over HTTPS", async () => {
      const now = Date.now();
      const tag = `${now}`.slice(-6);
      const base1 = `apps-${tag}-one.example.com`;
      const base2 = `apps-${tag}-two.example.com`;
      const token1 = "cfut_live_test_token_one_1234567890abcdefghijklmnopqr";
      const token2 = "cfut_live_test_token_two_abcdefghijklmnopqrstuvwxyz12";

      await setSetting("domain", `frost-${tag}.example.com`);
      await setSetting("email", "https-test@example.com");
      await setSetting("ssl_enabled", "true");
      await setSetting("ssl_staging", "false");
      await setSetting("wildcard_domain", "");
      await setSetting("dns_provider", "");
      await setSetting("dns_api_token", "");
      await setSetting("wildcard_requested_domain", "");
      await setSetting("wildcard_last_error", "");

      const prodUpstream = await startUpstreamServer("hello-from-prod");
      const previewUpstream = await startUpstreamServer("hello-from-preview");
      const customLabelUpstream = await startUpstreamServer(
        "hello-from-custom-label",
      );
      const preexistingUpstream = await startUpstreamServer(
        "hello-from-preexisting",
      );
      closers.push(
        prodUpstream.close,
        previewUpstream.close,
        customLabelUpstream.close,
        preexistingUpstream.close,
      );

      const projectId = newProjectId();
      projectIds.push(projectId);
      const projectHostname = `p${tag}`;
      await db
        .insertInto("projects")
        .values({
          id: projectId,
          name: "HTTPS Wildcard Project",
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
            name: "pr-7",
            type: "preview",
            isEphemeral: true,
            createdAt: now,
          },
        ])
        .execute();

      const seedService = async (
        environmentId: string,
        name: string,
        hostname: string,
        hostPort: number,
      ) => {
        const serviceId = newServiceId();
        const deploymentId = newDeploymentId();
        await db
          .insertInto("services")
          .values({
            id: serviceId,
            environmentId,
            name,
            hostname,
            deployType: "image",
            serviceType: "app",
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
            environmentId,
            commitSha: "deadbeef",
            status: "running",
            hostPort,
            createdAt: now,
          })
          .execute();
        await db
          .updateTable("services")
          .set({ currentDeploymentId: deploymentId })
          .where("id", "=", serviceId)
          .execute();
        return serviceId;
      };

      const prodServiceId = await seedService(
        prodEnvId,
        "api",
        "api",
        prodUpstream.port,
      );
      const previewServiceId = await seedService(
        previewEnvId,
        "web",
        "web",
        previewUpstream.port,
      );
      const customLabelServiceId = await seedService(
        prodEnvId,
        "docs",
        "docs",
        customLabelUpstream.port,
      );
      const preexistingServiceId = await seedService(
        prodEnvId,
        "portal",
        "portal",
        preexistingUpstream.port,
      );

      // Activate initial wildcard base1
      await applyWildcardConfig({
        wildcardDomain: base1,
        dnsProvider: "cloudflare",
        dnsApiToken: token1,
      });

      // Customize one generated subdomain label, add an explicit custom domain,
      // add a redirect targeting the old generated hostname, and add a
      // pre-existing destination route on base2 for preexistingServiceId.
      const customLabel = `custom-docs-${tag}`;
      await db
        .updateTable("domains")
        .set({ domain: `${customLabel}.${base1}` })
        .where("serviceId", "=", customLabelServiceId)
        .where("isSystem", "=", true)
        .execute();

      const explicitCustom = `custom-${tag}.example.org`;
      const redirectCustom = `redir-${tag}.example.org`;
      const prodOldHost = `api-${projectHostname}.${base1}`;
      const preexistingNewHost = `portal-${projectHostname}.${base2}`;

      await db
        .insertInto("domains")
        .values([
          {
            id: newDomainId(),
            serviceId: prodServiceId,
            environmentId: prodEnvId,
            domain: explicitCustom,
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
            serviceId: prodServiceId,
            environmentId: prodEnvId,
            domain: redirectCustom,
            type: "redirect",
            redirectTarget: prodOldHost,
            redirectCode: 301,
            dnsVerified: true,
            sslStatus: "active",
            isSystem: false,
            createdAt: now + 2,
          },
          {
            id: newDomainId(),
            serviceId: preexistingServiceId,
            environmentId: prodEnvId,
            domain: preexistingNewHost,
            type: "proxy",
            redirectTarget: null,
            redirectCode: null,
            dnsVerified: false,
            sslStatus: "pending",
            isSystem: false,
            createdAt: now + 3,
          },
        ])
        .execute();

      // Re-sync base1 so Caddy has the customized label & custom domains loaded
      await applyWildcardConfig({
        wildcardDomain: base1,
        dnsProvider: "cloudflare",
        dnsApiToken: token1,
      });

      // Verify initial HTTPS routes on base1
      const prodBefore = await waitForHttps(caddyHttpsPort, prodOldHost, 200);
      expect(prodBefore.body).toBe("hello-from-prod");

      const previewBefore = await waitForHttps(
        caddyHttpsPort,
        `web-pr-7-${projectHostname}.${base1}`,
        200,
      );
      expect(previewBefore.body).toBe("hello-from-preview");

      const customLabelBefore = await waitForHttps(
        caddyHttpsPort,
        `${customLabel}.${base1}`,
        200,
      );
      expect(customLabelBefore.body).toBe("hello-from-custom-label");

      // Simulate Caddy rejecting a switch to base2 with the raw token in error
      relayRejectNext = {
        status: 400,
        body: `loading tls app module: API token '${token2}' appears invalid`,
      };
      let failedErr: unknown = null;
      try {
        await applyWildcardConfig({
          wildcardDomain: base2,
          dnsProvider: "cloudflare",
          dnsApiToken: token2,
        });
      } catch (err) {
        failedErr = err;
      }
      expect(failedErr).toBeInstanceOf(WildcardCaddySyncError);
      expect((failedErr as Error).message).not.toContain(token2);

      // Previous HTTPS routes on base1 MUST still be serving!
      const prodStillServing = await httpsGet(caddyHttpsPort, prodOldHost);
      expect(prodStillServing.statusCode).toBe(200);
      expect(prodStillServing.body).toBe("hello-from-prod");

      // Now perform the successful switch to base2
      const switchRes = await applyWildcardConfig({
        wildcardDomain: base2,
        dnsProvider: "cloudflare",
        dnsApiToken: token2,
      });
      expect(switchRes.activeWildcardDomain).toBe(base2);
      expect(switchRes.migratedCount).toBe(4);

      // Verify the raw Frost Caddy config included the Cloudflare DNS-01 policy for *.base2
      const latestRaw = forwardedRawConfigs[forwardedRawConfigs.length - 1];
      const wildcardPolicy = latestRaw?.apps.tls?.automation.policies.find(
        (p) =>
          Array.isArray((p as { subjects?: string[] }).subjects) &&
          (p as { subjects: string[] }).subjects.includes(`*.${base2}`),
      );
      expect(wildcardPolicy).toBeTruthy();

      // Verify every migrated route over real HTTPS on base2!
      const prodNewHost = `api-${projectHostname}.${base2}`;
      const prodAfter = await waitForHttps(caddyHttpsPort, prodNewHost, 200);
      expect(prodAfter.body).toBe("hello-from-prod");
      expect(prodAfter.certAltNames).toContain(`*.${base2}`);

      const previewAfter = await waitForHttps(
        caddyHttpsPort,
        `web-pr-7-${projectHostname}.${base2}`,
        200,
      );
      expect(previewAfter.body).toBe("hello-from-preview");

      const customLabelAfter = await waitForHttps(
        caddyHttpsPort,
        `${customLabel}.${base2}`,
        200,
      );
      expect(customLabelAfter.body).toBe("hello-from-custom-label");

      const preexistingAfter = await waitForHttps(
        caddyHttpsPort,
        preexistingNewHost,
        200,
      );
      expect(preexistingAfter.body).toBe("hello-from-preexisting");

      // Explicit custom domain preserved
      const customAfter = await waitForHttps(
        caddyHttpsPort,
        explicitCustom,
        200,
      );
      expect(customAfter.body).toBe("hello-from-prod");

      // Redirect retargeted to the new base2 hostname
      const redirAfter = await waitForHttps(
        caddyHttpsPort,
        redirectCustom,
        301,
      );
      expect(redirAfter.location).toBe(`https://${prodNewHost}/`);

      // Wildcard 404 catch-all on base2
      const missingAfter = await waitForHttps(
        caddyHttpsPort,
        `does-not-exist.${base2}`,
        404,
      );
      expect(missingAfter.body).toBe("Service not found");

      // Old base1 hostname no longer serves the app after switching to base2
      let oldHostServed = false;
      try {
        const oldRes = await httpsGet(caddyHttpsPort, prodOldHost);
        oldHostServed =
          oldRes.statusCode === 200 && oldRes.body === "hello-from-prod";
      } catch {
        oldHostServed = false;
      }
      expect(oldHostServed).toBe(false);

      // Verify no duplicate rows for preexistingServiceId and previewServiceId
      const preexistingRows = await db
        .selectFrom("domains")
        .selectAll()
        .where("serviceId", "=", preexistingServiceId)
        .execute();
      expect(preexistingRows).toHaveLength(1);
      expect(preexistingRows[0]?.domain).toBe(preexistingNewHost);

      const previewRows = await db
        .selectFrom("domains")
        .selectAll()
        .where("serviceId", "=", previewServiceId)
        .execute();
      expect(previewRows).toHaveLength(1);
      expect(previewRows[0]?.domain).toBe(
        `web-pr-7-${projectHostname}.${base2}`,
      );
    }, 60000);
  },
);
