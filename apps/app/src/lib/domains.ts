import { promises as dns } from "node:dns";
import type { Transaction } from "kysely";
import { getSetting } from "./auth";
import {
  acmeIssuer,
  type DnsConfig,
  type DnsProvider,
  dnsAcmeIssuer,
  getCaddyAdminUrl,
} from "./caddy";
import { decryptVersionedSecret, encryptVersionedSecret } from "./crypto";
import { db } from "./db";
import type { DB } from "./db-types";
import {
  isValidDomainName,
  normalizeDomainName,
  parseDomainName,
} from "./domain-validation";
import { newDomainId } from "./id";
import { redactErrorMessage, redactSecrets } from "./redact";
import {
  getServiceWakePort,
  SERVICE_WAKE_HEADER,
} from "./scale-to-zero-config";

const DNS_LABEL_MAX = 63;
const FQDN_MAX = 253;

export interface DomainInput {
  domain: string;
  type?: "proxy" | "redirect";
  redirectTarget?: string;
  redirectCode?: 301 | 307;
}

export interface DnsStatus {
  valid: boolean;
  serverIp: string;
  domainIp: string | null;
  errorType?: "no_record" | "wrong_ip";
}

export async function addDomain(
  serviceId: string,
  environmentId: string,
  input: DomainInput,
) {
  const { domain, type = "proxy", redirectTarget, redirectCode = 301 } = input;
  const normalizedDomain = parseDomainName(domain);

  const id = newDomainId();
  const now = Date.now();

  await db
    .insertInto("domains")
    .values({
      id,
      serviceId: serviceId,
      environmentId: environmentId,
      domain: normalizedDomain,
      type,
      redirectTarget: type === "redirect" ? redirectTarget : null,
      redirectCode: type === "redirect" ? redirectCode : null,
      dnsVerified: false,
      sslStatus: "pending",
      createdAt: now,
    })
    .execute();

  const result = await getDomain(id);
  if (!result) {
    throw new Error("Failed to create domain");
  }
  return result;
}

export async function getDomain(id: string) {
  return db
    .selectFrom("domains")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
}

export async function getDomainByName(domain: string) {
  return db
    .selectFrom("domains")
    .selectAll()
    .where("domain", "=", normalizeDomainName(domain))
    .executeTakeFirst();
}

export async function getDomainsForService(serviceId: string) {
  return db
    .selectFrom("domains")
    .selectAll()
    .where("serviceId", "=", serviceId)
    .orderBy("createdAt", "desc")
    .execute();
}

export async function updateDomain(
  id: string,
  updates: Partial<{
    domain: string;
    type: "proxy" | "redirect";
    redirectTarget: string | null;
    redirectCode: 301 | 307;
    dnsVerified: boolean;
    sslStatus: "pending" | "active" | "failed";
  }>,
) {
  const setValues: Record<string, unknown> = {};

  if (updates.domain !== undefined) setValues.domain = updates.domain;
  if (updates.type !== undefined) setValues.type = updates.type;
  if (updates.redirectTarget !== undefined)
    setValues.redirectTarget = updates.redirectTarget;
  if (updates.redirectCode !== undefined)
    setValues.redirectCode = updates.redirectCode;
  if (updates.dnsVerified !== undefined)
    setValues.dnsVerified = updates.dnsVerified ? 1 : 0;
  if (updates.sslStatus !== undefined) setValues.sslStatus = updates.sslStatus;

  if (Object.keys(setValues).length > 0) {
    await db
      .updateTable("domains")
      .set(setValues)
      .where("id", "=", id)
      .execute();
  }

  const result = await getDomain(id);
  if (!result) {
    throw new Error("Domain not found after update");
  }
  return result;
}

/** Points redirect domains that targeted `from` at `to` instead. */
export async function retargetRedirects(from: string, to: string) {
  await db
    .updateTable("domains")
    .set({ redirectTarget: to })
    .where("type", "=", "redirect")
    .where("redirectTarget", "=", from)
    .execute();
}

export async function removeDomain(id: string) {
  await db.deleteFrom("domains").where("id", "=", id).execute();
}

export async function getSystemDomainForService(serviceId: string) {
  return (
    (await db
      .selectFrom("domains")
      .selectAll()
      .where("serviceId", "=", serviceId)
      .where("isSystem", "=", true)
      .executeTakeFirst()) ?? null
  );
}

export interface WildcardDomainRename {
  id: string;
  serviceId: string;
  oldDomain: string;
  newDomain: string;
}

export interface WildcardDomainPromotion {
  adoptId: string;
  replaceSystemId?: string;
  serviceId: string;
  oldDomain?: string;
  domain: string;
}

export interface WildcardDomainInsert {
  id: string;
  serviceId: string;
  environmentId: string;
  domain: string;
}

export interface WildcardMigrationPlan {
  renames: WildcardDomainRename[];
  promotions: WildcardDomainPromotion[];
  inserts: WildcardDomainInsert[];
  redirectRetargets: Array<{ from: string; to: string }>;
  migratedCount: number;
  backfilledCount: number;
}

interface ExistingDomainRow {
  id: string;
  serviceId: string;
  environmentId: string;
  domain: string;
  type: "proxy" | "redirect";
  redirectTarget: string | null;
  redirectCode: number | null;
  dnsVerified: boolean | number | null;
  sslStatus: "pending" | "active" | "failed" | null;
  isSystem: boolean | number | null;
}

function maxLabelLengthForBase(wildcardBase: string): number {
  return Math.max(
    1,
    Math.min(DNS_LABEL_MAX, FQDN_MAX - 1 - wildcardBase.length),
  );
}

function isSingleLevelSubdomainOf(domain: string, base: string): boolean {
  const suffix = `.${base}`;
  if (!domain.endsWith(suffix)) return false;
  const prefix = domain.slice(0, -suffix.length);
  return prefix.length > 0 && !prefix.includes(".");
}

function buildCandidateDomain(
  baseLabel: string,
  wildcardBase: string,
  suffix = "",
): string {
  const maxLabel = maxLabelLengthForBase(wildcardBase);
  const trimmed = truncateLabel(
    baseLabel,
    Math.max(1, maxLabel - suffix.length),
  );
  return `${trimmed}${suffix}.${wildcardBase}`;
}

export async function planWildcardDomainSync(
  targetWildcardBase: string,
): Promise<WildcardMigrationPlan> {
  const wildcardBase = normalizeDomainName(targetWildcardBase);
  const frostDomainRaw = await getSetting("domain");
  const normalizedFrostDomain = frostDomainRaw
    ? normalizeDomainName(frostDomainRaw)
    : null;

  const existingDomains = (await db
    .selectFrom("domains")
    .select([
      "id",
      "serviceId",
      "environmentId",
      "domain",
      "type",
      "redirectTarget",
      "redirectCode",
      "dnsVerified",
      "sslStatus",
      "isSystem",
    ])
    .orderBy("createdAt", "asc")
    .orderBy("id", "asc")
    .execute()) as ExistingDomainRow[];

  const claimedByName = new Map<string, ExistingDomainRow>();
  for (const row of existingDomains) {
    claimedByName.set(normalizeDomainName(row.domain), row);
  }

  const renames: WildcardDomainRename[] = [];
  const promotions: WildcardDomainPromotion[] = [];
  const inserts: WildcardDomainInsert[] = [];
  const redirectRetargets: Array<{ from: string; to: string }> = [];
  const serviceHasSystem = new Set<string>();

  let migratedCount = 0;
  let backfilledCount = 0;

  // Phase 1: Migrate existing system domains (production, previews, customized labels, object storage).
  for (const row of existingDomains) {
    if (!row.isSystem) continue;

    const currentDomain = normalizeDomainName(row.domain);
    if (
      isSingleLevelSubdomainOf(currentDomain, wildcardBase) &&
      isValidDomainName(currentDomain)
    ) {
      serviceHasSystem.add(row.serviceId);
      if (!row.dnsVerified || row.sslStatus !== "active") {
        promotions.push({
          adoptId: row.id,
          serviceId: row.serviceId,
          domain: currentDomain,
        });
      }
      continue;
    }

    const dot = currentDomain.indexOf(".");
    const existingLabel =
      dot === -1 ? currentDomain : currentDomain.slice(0, dot);
    const primaryCandidate = buildCandidateDomain(existingLabel, wildcardBase);
    const existingAtPrimary = claimedByName.get(primaryCandidate);

    if (
      existingAtPrimary &&
      existingAtPrimary.id !== row.id &&
      existingAtPrimary.serviceId === row.serviceId &&
      existingAtPrimary.type === "proxy" &&
      primaryCandidate !== normalizedFrostDomain &&
      isValidDomainName(primaryCandidate)
    ) {
      // Pre-existing destination route on the same service: consolidate without duplication.
      promotions.push({
        adoptId: existingAtPrimary.id,
        replaceSystemId: row.id,
        serviceId: row.serviceId,
        oldDomain: currentDomain,
        domain: primaryCandidate,
      });
      claimedByName.delete(currentDomain);
      claimedByName.set(primaryCandidate, {
        ...existingAtPrimary,
        isSystem: true,
        dnsVerified: true,
        sslStatus: "active",
      });
      redirectRetargets.push({ from: currentDomain, to: primaryCandidate });
      serviceHasSystem.add(row.serviceId);
      migratedCount++;
      continue;
    }

    let chosen: string | null = null;
    for (let i = 0; i < 100; i++) {
      const suffix = i === 0 ? "" : `-${i + 1}`;
      const candidate = buildCandidateDomain(
        existingLabel,
        wildcardBase,
        suffix,
      );
      if (!isValidDomainName(candidate)) continue;
      if (normalizedFrostDomain && candidate === normalizedFrostDomain) {
        continue;
      }
      const occupant = claimedByName.get(candidate);
      if (!occupant) {
        chosen = candidate;
        break;
      }
    }

    if (!chosen) {
      serviceHasSystem.add(row.serviceId);
      continue;
    }

    renames.push({
      id: row.id,
      serviceId: row.serviceId,
      oldDomain: currentDomain,
      newDomain: chosen,
    });
    claimedByName.delete(currentDomain);
    claimedByName.set(chosen, {
      ...row,
      domain: chosen,
      dnsVerified: true,
      sslStatus: "active",
      isSystem: true,
    });
    redirectRetargets.push({ from: currentDomain, to: chosen });
    serviceHasSystem.add(row.serviceId);
    migratedCount++;
  }

  // Phase 2: Backfill app services that do not yet have any system domain.
  const services = await db
    .selectFrom("services")
    .innerJoin("environments", "environments.id", "services.environmentId")
    .innerJoin("projects", "projects.id", "environments.projectId")
    .select([
      "services.id",
      "services.environmentId",
      "services.hostname",
      "projects.hostname as projectHostname",
      "environments.name as environmentName",
      "environments.type as environmentType",
    ])
    .where("services.serviceType", "=", "app")
    .where("services.hostname", "is not", null)
    .where("projects.hostname", "is not", null)
    .orderBy("services.createdAt", "asc")
    .orderBy("services.id", "asc")
    .execute();

  for (const row of services) {
    if (serviceHasSystem.has(row.id)) continue;
    if (!row.hostname || !row.projectHostname) continue;

    const envName =
      row.environmentType !== "production" ? row.environmentName : undefined;
    const primarySlug = buildWildcardSlug(
      row.hostname,
      row.projectHostname,
      envName,
      "",
    );
    const primaryCandidate = buildCandidateDomain(primarySlug, wildcardBase);
    const existingAtPrimary = claimedByName.get(primaryCandidate);

    if (
      existingAtPrimary &&
      existingAtPrimary.serviceId === row.id &&
      existingAtPrimary.type === "proxy" &&
      primaryCandidate !== normalizedFrostDomain &&
      isValidDomainName(primaryCandidate)
    ) {
      promotions.push({
        adoptId: existingAtPrimary.id,
        serviceId: row.id,
        domain: primaryCandidate,
      });
      claimedByName.set(primaryCandidate, {
        ...existingAtPrimary,
        isSystem: true,
        dnsVerified: true,
        sslStatus: "active",
      });
      serviceHasSystem.add(row.id);
      backfilledCount++;
      continue;
    }

    let chosen: string | null = null;
    for (let i = 0; i < 100; i++) {
      const suffix = i === 0 ? "" : `-${i + 1}`;
      const slug = buildWildcardSlug(
        row.hostname,
        row.projectHostname,
        envName,
        suffix,
      );
      const candidate = buildCandidateDomain(slug, wildcardBase);
      if (!isValidDomainName(candidate)) continue;
      if (normalizedFrostDomain && candidate === normalizedFrostDomain) {
        continue;
      }
      if (!claimedByName.has(candidate)) {
        chosen = candidate;
        break;
      }
    }

    if (!chosen) continue;

    const id = newDomainId();
    inserts.push({
      id,
      serviceId: row.id,
      environmentId: row.environmentId,
      domain: chosen,
    });
    claimedByName.set(chosen, {
      id,
      serviceId: row.id,
      environmentId: row.environmentId,
      domain: chosen,
      type: "proxy",
      redirectTarget: null,
      redirectCode: null,
      dnsVerified: true,
      sslStatus: "active",
      isSystem: true,
    });
    serviceHasSystem.add(row.id);
    backfilledCount++;
  }

  return {
    renames,
    promotions,
    inserts,
    redirectRetargets,
    migratedCount,
    backfilledCount,
  };
}

async function applyWildcardMigrationPlanInTrx(
  trx: Transaction<DB>,
  plan: WildcardMigrationPlan,
) {
  const now = Date.now();

  // 1. Delete old system domains that were consolidated into a pre-existing route.
  for (const promo of plan.promotions) {
    if (promo.replaceSystemId) {
      await trx
        .deleteFrom("domains")
        .where("id", "=", promo.replaceSystemId)
        .execute();
    }
  }

  // 2. Promote adopted destination routes to active system domains.
  for (const promo of plan.promotions) {
    await trx
      .updateTable("domains")
      .set({
        isSystem: true,
        dnsVerified: true,
        sslStatus: "active",
      })
      .where("id", "=", promo.adoptId)
      .execute();
  }

  // 3. Rename migrated system domains. Use a two-phase temp name if any target
  //    matches another row being renamed to avoid transient UNIQUE collisions.
  const renameOldSet = new Set(plan.renames.map((r) => r.oldDomain));
  const needsTwoPhase = plan.renames.some((r) => renameOldSet.has(r.newDomain));
  if (needsTwoPhase) {
    for (const rename of plan.renames) {
      await trx
        .updateTable("domains")
        .set({ domain: `__migrating_${rename.id}_${rename.newDomain}` })
        .where("id", "=", rename.id)
        .execute();
    }
  }
  for (const rename of plan.renames) {
    await trx
      .updateTable("domains")
      .set({
        domain: rename.newDomain,
        dnsVerified: true,
        sslStatus: "active",
      })
      .where("id", "=", rename.id)
      .execute();
  }

  // 4. Insert newly backfilled system domains.
  for (const ins of plan.inserts) {
    await trx
      .insertInto("domains")
      .values({
        id: ins.id,
        serviceId: ins.serviceId,
        environmentId: ins.environmentId,
        domain: ins.domain,
        type: "proxy",
        redirectTarget: null,
        redirectCode: null,
        dnsVerified: true,
        sslStatus: "active",
        createdAt: now,
        isSystem: true,
      })
      .execute();
  }

  // 5. Retarget any redirect domains that pointed to old generated hostnames.
  for (const retarget of plan.redirectRetargets) {
    await trx
      .updateTable("domains")
      .set({ redirectTarget: retarget.to })
      .where("type", "=", "redirect")
      .where("redirectTarget", "=", retarget.from)
      .execute();
  }
}

export async function backfillWildcardDomains(): Promise<number> {
  if (process.env.NODE_ENV === "development") return 0;

  const wildcardBase = await getSetting("wildcard_domain");
  if (!wildcardBase) return 0;

  const plan = await planWildcardDomainSync(wildcardBase);
  await db.transaction().execute(async (trx) => {
    await applyWildcardMigrationPlanInTrx(trx, plan);
  });

  return plan.backfilledCount + plan.migratedCount;
}

function truncateLabel(value: string, max: number): string {
  return value.substring(0, max).replace(/-+$/, "");
}

export function buildWildcardSlug(
  serviceHostname: string,
  projectHostname: string,
  environmentName?: string,
  suffix = "",
): string {
  const max = DNS_LABEL_MAX - suffix.length;

  if (!environmentName) {
    return truncateLabel(`${serviceHostname}-${projectHostname}`, max) + suffix;
  }

  const fixedParts = serviceHostname.length + projectHostname.length + 2;
  const availableForEnv = max - fixedParts;

  if (availableForEnv <= 0) {
    return truncateLabel(`${serviceHostname}-${projectHostname}`, max) + suffix;
  }

  const truncatedEnv = truncateLabel(environmentName, availableForEnv);
  return `${serviceHostname}-${truncatedEnv}-${projectHostname}${suffix}`;
}

export async function createWildcardDomain(
  serviceId: string,
  environmentId: string,
  serviceHostname: string,
  projectHostname: string,
  environmentName?: string,
  options: { sync?: boolean } = {},
): Promise<void> {
  if (process.env.NODE_ENV === "development") return;

  const wildcardBase = await getSetting("wildcard_domain");
  if (!wildcardBase) return;

  let domain: string | null = null;

  for (let i = 0; i < 10; i++) {
    const slug = buildWildcardSlug(
      serviceHostname,
      projectHostname,
      environmentName,
      i === 0 ? "" : `-${i + 1}`,
    );
    const candidate = `${slug}.${wildcardBase}`;
    if (!isValidDomainName(candidate)) continue;
    const existing = await getDomainByName(candidate);
    if (!existing) {
      domain = candidate;
      break;
    }
  }

  if (!domain) {
    console.error(
      "Could not generate unique wildcard domain after 10 attempts",
    );
    return;
  }

  const id = newDomainId();
  const now = Date.now();

  await db
    .insertInto("domains")
    .values({
      id,
      serviceId,
      environmentId,
      domain,
      type: "proxy",
      redirectTarget: null,
      redirectCode: null,
      dnsVerified: true,
      sslStatus: "active",
      createdAt: now,
      isSystem: true,
    })
    .execute();

  if (options.sync !== false) {
    await syncCaddyConfig();
  }
}

export async function getServerIp(): Promise<string> {
  const services = ["https://api.ipify.org", "https://ifconfig.me/ip"];

  for (const url of services) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const ip = await res.text();
        return ip.trim();
      }
    } catch {}
  }

  throw new Error("Could not determine server IP");
}

async function resolveDomain(domain: string): Promise<string[]> {
  const resolver = new dns.Resolver();
  resolver.setServers(["1.1.1.1", "8.8.8.8"]);
  try {
    return await resolver.resolve4(domain);
  } catch {
    return [];
  }
}

export async function verifyDomainDns(domain: string): Promise<DnsStatus> {
  const [serverIp, domainIps] = await Promise.all([
    getServerIp(),
    resolveDomain(domain),
  ]);

  const valid = domainIps.includes(serverIp);
  const errorType = valid
    ? undefined
    : domainIps.length === 0
      ? "no_record"
      : "wrong_ip";

  return { valid, serverIp, domainIp: domainIps[0] ?? null, errorType };
}

export interface DomainRoute {
  domain: string;
  type: "proxy" | "redirect" | "frost-admin";
  hostPorts: number[];
  redirectTarget?: string;
  redirectCode?: number;
  requestTimeout?: number;
  /** Set while the service sleeps: traffic goes to the wake server. */
  wakeServiceId?: string;
}

export interface WildcardConfig {
  domain: string;
  dnsConfig: DnsConfig;
}

export function buildCaddyConfig(
  routes: DomainRoute[],
  email: string,
  staging: boolean,
  wildcardConfig?: WildcardConfig,
) {
  const httpsRoutes: unknown[] = [];
  const httpOnlyDomains: string[] = [];
  const wildcardDomains: string[] = [];

  for (const route of routes) {
    if (
      wildcardConfig &&
      isSingleLevelSubdomainOf(route.domain, wildcardConfig.domain)
    ) {
      wildcardDomains.push(route.domain);
    } else {
      httpOnlyDomains.push(route.domain);
    }

    if (route.type === "frost-admin" || route.type === "proxy") {
      const upstreams =
        route.type === "frost-admin"
          ? [{ dial: "localhost:3000" }]
          : route.wakeServiceId
            ? [{ dial: `127.0.0.1:${getServiceWakePort()}` }]
            : route.hostPorts.map((p) => ({ dial: `127.0.0.1:${p}` }));

      const reverseProxyHandler: Record<string, unknown> = {
        handler: "reverse_proxy",
        upstreams,
      };

      if (route.type === "proxy" && route.wakeServiceId) {
        reverseProxyHandler.headers = {
          request: { set: { [SERVICE_WAKE_HEADER]: [route.wakeServiceId] } },
        };
      }

      if (upstreams.length > 1) {
        reverseProxyHandler.load_balancing = {
          selection_policy: { policy: "round_robin" },
        };
      }

      if (route.requestTimeout) {
        reverseProxyHandler.transport = {
          protocol: "http",
          response_header_timeout: route.requestTimeout * 1_000_000_000,
        };
      }

      httpsRoutes.push({
        match: [{ host: [route.domain] }],
        handle: [reverseProxyHandler],
      });
    } else if (route.type === "redirect") {
      httpsRoutes.push({
        match: [{ host: [route.domain] }],
        handle: [
          {
            handler: "static_response",
            status_code: route.redirectCode || 301,
            headers: {
              Location: [`https://${route.redirectTarget}{http.request.uri}`],
            },
          },
        ],
      });
    }
  }

  const policies: unknown[] = [];

  if (wildcardConfig) {
    policies.push({
      subjects: [`*.${wildcardConfig.domain}`],
      issuers: [dnsAcmeIssuer(email, wildcardConfig.dnsConfig, staging)],
    });
  }

  if (httpOnlyDomains.length > 0) {
    policies.push({
      subjects: httpOnlyDomains,
      issuers: [acmeIssuer(email, staging)],
    });
  }

  if (wildcardConfig) {
    httpsRoutes.push({
      match: [{ host: [`*.${wildcardConfig.domain}`] }],
      handle: [
        {
          handler: "static_response",
          status_code: 404,
          body: "Service not found",
        },
      ],
    });
  }

  return {
    apps: {
      http: {
        servers: {
          https: {
            listen: [":443"],
            routes: httpsRoutes,
          },
          http: {
            listen: [":80"],
            routes: [
              {
                handle: [
                  {
                    handler: "static_response",
                    status_code: 301,
                    headers: {
                      Location: [
                        "https://{http.request.host}{http.request.uri}",
                      ],
                    },
                  },
                ],
              },
            ],
          },
        },
      },
      tls:
        policies.length > 0
          ? {
              automation: {
                policies,
              },
            }
          : undefined,
    },
  };
}

interface SyncResult {
  synced: boolean;
  frostDomain?: string;
  serviceDomains: number;
  staging: boolean;
}

let caddyLockChain: Promise<void> = Promise.resolve();

function withCaddySyncLock<T>(fn: () => Promise<T>): Promise<T> {
  const previous = caddyLockChain;
  let release: () => void = () => {};
  caddyLockChain = new Promise<void>((resolve) => {
    release = resolve;
  });
  return previous.then(fn).finally(() => {
    release();
  });
}

let syncInFlight: Promise<SyncResult> | null = null;
let syncQueued: Promise<SyncResult> | null = null;

/**
 * Serialized Caddy sync. Every call reads the DB and replaces the whole
 * Caddy config, so concurrent calls could otherwise land out of order and
 * leave a stale config loaded. Calls made while a sync is running are
 * coalesced into exactly one follow-up sync that sees the latest DB state.
 */
export function syncCaddyConfig(): Promise<SyncResult> {
  if (!syncInFlight) {
    syncInFlight = withCaddySyncLock(() => doSyncCaddyConfig()).finally(() => {
      syncInFlight = null;
    });
    return syncInFlight;
  }
  if (!syncQueued) {
    const previous = syncInFlight;
    syncQueued = previous
      .catch(() => undefined)
      .then(() => {
        syncQueued = null;
        return syncCaddyConfig();
      });
  }
  return syncQueued;
}

export type CaddyConfig = ReturnType<typeof buildCaddyConfig>;

export interface DesiredCaddyConfig {
  /** null when Frost has nothing to load (no email or no routes). */
  config: CaddyConfig | null;
  frostDomain?: string;
  serviceDomains: number;
  staging: boolean;
  secrets?: string[];
}

export interface DesiredCaddyConfigOverrides {
  /** undefined = read from DB; null = disable wildcard; WildcardConfig = candidate wildcard */
  wildcardConfig?: WildcardConfig | null;
  /** Optional in-memory domain migration overlay applied before committing to DB */
  migrationPlan?: WildcardMigrationPlan;
}

/**
 * Computes the full Caddy config Frost wants loaded, from the current DB
 * state (plus optional in-memory candidate overrides), without touching Caddy.
 * Used by syncCaddyConfig, atomic wildcard switching, and the drift reconciler.
 */
export async function computeDesiredCaddyConfig(
  overrides?: DesiredCaddyConfigOverrides,
): Promise<DesiredCaddyConfig> {
  const frostDomain = await getSetting("domain");
  const email = await getSetting("email");
  const staging = (await getSetting("ssl_staging")) === "true";

  const storedWildcardDomain = await getSetting("wildcard_domain");
  const storedDnsProvider = await getSetting("dns_provider");
  const storedDnsApiToken = decryptVersionedSecret(
    await getSetting("dns_api_token"),
  );

  const secrets: string[] = [];
  if (storedDnsApiToken) secrets.push(storedDnsApiToken);

  if (!email) {
    return { config: null, serviceDomains: 0, staging, secrets };
  }

  let wildcardConfig: WildcardConfig | undefined;
  if (overrides && "wildcardConfig" in overrides) {
    wildcardConfig = overrides.wildcardConfig ?? undefined;
    if (wildcardConfig?.dnsConfig.apiToken) {
      secrets.push(wildcardConfig.dnsConfig.apiToken);
    }
  } else if (
    storedWildcardDomain &&
    storedDnsProvider === "cloudflare" &&
    storedDnsApiToken
  ) {
    wildcardConfig = {
      domain: storedWildcardDomain,
      dnsConfig: { provider: storedDnsProvider, apiToken: storedDnsApiToken },
    };
  }

  const plan = overrides?.migrationPlan;
  const deletedIds = new Set<string>();
  const adoptedIds = new Set<string>();
  const renameById = new Map<string, string>();
  const retargetByFrom = new Map<string, string>();

  if (plan) {
    for (const promo of plan.promotions) {
      adoptedIds.add(promo.adoptId);
      if (promo.replaceSystemId) deletedIds.add(promo.replaceSystemId);
    }
    for (const rename of plan.renames) {
      renameById.set(rename.id, rename.newDomain);
    }
    for (const retarget of plan.redirectRetargets) {
      retargetByFrom.set(retarget.from, retarget.to);
    }
  }

  const adoptedIdList = Array.from(adoptedIds);

  let domainsQuery = db
    .selectFrom("domains")
    .innerJoin("services", "services.id", "domains.serviceId")
    .innerJoin("deployments", (join) =>
      join
        .onRef("deployments.id", "=", "services.currentDeploymentId")
        .on("deployments.status", "=", "running"),
    )
    .leftJoin("replicas", (join) =>
      join
        .onRef("replicas.deploymentId", "=", "deployments.id")
        .on("replicas.status", "=", "running"),
    )
    .select([
      "domains.id as domainId",
      "domains.domain",
      "domains.type",
      "domains.redirectTarget",
      "domains.redirectCode",
      "deployments.hostPort as deploymentHostPort",
      "replicas.hostPort as replicaHostPort",
      "services.requestTimeout",
      "services.id as serviceId",
      "services.sleepingSince",
    ]);

  if (adoptedIdList.length > 0) {
    domainsQuery = domainsQuery.where((eb) =>
      eb.or([
        eb("domains.dnsVerified", "=", true),
        eb("domains.id", "in", adoptedIdList),
      ]),
    );
  } else {
    domainsQuery = domainsQuery.where("domains.dnsVerified", "=", true);
  }

  const verifiedDomains = await domainsQuery.execute();

  const routeMap = new Map<string, DomainRoute>();

  if (frostDomain) {
    routeMap.set(frostDomain, {
      domain: frostDomain,
      type: "frost-admin",
      hostPorts: [],
    });
  }

  const normalizedFrostDomain = frostDomain
    ? normalizeDomainName(frostDomain)
    : null;

  let activeServiceDomainRows = 0;

  for (const d of verifiedDomains) {
    if (deletedIds.has(d.domainId)) continue;

    const effectiveDomain = renameById.get(d.domainId) ?? d.domain;
    const effectiveRedirectTarget = d.redirectTarget
      ? (retargetByFrom.get(d.redirectTarget) ?? d.redirectTarget)
      : null;

    // Never let a service domain take over the Frost dashboard route.
    if (normalizedFrostDomain && effectiveDomain === normalizedFrostDomain) {
      continue;
    }

    activeServiceDomainRows++;

    if (d.type === "proxy") {
      const port = d.replicaHostPort ?? d.deploymentHostPort;
      if (!port) continue;

      const existing = routeMap.get(effectiveDomain);
      if (existing && existing.type === "proxy") {
        if (!existing.hostPorts.includes(port)) {
          existing.hostPorts.push(port);
        }
      } else {
        routeMap.set(effectiveDomain, {
          domain: effectiveDomain,
          type: "proxy",
          hostPorts: [port],
          requestTimeout: d.requestTimeout ?? undefined,
          wakeServiceId: d.sleepingSince !== null ? d.serviceId : undefined,
        });
      }
    } else if (d.type === "redirect" && effectiveRedirectTarget) {
      if (!routeMap.has(effectiveDomain)) {
        routeMap.set(effectiveDomain, {
          domain: effectiveDomain,
          type: "redirect",
          hostPorts: [],
          redirectTarget: effectiveRedirectTarget,
          redirectCode: d.redirectCode || 301,
        });
      }
    }
  }

  if (plan && plan.inserts.length > 0) {
    const insertServiceIds = Array.from(
      new Set(plan.inserts.map((ins) => ins.serviceId)),
    );
    const runningServices = await db
      .selectFrom("services")
      .innerJoin("deployments", (join) =>
        join
          .onRef("deployments.id", "=", "services.currentDeploymentId")
          .on("deployments.status", "=", "running"),
      )
      .leftJoin("replicas", (join) =>
        join
          .onRef("replicas.deploymentId", "=", "deployments.id")
          .on("replicas.status", "=", "running"),
      )
      .select([
        "services.id as serviceId",
        "services.requestTimeout",
        "services.sleepingSince",
        "deployments.hostPort as deploymentHostPort",
        "replicas.hostPort as replicaHostPort",
      ])
      .where("services.id", "in", insertServiceIds)
      .execute();

    const portsByService = new Map<
      string,
      {
        hostPorts: number[];
        requestTimeout?: number;
        wakeServiceId?: string;
      }
    >();
    for (const row of runningServices) {
      const port = row.replicaHostPort ?? row.deploymentHostPort;
      if (!port) continue;
      const existing = portsByService.get(row.serviceId);
      if (existing) {
        if (!existing.hostPorts.includes(port)) {
          existing.hostPorts.push(port);
        }
      } else {
        portsByService.set(row.serviceId, {
          hostPorts: [port],
          requestTimeout: row.requestTimeout ?? undefined,
          wakeServiceId: row.sleepingSince !== null ? row.serviceId : undefined,
        });
      }
    }

    for (const ins of plan.inserts) {
      if (normalizedFrostDomain && ins.domain === normalizedFrostDomain) {
        continue;
      }
      const runtime = portsByService.get(ins.serviceId);
      if (!runtime) continue;
      activeServiceDomainRows++;
      if (!routeMap.has(ins.domain)) {
        routeMap.set(ins.domain, {
          domain: ins.domain,
          type: "proxy",
          hostPorts: [...runtime.hostPorts],
          requestTimeout: runtime.requestTimeout,
          wakeServiceId: runtime.wakeServiceId,
        });
      }
    }
  }

  const routes = Array.from(routeMap.values());

  if (routes.length === 0 && !wildcardConfig) {
    return { config: null, serviceDomains: 0, staging, secrets };
  }

  return {
    config: buildCaddyConfig(routes, email, staging, wildcardConfig),
    frostDomain: frostDomain ?? undefined,
    serviceDomains: activeServiceDomainRows,
    staging,
    secrets,
  };
}

async function postCaddyConfig(
  config: CaddyConfig,
  secrets: ReadonlyArray<string | null | undefined>,
): Promise<void> {
  // This replaces Caddy's entire config, including the IP-only route from
  // the install-time Caddyfile (`<server-ip> { tls internal ... }`), so after
  // the first sync the dashboard is reached via the Frost domain. Caddy
  // autosaves every /load and the systemd unit runs `caddy run --resume`,
  // so this config survives Caddy restarts.
  let res: Response;
  try {
    res = await fetch(`${getCaddyAdminUrl()}/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(config),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new Error(
      `Failed to sync Caddy config: ${redactErrorMessage(error, secrets, "Caddy admin API unreachable")}`,
    );
  }

  if (!res.ok) {
    const text = await res.text().catch(() => `HTTP ${res.status}`);
    throw new Error(
      `Failed to sync Caddy config: ${redactSecrets(text, secrets)}`,
    );
  }
}

async function doSyncCaddyConfig(): Promise<SyncResult> {
  const desired = await computeDesiredCaddyConfig();
  if (!desired.config) {
    return { synced: false, serviceDomains: 0, staging: desired.staging };
  }

  await postCaddyConfig(desired.config, desired.secrets ?? []);

  return {
    synced: true,
    frostDomain: desired.frostDomain,
    serviceDomains: desired.serviceDomains,
    staging: desired.staging,
  };
}

async function setSettingInTrx(
  trx: Transaction<DB>,
  key: string,
  value: string,
): Promise<void> {
  await trx
    .insertInto("settings")
    .values({ key, value })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value }))
    .execute();
}

export interface ApplyWildcardConfigInput {
  wildcardDomain: string;
  dnsProvider: DnsProvider;
  dnsApiToken: string;
}

export interface ApplyWildcardConfigResult {
  activeWildcardDomain: string;
  requestedWildcardDomain: string;
  backfilledCount: number;
  migratedCount: number;
}

export class WildcardCaddySyncError extends Error {
  readonly activeWildcardDomain: string | null;
  readonly requestedWildcardDomain: string;

  constructor(
    message: string,
    activeWildcardDomain: string | null,
    requestedWildcardDomain: string,
  ) {
    super(message);
    this.name = "WildcardCaddySyncError";
    this.activeWildcardDomain = activeWildcardDomain;
    this.requestedWildcardDomain = requestedWildcardDomain;
  }
}

/**
 * Atomically switches or enables the wildcard domain:
 * 1. Plans domain migrations/backfills in memory without mutating SQLite.
 * 2. Builds the candidate Caddy config and loads it into Caddy first.
 * 3. If Caddy rejects the config, records only the requested domain + redacted
 *    error while keeping the previous active wildcard and routes untouched.
 * 4. If Caddy accepts, commits settings and domain updates in one transaction.
 */
export function applyWildcardConfig(
  input: ApplyWildcardConfigInput,
): Promise<ApplyWildcardConfigResult> {
  return withCaddySyncLock(async () => {
    const wildcardDomain = normalizeDomainName(input.wildcardDomain);
    const activeWildcardDomain = (await getSetting("wildcard_domain")) || null;
    const activeToken = decryptVersionedSecret(
      await getSetting("dns_api_token"),
    );
    const secrets = [input.dnsApiToken, activeToken];

    const migrationPlan =
      process.env.NODE_ENV === "development"
        ? {
            renames: [],
            promotions: [],
            inserts: [],
            redirectRetargets: [],
            migratedCount: 0,
            backfilledCount: 0,
          }
        : await planWildcardDomainSync(wildcardDomain);

    const candidateWildcard: WildcardConfig = {
      domain: wildcardDomain,
      dnsConfig: {
        provider: input.dnsProvider,
        apiToken: input.dnsApiToken,
      },
    };

    const desired = await computeDesiredCaddyConfig({
      wildcardConfig: candidateWildcard,
      migrationPlan,
    });

    if (!desired.config) {
      throw new Error(
        "SSL email must be configured before enabling a wildcard domain",
      );
    }

    try {
      await postCaddyConfig(desired.config, secrets);
    } catch (error) {
      const redactedMessage = redactErrorMessage(
        error,
        secrets,
        "Caddy config sync failed",
      );
      await db.transaction().execute(async (trx) => {
        await setSettingInTrx(trx, "wildcard_requested_domain", wildcardDomain);
        await setSettingInTrx(trx, "wildcard_last_error", redactedMessage);
      });
      throw new WildcardCaddySyncError(
        redactedMessage,
        activeWildcardDomain,
        wildcardDomain,
      );
    }

    try {
      await db.transaction().execute(async (trx) => {
        await applyWildcardMigrationPlanInTrx(trx, migrationPlan);
        await setSettingInTrx(trx, "wildcard_domain", wildcardDomain);
        await setSettingInTrx(trx, "dns_provider", input.dnsProvider);
        await setSettingInTrx(
          trx,
          "dns_api_token",
          encryptVersionedSecret(input.dnsApiToken),
        );
        await setSettingInTrx(trx, "wildcard_requested_domain", "");
        await setSettingInTrx(trx, "wildcard_last_error", "");
      });
    } catch (dbError) {
      // Restore Caddy to match the unchanged DB state if the commit failed.
      await doSyncCaddyConfig().catch((rollbackError) => {
        console.error(
          "Failed to restore Caddy config after DB error:",
          redactErrorMessage(rollbackError, secrets, "Caddy rollback failed"),
        );
      });
      throw dbError;
    }

    return {
      activeWildcardDomain: wildcardDomain,
      requestedWildcardDomain: wildcardDomain,
      backfilledCount: migrationPlan.backfilledCount,
      migratedCount: migrationPlan.migratedCount,
    };
  });
}

/**
 * Atomically removes the active wildcard domain configuration.
 * Validates the updated Caddy config (without wildcard) before clearing DB state.
 */
export function removeWildcardConfig(): Promise<void> {
  return withCaddySyncLock(async () => {
    const activeToken = decryptVersionedSecret(
      await getSetting("dns_api_token"),
    );
    const secrets = [activeToken];

    const desired = await computeDesiredCaddyConfig({
      wildcardConfig: null,
    });

    if (desired.config) {
      await postCaddyConfig(desired.config, secrets);
    }

    try {
      await db.transaction().execute(async (trx) => {
        await setSettingInTrx(trx, "wildcard_domain", "");
        await setSettingInTrx(trx, "dns_provider", "");
        await setSettingInTrx(trx, "dns_api_token", "");
        await setSettingInTrx(trx, "wildcard_requested_domain", "");
        await setSettingInTrx(trx, "wildcard_last_error", "");
      });
    } catch (dbError) {
      await doSyncCaddyConfig().catch((rollbackError) => {
        console.error(
          "Failed to restore Caddy config after DB error:",
          redactErrorMessage(rollbackError, secrets, "Caddy rollback failed"),
        );
      });
      throw dbError;
    }
  });
}
