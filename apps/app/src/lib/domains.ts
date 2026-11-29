import { promises as dns } from "node:dns";
import { getSetting } from "./auth";
import { acmeIssuer, type DnsConfig, dnsAcmeIssuer } from "./caddy";
import { decryptVersionedSecret } from "./crypto";
import { db } from "./db";
import {
  isValidDomainName,
  normalizeDomainName,
  parseDomainName,
} from "./domain-validation";
import { newDomainId } from "./id";
import {
  getServiceWakePort,
  SERVICE_WAKE_HEADER,
} from "./scale-to-zero-config";

const CADDY_ADMIN = "http://localhost:2019";
const DNS_LABEL_MAX = 63;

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

export async function backfillWildcardDomains(): Promise<number> {
  if (process.env.NODE_ENV === "development") return 0;

  const wildcardBase = await getSetting("wildcard_domain");
  if (!wildcardBase) return 0;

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
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom("domains")
            .whereRef("domains.serviceId", "=", "services.id")
            .where("domains.isSystem", "=", true)
            .select("domains.id"),
        ),
      ),
    )
    .execute();

  let count = 0;
  for (const row of services) {
    if (!row.hostname || !row.projectHostname) continue;
    const envName =
      row.environmentType !== "production" ? row.environmentName : undefined;
    await createWildcardDomain(
      row.id,
      row.environmentId,
      row.hostname,
      row.projectHostname,
      envName,
      { sync: false },
    );
    count++;
  }

  return count;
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
    if (wildcardConfig && route.domain.endsWith(`.${wildcardConfig.domain}`)) {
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
    syncInFlight = doSyncCaddyConfig().finally(() => {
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
}

/**
 * Computes the full Caddy config Frost wants loaded, from the current DB
 * state, without touching Caddy. Used by syncCaddyConfig and by the drift
 * reconciler.
 */
export async function computeDesiredCaddyConfig(): Promise<DesiredCaddyConfig> {
  const frostDomain = await getSetting("domain");
  const email = await getSetting("email");
  const staging = (await getSetting("ssl_staging")) === "true";

  const wildcardDomain = await getSetting("wildcard_domain");
  const dnsProvider = await getSetting("dns_provider");
  const dnsApiToken = decryptVersionedSecret(await getSetting("dns_api_token"));

  if (!email) {
    return { config: null, serviceDomains: 0, staging };
  }

  const verifiedDomains = await db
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
      "domains.domain",
      "domains.type",
      "domains.redirectTarget",
      "domains.redirectCode",
      "deployments.hostPort as deploymentHostPort",
      "replicas.hostPort as replicaHostPort",
      "services.requestTimeout",
      "services.id as serviceId",
      "services.sleepingSince",
    ])
    .where("domains.dnsVerified", "=", true)
    .execute();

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

  for (const d of verifiedDomains) {
    // Never let a service domain take over the Frost dashboard route.
    if (normalizedFrostDomain && d.domain === normalizedFrostDomain) continue;

    if (d.type === "proxy") {
      const port = d.replicaHostPort ?? d.deploymentHostPort;
      if (!port) continue;

      const existing = routeMap.get(d.domain);
      if (existing && existing.type === "proxy") {
        if (!existing.hostPorts.includes(port)) {
          existing.hostPorts.push(port);
        }
      } else {
        routeMap.set(d.domain, {
          domain: d.domain,
          type: "proxy",
          hostPorts: [port],
          requestTimeout: d.requestTimeout ?? undefined,
          wakeServiceId: d.sleepingSince !== null ? d.serviceId : undefined,
        });
      }
    } else if (d.type === "redirect" && d.redirectTarget) {
      if (!routeMap.has(d.domain)) {
        routeMap.set(d.domain, {
          domain: d.domain,
          type: "redirect",
          hostPorts: [],
          redirectTarget: d.redirectTarget,
          redirectCode: d.redirectCode || 301,
        });
      }
    }
  }

  const routes = Array.from(routeMap.values());

  if (routes.length === 0) {
    return { config: null, serviceDomains: 0, staging };
  }

  const wildcardConfig: WildcardConfig | undefined =
    wildcardDomain && dnsProvider === "cloudflare" && dnsApiToken
      ? {
          domain: wildcardDomain,
          dnsConfig: { provider: dnsProvider, apiToken: dnsApiToken },
        }
      : undefined;

  return {
    config: buildCaddyConfig(routes, email, staging, wildcardConfig),
    frostDomain: frostDomain ?? undefined,
    serviceDomains: verifiedDomains.length,
    staging,
  };
}

async function doSyncCaddyConfig(): Promise<SyncResult> {
  const desired = await computeDesiredCaddyConfig();
  if (!desired.config) {
    return { synced: false, serviceDomains: 0, staging: desired.staging };
  }

  // This replaces Caddy's entire config, including the IP-only route from
  // the install-time Caddyfile (`<server-ip> { tls internal ... }`), so after
  // the first sync the dashboard is reached via the Frost domain. Caddy
  // autosaves every /load and the systemd unit runs `caddy run --resume`,
  // so this config survives Caddy restarts.
  const res = await fetch(`${CADDY_ADMIN}/load`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(desired.config),
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Failed to sync Caddy config: ${text}`);
  }

  return {
    synced: true,
    frostDomain: desired.frostDomain,
    serviceDomains: desired.serviceDomains,
    staging: desired.staging,
  };
}
