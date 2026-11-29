import { promises as dns } from "node:dns";
import https from "node:https";
import { ORPCError } from "@orpc/server";
import {
  getAdminPasswordHash,
  getSetting,
  hashPassword,
  setAdminPasswordHash,
  setSetting,
  verifyPassword,
} from "@/lib/auth";
import { isCaddyRunning } from "@/lib/caddy";
import { createWildcardARecord } from "@/lib/cloudflare";
import { isDemoMode } from "@/lib/demo-mode";
import { normalizeDomainName } from "@/lib/domain-validation";
import {
  applyWildcardConfig,
  getDomainByName,
  getServerIp,
  removeWildcardConfig,
  syncCaddyConfig,
  WildcardCaddySyncError,
} from "@/lib/domains";
import { getFrostBackupStatus } from "@/lib/frost-db-backup";
import {
  buildManifest,
  clearGitHubAppCredentials,
  getGitHubAppCredentials,
  getInstallations,
  getOrCreateManifestState,
  saveGitHubAppCredentials,
} from "@/lib/github";
import { redactErrorMessage } from "@/lib/redact";
import { assertDemoWriteAllowed } from "./demo-guards";
import { os } from "./orpc";

async function resolveDomain(domain: string): Promise<string[]> {
  try {
    return await dns.resolve4(domain);
  } catch {
    return [];
  }
}

async function checkHttps(
  domain: string,
  rejectUnauthorized: boolean,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: domain,
        port: 443,
        method: "GET",
        timeout: 5000,
        rejectUnauthorized,
      },
      (res) => {
        resolve({ ok: true, status: res.statusCode });
      },
    );
    req.on("error", (err) => {
      resolve({ ok: false, error: err.message });
    });
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, error: "timeout" });
    });
    req.end();
  });
}

async function verifyDns(domain: string): Promise<boolean> {
  try {
    const [serverIp, domainIps] = await Promise.all([
      getServerIp(),
      dns.resolve4(domain),
    ]);
    return domainIps.includes(serverIp);
  } catch {
    return false;
  }
}

interface CloudflareVerifyResponse {
  success: boolean;
  errors: Array<{ code: number; message: string }>;
  messages: string[];
  result: {
    id: string;
    status: string;
  };
}

async function verifyCloudflareToken(apiToken: string): Promise<boolean> {
  const res = await fetch(
    "https://api.cloudflare.com/client/v4/user/tokens/verify",
    {
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(10000),
    },
  );

  if (!res.ok) {
    return false;
  }

  const data = (await res.json()) as CloudflareVerifyResponse;
  return data.success && data.result?.status === "active";
}

export const settings = {
  get: os.settings.get.handler(async () => {
    const isDev = process.env.NODE_ENV === "development";
    const demoMode = isDemoMode();

    const [domain, email, sslEnabled, serverIp] = await Promise.all([
      getSetting("domain"),
      getSetting("email"),
      getSetting("ssl_enabled"),
      isDev
        ? Promise.resolve("localhost")
        : getServerIp().catch(() => "localhost"),
    ]);

    return {
      domain,
      email,
      sslEnabled,
      serverIp,
      demoMode,
    };
  }),

  systemBackup: os.settings.systemBackup.handler(async () => {
    return getFrostBackupStatus();
  }),

  verifyDns: os.settings.verifyDns.handler(async ({ input }) => {
    const { domain } = input;

    const [serverIp, domainIps] = await Promise.all([
      getServerIp(),
      resolveDomain(domain),
    ]);

    const valid = domainIps.includes(serverIp);

    return {
      valid,
      serverIp,
      domainIp: domainIps[0] || null,
      allDomainIps: domainIps,
    };
  }),

  verifySsl: os.settings.verifySsl.handler(async ({ input }) => {
    assertDemoWriteAllowed("domain and ssl changes");

    const storedDomain = await getSetting("domain");
    if (!storedDomain || normalizeDomainName(storedDomain) !== input.domain) {
      throw new ORPCError("BAD_REQUEST", {
        message: "Domain does not match the configured Frost domain",
      });
    }
    const domain = input.domain;

    const staging = (await getSetting("ssl_staging")) === "true";

    const result = await checkHttps(domain, !staging);

    if (result.ok && result.status && result.status < 500) {
      await setSetting("ssl_enabled", "true");
      return { working: true };
    }

    return {
      working: false,
      error: result.error || `Server returned ${result.status}`,
    };
  }),

  enableSsl: os.settings.enableSsl.handler(async ({ input }) => {
    assertDemoWriteAllowed("domain and ssl changes");

    const { domain, email, staging = false } = input;

    const caddyRunning = await isCaddyRunning();
    if (!caddyRunning) {
      throw new ORPCError("BAD_REQUEST", {
        message: "Caddy is not running. Please ensure Caddy is installed.",
      });
    }

    const dnsValid = await verifyDns(domain);
    if (!dnsValid) {
      throw new ORPCError("BAD_REQUEST", {
        message:
          "DNS not configured correctly. Domain must point to this server.",
      });
    }

    const conflictingServiceDomain = await getDomainByName(domain);
    if (conflictingServiceDomain) {
      throw new ORPCError("CONFLICT", {
        message: "Domain is already attached to a service",
      });
    }

    const previous = {
      domain: await getSetting("domain"),
      email: await getSetting("email"),
      sslEnabled: await getSetting("ssl_enabled"),
      sslStaging: await getSetting("ssl_staging"),
    };

    await setSetting("domain", domain);
    await setSetting("email", email);
    await setSetting("ssl_enabled", "pending");
    await setSetting("ssl_staging", staging ? "true" : "false");

    try {
      await syncCaddyConfig();
    } catch (error) {
      await setSetting("domain", previous.domain ?? "");
      await setSetting("email", previous.email ?? "");
      await setSetting("ssl_enabled", previous.sslEnabled ?? "");
      await setSetting("ssl_staging", previous.sslStaging ?? "");
      throw new ORPCError("INTERNAL_SERVER_ERROR", {
        message:
          error instanceof Error ? error.message : "Failed to configure Caddy",
      });
    }

    return { success: true, status: "pending" };
  }),

  changePassword: os.settings.changePassword.handler(async ({ input }) => {
    assertDemoWriteAllowed("password changes");

    const { currentPassword, newPassword } = input;

    const storedHash = await getAdminPasswordHash();
    if (!storedHash) {
      throw new ORPCError("BAD_REQUEST", { message: "No password configured" });
    }

    const valid = await verifyPassword(currentPassword, storedHash);
    if (!valid) {
      throw new ORPCError("BAD_REQUEST", {
        message: "Current password is incorrect",
      });
    }

    const newHash = await hashPassword(newPassword);
    await setAdminPasswordHash(newHash);

    return { success: true };
  }),

  github: {
    get: os.settings.github.get.handler(async () => {
      const domain = await getSetting("domain");
      const sslEnabled = await getSetting("ssl_enabled");
      const creds = await getGitHubAppCredentials();
      const installations = await getInstallations();

      const hasDomain = Boolean(domain && sslEnabled === "true");
      const hasInstallation =
        installations.length > 0 || Boolean(creds?.installationId);

      return {
        hasDomain,
        domain,
        connected: creds !== null,
        installed: hasInstallation,
        appName: creds?.name || null,
        appSlug: creds?.slug || null,
        installations: installations.map((i) => ({
          id: Number(i.installationId),
          accountLogin: i.accountLogin,
          accountType: i.accountType,
        })),
      };
    }),

    manifest: os.settings.github.manifest.handler(async () => {
      const domain = await getSetting("domain");
      const sslEnabled = await getSetting("ssl_enabled");

      if (!domain || sslEnabled !== "true") {
        throw new ORPCError("BAD_REQUEST", {
          message: "Domain with SSL must be configured first",
        });
      }

      const manifest = buildManifest(domain) as Record<string, unknown>;
      const state = await getOrCreateManifestState();
      return { manifest, domain, state };
    }),

    disconnect: os.settings.github.disconnect.handler(async () => {
      assertDemoWriteAllowed("github changes");

      await clearGitHubAppCredentials();
      return { success: true };
    }),

    testCredentials: os.settings.github.testCredentials.handler(
      async ({ input }) => {
        assertDemoWriteAllowed("github changes");

        await saveGitHubAppCredentials(input);
        return { success: true };
      },
    ),
  },

  wildcard: {
    get: os.settings.wildcard.get.handler(async () => {
      const [
        rawWildcardDomain,
        rawRequestedWildcardDomain,
        rawLastError,
        rawDnsProvider,
        dnsApiToken,
      ] = await Promise.all([
        getSetting("wildcard_domain"),
        getSetting("wildcard_requested_domain"),
        getSetting("wildcard_last_error"),
        getSetting("dns_provider"),
        getSetting("dns_api_token"),
      ]);

      const activeWildcardDomain = rawWildcardDomain || null;
      const requestedWildcardDomain = rawRequestedWildcardDomain || null;
      const lastError = rawLastError || null;
      const dnsProvider = rawDnsProvider || null;

      return {
        wildcardDomain: activeWildcardDomain,
        activeWildcardDomain,
        requestedWildcardDomain,
        lastError,
        dnsProvider,
        configured: Boolean(activeWildcardDomain && dnsProvider && dnsApiToken),
        hasToken: Boolean(dnsApiToken),
      };
    }),

    set: os.settings.wildcard.set.handler(async ({ input }) => {
      assertDemoWriteAllowed("wildcard changes");

      const { wildcardDomain, dnsProvider, dnsApiToken } = input;

      if (dnsProvider !== "cloudflare") {
        throw new ORPCError("BAD_REQUEST", {
          message: "Only cloudflare is supported as DNS provider",
        });
      }

      const email = await getSetting("email");
      if (!email) {
        throw new ORPCError("BAD_REQUEST", {
          message:
            "SSL email must be configured before enabling a wildcard domain",
        });
      }

      let dnsWarning: string | undefined;
      try {
        const serverIp = await getServerIp();
        await createWildcardARecord(dnsApiToken, wildcardDomain, serverIp);
      } catch (error) {
        dnsWarning = redactErrorMessage(
          error,
          [dnsApiToken],
          "DNS record creation failed",
        );
      }

      try {
        const result = await applyWildcardConfig({
          wildcardDomain,
          dnsProvider,
          dnsApiToken,
        });

        return {
          success: true,
          activeWildcardDomain: result.activeWildcardDomain,
          requestedWildcardDomain: result.requestedWildcardDomain,
          dnsWarning,
          backfilledCount: result.backfilledCount,
          migratedCount: result.migratedCount,
        };
      } catch (error) {
        const redactedMessage = redactErrorMessage(
          error,
          [dnsApiToken],
          "Caddy config sync failed",
        );
        console.error("Failed to sync Caddy config:", redactedMessage);

        if (error instanceof WildcardCaddySyncError) {
          throw new ORPCError("BAD_GATEWAY", {
            message: redactedMessage,
            data: {
              activeWildcardDomain: error.activeWildcardDomain,
              requestedWildcardDomain: error.requestedWildcardDomain,
            },
          });
        }

        throw new ORPCError("INTERNAL_SERVER_ERROR", {
          message: redactedMessage,
        });
      }
    }),

    delete: os.settings.wildcard.delete.handler(async () => {
      assertDemoWriteAllowed("wildcard changes");

      try {
        await removeWildcardConfig();
        return { success: true };
      } catch (error) {
        const redactedMessage = redactErrorMessage(
          error,
          [],
          "Caddy config sync failed",
        );
        console.error("Failed to sync Caddy config:", redactedMessage);
        throw new ORPCError("BAD_GATEWAY", {
          message: redactedMessage,
        });
      }
    }),

    test: os.settings.wildcard.test.handler(async ({ input }) => {
      const { dnsProvider, dnsApiToken } = input;

      if (dnsProvider !== "cloudflare") {
        throw new ORPCError("BAD_REQUEST", {
          message: "Only cloudflare is supported",
        });
      }

      try {
        const valid = await verifyCloudflareToken(dnsApiToken);

        if (!valid) {
          return { valid: false, error: "Invalid or inactive API token" };
        }

        return { valid: true };
      } catch (error) {
        return {
          valid: false,
          error: redactErrorMessage(
            error,
            [dnsApiToken],
            "Failed to verify token",
          ),
        };
      }
    }),
  },
};
