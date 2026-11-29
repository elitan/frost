import { oc } from "@orpc/contract";
import { z } from "zod";
import {
  domainNameSchema,
  wildcardDomainNameSchema,
} from "@/contracts/domain-schemas";

export const settingsContract = {
  get: oc.route({ method: "GET", path: "/settings" }).output(
    z.object({
      domain: z.string().nullable(),
      email: z.string().nullable(),
      sslEnabled: z.string().nullable(),
      serverIp: z.string(),
      demoMode: z.boolean(),
    }),
  ),

  systemBackup: oc
    .route({ method: "GET", path: "/settings/system-backup" })
    .output(
      z.object({
        localDir: z.string(),
        snapshots: z.array(
          z.object({
            name: z.string(),
            kind: z.enum(["daily", "pre-migration"]),
            size: z.number(),
            createdAt: z.number(),
          }),
        ),
        lastSnapshotAt: z.number().nullable(),
        lastSnapshotError: z.string().nullable(),
        offsiteDestination: z.string().nullable(),
        lastOffsiteAt: z.number().nullable(),
        lastOffsiteError: z.string().nullable(),
        running: z.boolean(),
      }),
    ),

  verifyDns: oc
    .route({ method: "POST", path: "/settings/verify-dns" })
    .input(z.object({ domain: domainNameSchema }))
    .output(
      z.object({
        valid: z.boolean(),
        serverIp: z.string(),
        domainIp: z.string().nullable(),
        allDomainIps: z.array(z.string()),
      }),
    ),

  verifySsl: oc
    .route({ method: "POST", path: "/settings/verify-ssl" })
    .input(z.object({ domain: domainNameSchema }))
    .output(
      z.object({
        working: z.boolean(),
        error: z.string().optional(),
      }),
    ),

  enableSsl: oc
    .route({ method: "POST", path: "/settings/enable-ssl" })
    .input(
      z.object({
        domain: domainNameSchema,
        email: z.string().trim().email(),
        staging: z.boolean().optional(),
      }),
    )
    .output(z.object({ success: z.boolean(), status: z.string() })),

  github: {
    get: oc.route({ method: "GET", path: "/settings/github" }).output(
      z.object({
        hasDomain: z.boolean(),
        domain: z.string().nullable(),
        connected: z.boolean(),
        installed: z.boolean(),
        appName: z.string().nullable(),
        appSlug: z.string().nullable(),
        installations: z.array(
          z.object({
            id: z.number(),
            accountLogin: z.string(),
            accountType: z.string(),
          }),
        ),
      }),
    ),

    manifest: oc
      .route({ method: "GET", path: "/settings/github/manifest" })
      .output(
        z.object({
          manifest: z.record(z.string(), z.unknown()),
          domain: z.string(),
          state: z.string(),
        }),
      ),

    disconnect: oc
      .route({ method: "POST", path: "/settings/github/disconnect" })
      .output(z.object({ success: z.boolean() })),

    testCredentials: oc
      .route({ method: "PUT", path: "/settings/github/test-credentials" })
      .input(
        z.object({
          appId: z.string(),
          slug: z.string(),
          name: z.string(),
          privateKey: z.string(),
          webhookSecret: z.string(),
          clientId: z.string(),
          clientSecret: z.string(),
        }),
      )
      .output(z.object({ success: z.boolean() })),
  },

  changePassword: oc
    .route({ method: "PUT", path: "/settings/password" })
    .input(
      z.object({
        currentPassword: z.string(),
        newPassword: z.string().min(12),
      }),
    )
    .output(z.object({ success: z.boolean() })),

  wildcard: {
    get: oc.route({ method: "GET", path: "/settings/wildcard" }).output(
      z.object({
        wildcardDomain: z.string().nullable(),
        activeWildcardDomain: z.string().nullable(),
        requestedWildcardDomain: z.string().nullable(),
        lastError: z.string().nullable(),
        dnsProvider: z.string().nullable(),
        configured: z.boolean(),
        hasToken: z.boolean(),
      }),
    ),

    set: oc
      .route({ method: "POST", path: "/settings/wildcard" })
      .input(
        z.object({
          wildcardDomain: wildcardDomainNameSchema,
          dnsProvider: z.string(),
          dnsApiToken: z.string().min(1),
        }),
      )
      .output(
        z.object({
          success: z.boolean(),
          activeWildcardDomain: z.string().nullable(),
          requestedWildcardDomain: z.string(),
          dnsWarning: z.string().optional(),
          caddyWarning: z.string().optional(),
          backfilledCount: z.number(),
          migratedCount: z.number(),
        }),
      ),

    delete: oc.route({ method: "DELETE", path: "/settings/wildcard" }).output(
      z.object({
        success: z.boolean(),
        caddyWarning: z.string().optional(),
      }),
    ),

    test: oc
      .route({ method: "POST", path: "/settings/wildcard/test" })
      .input(
        z.object({
          dnsProvider: z.string(),
          dnsApiToken: z.string(),
        }),
      )
      .output(
        z.object({
          valid: z.boolean(),
          error: z.string().optional(),
        }),
      ),
  },
};
