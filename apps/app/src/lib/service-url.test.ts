import { describe, expect, test } from "bun:test";
import type { Domain } from "./api";
import {
  getExternalHref,
  getPreferredDomain,
  getServiceUrl,
} from "./service-url";

function makeDomain(overrides: Partial<Domain> & { domain: string }): Domain {
  return {
    id: "d1",
    serviceId: "s1",
    environmentId: "e1",
    type: "proxy",
    redirectTarget: null,
    redirectCode: null,
    dnsVerified: true,
    sslStatus: "active",
    isSystem: false,
    createdAt: Date.now(),
    ...overrides,
  };
}

describe("getPreferredDomain", () => {
  test("returns null for empty array", () => {
    expect(getPreferredDomain([])).toBeNull();
  });

  test("returns null when no verified domains", () => {
    const domains = [
      makeDomain({ domain: "custom.com", isSystem: false, dnsVerified: false }),
      makeDomain({
        domain: "app.frost.io",
        isSystem: true,
        dnsVerified: false,
      }),
    ];
    expect(getPreferredDomain(domains)).toBeNull();
  });

  test("prefers custom domain over wildcard", () => {
    const domains = [
      makeDomain({ domain: "app.frost.io", isSystem: true, dnsVerified: true }),
      makeDomain({ domain: "custom.com", isSystem: false, dnsVerified: true }),
    ];
    expect(getPreferredDomain(domains)?.domain).toBe("custom.com");
  });

  test("falls back to wildcard when no custom domain", () => {
    const domains = [
      makeDomain({ domain: "app.frost.io", isSystem: true, dnsVerified: true }),
    ];
    expect(getPreferredDomain(domains)?.domain).toBe("app.frost.io");
  });

  test("ignores unverified custom domain, returns verified wildcard", () => {
    const domains = [
      makeDomain({ domain: "custom.com", isSystem: false, dnsVerified: false }),
      makeDomain({ domain: "app.frost.io", isSystem: true, dnsVerified: true }),
    ];
    expect(getPreferredDomain(domains)?.domain).toBe("app.frost.io");
  });

  test("returns first verified custom domain when multiple exist", () => {
    const domains = [
      makeDomain({ domain: "first.com", isSystem: false, dnsVerified: true }),
      makeDomain({ domain: "second.com", isSystem: false, dnsVerified: true }),
    ];
    expect(getPreferredDomain(domains)?.domain).toBe("first.com");
  });

  test("prefers proxy domain over redirect domain", () => {
    const domains = [
      makeDomain({
        domain: "www.frost.build",
        type: "redirect",
        isSystem: false,
        dnsVerified: true,
      }),
      makeDomain({
        domain: "frost.build",
        type: "proxy",
        isSystem: false,
        dnsVerified: true,
      }),
    ];
    expect(getPreferredDomain(domains)?.domain).toBe("frost.build");
  });
});

describe("getExternalHref", () => {
  test("preserves explicit protocol", () => {
    expect(getExternalHref("https://frost.build")).toBe("https://frost.build");
    expect(getExternalHref("http://localhost:3000")).toBe(
      "http://localhost:3000",
    );
  });

  test("uses https for external domains", () => {
    expect(getExternalHref("frost.build")).toBe("https://frost.build");
    expect(getExternalHref("app.frost.j4.se")).toBe("https://app.frost.j4.se");
  });

  test("uses http for host:port and localhost fallbacks", () => {
    expect(getExternalHref("frost.j4.se:10042")).toBe(
      "http://frost.j4.se:10042",
    );
    expect(getExternalHref("localhost:10042")).toBe("http://localhost:10042");
    expect(getExternalHref("localhost")).toBe("http://localhost");
  });
});

describe("getServiceUrl", () => {
  test("returns domain when available", () => {
    const domains = [
      makeDomain({ domain: "custom.com", isSystem: false, dnsVerified: true }),
    ];
    expect(getServiceUrl(domains, "1.2.3.4", 3000)).toBe("custom.com");
  });

  test("returns IP:port when no verified domain", () => {
    expect(getServiceUrl([], "1.2.3.4", 3000)).toBe("1.2.3.4:3000");
  });

  test("returns null when no domain and no IP", () => {
    expect(getServiceUrl([], null, 3000)).toBeNull();
  });

  test("returns null when no domain and no port", () => {
    expect(getServiceUrl([], "1.2.3.4", null)).toBeNull();
  });
});
