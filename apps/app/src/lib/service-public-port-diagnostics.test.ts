import { afterEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { createServer, type Server, type Socket } from "node:net";
import {
  createServer as createTlsServer,
  type Server as TlsServer,
} from "node:tls";
import {
  parseContainerNetworkEndpoint,
  parseNetworkGatewayOutput,
} from "./docker";
import {
  classifyPublicPortDiagnosis,
  type EndpointProbeResult,
  probeTcpEndpoint,
  probeTlsEndpoint,
  resolvePublicPortProbeMode,
  runPublicPortDiagnostic,
} from "./service-public-port-diagnostics";
import { startTcpGateway, stopAllTcpGateways } from "./tcp-gateway";

const cleanupServers: Array<Server | TlsServer> = [];
const cleanupSockets = new Set<Socket>();

function track(socket: Socket): void {
  cleanupSockets.add(socket);
  socket.once("close", () => cleanupSockets.delete(socket));
}

function generateSelfSignedCert(): { key: string; cert: string } {
  const tmpDir = execSync("mktemp -d").toString().trim();
  try {
    execSync(
      `openssl req -x509 -newkey rsa:2048 -keyout "${tmpDir}/key.pem" -out "${tmpDir}/cert.pem" -days 1 -nodes -subj /CN=mail.frost.test`,
      { stdio: "ignore" },
    );
    return {
      key: execSync(`cat "${tmpDir}/key.pem"`).toString(),
      cert: execSync(`cat "${tmpDir}/cert.pem"`).toString(),
    };
  } finally {
    execSync(`rm -rf "${tmpDir}"`);
  }
}

function listenTcp(
  onSocket: (socket: Socket) => void,
): Promise<{ port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer((s) => {
      track(s);
      onSocket(s);
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected numeric port"));
        return;
      }
      cleanupServers.push(server);
      resolve({ port: addr.port });
    });
  });
}

function listenTls(
  cert: { key: string; cert: string },
  onSocket: (socket: Socket) => void,
): Promise<{ port: number }> {
  return new Promise((resolve, reject) => {
    const server = createTlsServer(cert, (s) => {
      track(s);
      onSocket(s);
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected numeric port"));
        return;
      }
      cleanupServers.push(server);
      resolve({ port: addr.port });
    });
  });
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Expected numeric port")));
        return;
      }
      server.close(() => resolve(addr.port));
    });
  });
}

afterEach(async () => {
  await stopAllTcpGateways();
  for (const sock of cleanupSockets) {
    if (!sock.destroyed) sock.destroy();
  }
  cleanupSockets.clear();
  while (cleanupServers.length > 0) {
    const srv = cleanupServers.pop();
    if (srv) await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

describe("docker gateway parsers & probe mode", () => {
  test("parses IPv4 gateway and preferred container network endpoint", () => {
    expect(parseNetworkGatewayOutput("fd00::1 172.16.5.1\n")).toBe(
      "172.16.5.1",
    );
    expect(parseNetworkGatewayOutput("  ")).toBeNull();

    const inspectJson = JSON.stringify({
      running: true,
      pid: 4242,
      networks: {
        bridge: { Gateway: "172.17.0.1", IPAddress: "172.17.0.2" },
        "frost-net-p-e": { Gateway: "172.16.5.1", IPAddress: "172.16.5.2" },
      },
    });
    expect(parseContainerNetworkEndpoint(inspectJson, "frost-net-p-e")).toEqual(
      {
        running: true,
        pid: 4242,
        containerIp: "172.16.5.2",
        gatewayIp: "172.16.5.1",
      },
    );
  });

  test("auto-selects implicit TLS for well-known TLS ports and honors overrides", () => {
    expect(resolvePublicPortProbeMode("auto", 465, 465)).toBe("tls");
    expect(resolvePublicPortProbeMode("auto", 993, 993)).toBe("tls");
    expect(resolvePublicPortProbeMode("auto", 25, 25)).toBe("tcp");
    expect(resolvePublicPortProbeMode("tls", 2525, 2525)).toBe("tls");
    expect(resolvePublicPortProbeMode("tcp", 465, 465)).toBe("tcp");
  });
});

describe("live TCP & implicit-TLS probes through Frost TCP gateway", () => {
  test("probeTcpEndpoint distinguishes banner, early close, open-no-banner, and refused", async () => {
    const banner = await listenTcp((s) => s.end("220 mail.test ESMTP\r\n"));
    const earlyClose = await listenTcp((s) => s.destroy());
    const silent = await listenTcp(() => {});

    const [pBanner, pEarly, pSilent, pUnused] = await Promise.all([
      getFreePort(),
      getFreePort(),
      getFreePort(),
      getFreePort(),
    ]);

    for (const [key, listenPort, up] of [
      ["svc:t:banner", pBanner, banner.port],
      ["svc:t:early", pEarly, earlyClose.port],
      ["svc:t:silent", pSilent, silent.port],
    ] as const) {
      await startTcpGateway({
        key,
        listenPort,
        listenHost: "127.0.0.1",
        listenRetries: 1,
        resolveUpstream: async () => up,
      });
    }

    const rBanner = await probeTcpEndpoint({
      host: "127.0.0.1",
      port: pBanner,
    });
    expect(rBanner.outcome).toBe("responded");
    expect(rBanner.detail).toContain("220 mail.test ESMTP");

    expect(
      (await probeTcpEndpoint({ host: "127.0.0.1", port: pEarly })).outcome,
    ).toBe("early_close");
    expect(
      (
        await probeTcpEndpoint({
          host: "127.0.0.1",
          port: pSilent,
          bannerWaitMs: 100,
        })
      ).outcome,
    ).toBe("open");
    expect(
      (await probeTcpEndpoint({ host: "127.0.0.1", port: pUnused })).outcome,
    ).toBe("refused");
  });

  test("probeTlsEndpoint verifies TLS handshake and reports early close before TLS handshake", async () => {
    const cert = generateSelfSignedCert();
    const tlsSrv = await listenTls(cert, (s) => s.end("220 smtps.test\r\n"));
    const earlyCloseSrv = await listenTcp((s) => s.end());
    const plaintextSrv = await listenTcp((s) => s.write("220 plain ESMTP\r\n"));

    const [pTls, pEarly, pPlain] = await Promise.all([
      getFreePort(),
      getFreePort(),
      getFreePort(),
    ]);
    for (const [key, listenPort, up] of [
      ["svc:t:tls", pTls, tlsSrv.port],
      ["svc:t:tls-early", pEarly, earlyCloseSrv.port],
      ["svc:t:tls-plain", pPlain, plaintextSrv.port],
    ] as const) {
      await startTcpGateway({
        key,
        listenPort,
        listenHost: "127.0.0.1",
        listenRetries: 1,
        resolveUpstream: async () => up,
      });
    }

    const ok = await probeTlsEndpoint({
      host: "127.0.0.1",
      port: pTls,
      servername: "mail.frost.test",
    });
    expect(ok.outcome).toBe("tls_ok");
    expect(ok.detail).toContain("CN=mail.frost.test");

    const early = await probeTlsEndpoint({ host: "127.0.0.1", port: pEarly });
    expect(early.outcome).toBe("early_close");
    expect(early.detail).toContain("before the TLS handshake");

    const plain = await probeTlsEndpoint({ host: "127.0.0.1", port: pPlain });
    expect(plain.outcome).toBe("failed");
  });
});

describe("public TCP route diagnosis classification", () => {
  test("diagnoses gateway rejection when loopback succeeds but published TLS route closes early", async () => {
    const rejecting = await listenTcp((s) => s.end());
    const gwPort = await getFreePort();
    await startTcpGateway({
      key: "svc:t:stalwart",
      listenPort: gwPort,
      listenHost: "127.0.0.1",
      listenRetries: 1,
      resolveUpstream: async () => rejecting.port,
    });

    const diag = await runPublicPortDiagnostic(
      {
        portId: "spp_465",
        hostPort: gwPort,
        containerPort: 465,
        proxyProtocol: "off",
        mode: "auto",
        listenHost: "127.0.0.1",
        gatewayListening: true,
        redeployRequired: false,
        hasRunningDeployment: true,
        gatewayIp: "172.16.5.1",
        containerId: "cid-stalwart",
        containerEndpoint: {
          running: true,
          pid: 1234,
          containerIp: "172.16.5.2",
          gatewayIp: "172.16.5.1",
        },
      },
      {
        probeContainer: async ({
          targetHost,
          port,
        }): Promise<EndpointProbeResult> => ({
          target: `${targetHost}:${port}`,
          outcome: "tls_ok",
          latencyMs: 5,
          detail: "TLS handshake completed (TLSv1.3).",
        }),
      },
    );

    expect(diag.probeMode).toBe("tls");
    expect(diag.verdict).toBe("gateway_rejected");
    expect(diag.publishedRoute?.outcome).toBe("early_close");
    expect(diag.containerLoopback?.outcome).toBe("tls_ok");
    expect(diag.failedConnection).toContain("172.16.5.1");

    const text = `${diag.summary}\n${diag.guidance.join("\n")}`;
    expect(text).toContain("closed before the TLS handshake");
    expect(text).toContain("PROXY protocol v2");
    expect(text).toContain("trust only 172.16.5.1");
    expect(text).not.toMatch(/redeploy/i);
    expect(text).not.toMatch(/disable.*(abuse|rate[- ]?limit|ban|protect)/i);
  });

  test("classifies loopback-only bind, PROXY v2 mismatch, backend failure, open-no-banner, and inactive listener", () => {
    const base = {
      hostPort: 465,
      containerPort: 465,
      proxyProtocol: "off" as const,
      probeMode: "tls" as const,
      gatewayListening: true,
      redeployRequired: false,
      hasRunningDeployment: true,
      gatewayIp: "172.16.5.1",
      containerIp: "172.16.5.2",
    };
    const earlyClose: EndpointProbeResult = {
      target: "127.0.0.1:465",
      outcome: "early_close",
      latencyMs: 2,
      detail: "Connection closed before the TLS handshake completed.",
    };
    const loopbackOk: EndpointProbeResult = {
      target: "127.0.0.1:465",
      outcome: "tls_ok",
      latencyMs: 4,
      detail: "TLS handshake completed.",
    };

    const loopbackOnly = classifyPublicPortDiagnosis({
      ...base,
      publishedRoute: earlyClose,
      containerLoopback: loopbackOk,
      containerInterface: {
        target: "172.16.5.2:465",
        outcome: "refused",
        latencyMs: 1,
        detail: "Connection refused.",
      },
    });
    expect(loopbackOnly.verdict).toBe("gateway_rejected");
    expect(loopbackOnly.failedConnection).toContain("172.16.5.2:465");
    expect(loopbackOnly.guidance.join("\n")).toContain("0.0.0.0:465");

    const proxyMismatch = classifyPublicPortDiagnosis({
      ...base,
      proxyProtocol: "v2",
      publishedRoute: earlyClose,
      containerLoopback: loopbackOk,
      containerInterface: loopbackOk,
    });
    expect(proxyMismatch.verdict).toBe("gateway_rejected");
    expect(proxyMismatch.failedConnection).toContain("PROXY v2");
    expect(proxyMismatch.guidance.join("\n")).toContain(
      "trusts only 172.16.5.1",
    );

    const backendDown = classifyPublicPortDiagnosis({
      ...base,
      publishedRoute: earlyClose,
      containerLoopback: {
        target: "127.0.0.1:465",
        outcome: "refused",
        latencyMs: 1,
        detail: "Connection refused.",
      },
      containerInterface: null,
    });
    expect(backendDown.verdict).toBe("backend_failed");
    expect(backendDown.failedConnection).toContain("127.0.0.1:465");

    const openNoBanner = classifyPublicPortDiagnosis({
      ...base,
      probeMode: "tcp",
      publishedRoute: {
        target: "127.0.0.1:465",
        outcome: "open",
        latencyMs: 750,
        detail: "TCP stayed open.",
      },
      containerLoopback: null,
      containerInterface: null,
    });
    expect(openNoBanner.verdict).toBe("open_no_banner");

    const inactive = classifyPublicPortDiagnosis({
      ...base,
      gatewayListening: false,
      redeployRequired: true,
      publishedRoute: null,
      containerLoopback: null,
      containerInterface: null,
    });
    expect(inactive.verdict).toBe("listener_inactive");
  });
});
