import type { Domain } from "@/lib/api";

export function getGitHubRepoFromUrl(url: string | null): string | null {
  if (!url) return null;
  const match = url.match(/github\.com\/([^/]+\/[^/]+)/);
  return match ? match[1] : null;
}

export interface PreferredDomainCandidate {
  domain: string;
  dnsVerified: boolean | null;
  isSystem: boolean | null;
  type?: string | null;
}

export function getPreferredDomain<T extends PreferredDomainCandidate>(
  domains: T[],
): T | null {
  const verified = domains.filter((d) => d.dnsVerified);
  const proxyVerified = verified.filter((d) => d.type !== "redirect");
  const candidates = proxyVerified.length > 0 ? proxyVerified : verified;
  return (
    candidates.find((d) => !d.isSystem) ??
    candidates.find((d) => d.isSystem) ??
    null
  );
}

export function getExternalHref(url: string): string {
  if (/^https?:\/\//i.test(url)) {
    return url;
  }
  if (/:\d+$/.test(url) || /^localhost(?:\/|$)/i.test(url)) {
    return `http://${url}`;
  }
  return `https://${url}`;
}

export function getServiceUrl(
  domains: Domain[],
  serverIp: string | null,
  hostPort: number | null,
): string | null {
  const domain = getPreferredDomain(domains);
  if (domain) return domain.domain;
  if (serverIp && hostPort) return `${serverIp}:${hostPort}`;
  return null;
}
