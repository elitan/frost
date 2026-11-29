import { afterAll, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { createConnection, createServer, type Server } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { db } from "./db";
import { getAvailablePort, runContainer, stopContainer } from "./docker";
import { serializeReplicaPortMappings } from "./host-ports";
import {
  newDeploymentId,
  newEnvironmentId,
  newProjectId,
  newReplicaId,
  newServiceId,
} from "./id";
import { runMigrations } from "./migrate";
import {
  addServicePublicPort,
  diagnoseServicePublicPort,
  listServicePublicPortsWithStatus,
  reconcileServicePublicPorts,
  removeServicePublicPort,
  ServicePublicPortConflictError,
  stopServicePublicPortGateways,
} from "./service-public-ports";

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
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Expected numeric port")));
        return;
      }
      const port = addr.port;
      server.close(() => resolve(port));
    });
  });
}

function readTcpGreeting(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let data = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Timed out reading TCP greeting on port ${port}`));
    }, 5000);
    socket.once("error", (err: Error) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.on("data", (chunk: Buffer) => {
      data += chunk.toString();
      if (data.includes("\n")) {
        clearTimeout(timer);
        socket.end();
        resolve(data.trim());
      }
    });
  });
}

function readTlsGreeting(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({
      host: "127.0.0.1",
      port,
      rejectUnauthorized: false,
    });
    let data = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Timed out reading TLS greeting on port ${port}`));
    }, 5000);
    socket.once("error", (err: Error) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.on("data", (chunk: Buffer) => {
      data += chunk.toString();
      if (data.includes("\n")) {
        clearTimeout(timer);
        socket.end();
        resolve(data.trim());
      }
    });
  });
}

function waitForHttpReady(port: number, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    async function attempt() {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        if (res.ok) {
          resolve();
          return;
        }
      } catch {}
      if (Date.now() >= deadline) {
        reject(new Error(`HTTP on port ${port} did not become ready`));
        return;
      }
      setTimeout(attempt, 150);
    }
    void attempt();
  });
}

function generateSelfSignedCert(): { key: string; cert: string } {
  const tmpDir = execSync("mktemp -d").toString().trim();
  try {
    execSync(
      `openssl req -x509 -newkey rsa:2048 -keyout "${tmpDir}/key.pem" -out "${tmpDir}/cert.pem" -days 1 -nodes -subj /CN=mail.frost.test`,
      { stdio: "ignore" },
    );
    const key = execSync(`cat "${tmpDir}/key.pem"`).toString();
    const cert = execSync(`cat "${tmpDir}/cert.pem"`).toString();
    return { key, cert };
  } finally {
    execSync(`rm -rf "${tmpDir}"`);
  }
}

// Inline Node script run inside node:22-slim simulating a Stalwart-like service:
// - HTTP on 8080
// - Raw SMTP greeting on 2525
// - Self-signed TLS listeners on 4650 (SMTPS) and 9930 (IMAPS)
const MULTI_PORT_SERVER_JS = `
const http = require('http');
const net = require('net');
const tls = require('tls');

const key = Buffer.from(process.env.TLS_KEY_B64, 'base64');
const cert = Buffer.from(process.env.TLS_CERT_B64, 'base64');
const ver = process.env.APP_VERSION || 'v1';

net.createServer((s) => { s.end('220 stalwart-' + ver + '.test ESMTP\\r\\n'); }).listen(2525, '0.0.0.0');
tls.createServer({ key, cert }, (s) => { s.end('220 smtps-' + ver + '.test\\r\\n'); }).listen(4650, '0.0.0.0');
tls.createServer({ key, cert }, (s) => { s.end('* OK imaps-' + ver + '.test\\r\\n'); }).listen(9930, '0.0.0.0');
http.createServer((req, res) => { res.end('ok-' + ver); }).listen(8080, '0.0.0.0');
`;

const dockerAvailable = hasDocker();

describe.skipIf(!dockerAvailable)(
  "service public TCP ports (Docker integration)",
  () => {
    const containersToCleanup: string[] = [];
    const serversToCleanup: Server[] = [];
    const projectId = newProjectId();
    const envId = newEnvironmentId();
    const serviceId = newServiceId();

    afterAll(async () => {
      await stopServicePublicPortGateways(serviceId);
      for (const name of containersToCleanup) {
        await stopContainer(name);
      }
      for (const s of serversToCleanup) {
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
      await db.deleteFrom("projects").where("id", "=", projectId).execute();
    });

    test("exposes 3 TCP/TLS ports, survives zero-downtime redeploy, detects conflicts, and removes 1 port independently", async () => {
      runMigrations();

      const now = Date.now();
      await db
        .insertInto("projects")
        .values({
          id: projectId,
          name: "mail-test",
          hostname: `mail-test-${now}`,
          createdAt: now,
        })
        .execute();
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
      await db
        .insertInto("services")
        .values({
          id: serviceId,
          environmentId: envId,
          name: "stalwart",
          hostname: "stalwart",
          deployType: "image",
          imageUrl: "node:22-slim",
          containerPort: 8080,
          createdAt: now,
        })
        .execute();

      const hostPortSmtp = await getFreePort();
      const hostPortSmtps = await getFreePort();
      const hostPortImaps = await getFreePort();

      // Configure all 3 public TCP port mappings on one service
      const pSmtp = await addServicePublicPort(serviceId, {
        hostPort: hostPortSmtp,
        containerPort: 2525,
      });
      const pSmtps = await addServicePublicPort(serviceId, {
        hostPort: hostPortSmtps,
        containerPort: 4650,
      });
      const pImaps = await addServicePublicPort(serviceId, {
        hostPort: hostPortImaps,
        containerPort: 9930,
      });

      expect(pSmtp.hostPort).toBe(hostPortSmtp);
      expect(pSmtps.hostPort).toBe(hostPortSmtps);
      expect(pImaps.hostPort).toBe(hostPortImaps);

      // Start v1 container with ephemeral loopback ports for 8080 + 2525/4650/9930
      const tried = new Set<number>([
        hostPortSmtp,
        hostPortSmtps,
        hostPortImaps,
      ]);
      const alloc = async () => {
        const p = await getAvailablePort(15000, 19000, tried);
        tried.add(p);
        return p;
      };

      const v1Http = await alloc();
      const v1Smtp = await alloc();
      const v1Smtps = await alloc();
      const v1Imaps = await alloc();
      const v1Name = `frost-test-stalwart-v1-${now}`;
      containersToCleanup.push(v1Name);

      const tlsMaterial = generateSelfSignedCert();
      const tlsEnv = {
        TLS_KEY_B64: Buffer.from(tlsMaterial.key).toString("base64"),
        TLS_CERT_B64: Buffer.from(tlsMaterial.cert).toString("base64"),
      };

      const runV1 = await runContainer({
        imageName: "node:22-slim",
        name: v1Name,
        hostPort: v1Http,
        containerPort: 8080,
        portBinding: "loopback",
        extraPorts: [
          { hostPort: v1Smtp, containerPort: 2525, portBinding: "loopback" },
          {
            hostPort: v1Smtps,
            containerPort: 4650,
            portBinding: "loopback",
          },
          {
            hostPort: v1Imaps,
            containerPort: 9930,
            portBinding: "loopback",
          },
        ],
        envVars: { APP_VERSION: "v1", ...tlsEnv },
        command: ["node", "-e", MULTI_PORT_SERVER_JS],
      });
      expect(runV1.success).toBe(true);

      await waitForHttpReady(v1Http);

      const dep1Id = newDeploymentId();
      await db
        .insertInto("deployments")
        .values({
          id: dep1Id,
          environmentId: envId,
          serviceId,
          commitSha: "v1",
          status: "running",
          containerId: runV1.containerId,
          hostPort: v1Http,
          containerPort: 8080,
          createdAt: now,
        })
        .execute();
      await db
        .insertInto("replicas")
        .values({
          id: newReplicaId(),
          deploymentId: dep1Id,
          replicaIndex: 0,
          containerId: runV1.containerId,
          hostPort: v1Http,
          portMappings: serializeReplicaPortMappings({
            2525: v1Smtp,
            4650: v1Smtps,
            9930: v1Imaps,
          }),
          status: "running",
        })
        .execute();
      await db
        .updateTable("services")
        .set({ currentDeploymentId: dep1Id })
        .where("id", "=", serviceId)
        .execute();

      const activeCount = await reconcileServicePublicPorts(serviceId, {
        listenRetries: 1,
      });
      expect(activeCount).toBe(3);

      // AC #1: SMTP greeting on port 1 + end-to-end TLS passthrough on ports 2 & 3
      expect(await readTcpGreeting(hostPortSmtp)).toBe(
        "220 stalwart-v1.test ESMTP",
      );
      expect(await readTlsGreeting(hostPortSmtps)).toBe("220 smtps-v1.test");
      expect(await readTlsGreeting(hostPortImaps)).toBe("* OK imaps-v1.test");

      // AC #2: Zero-downtime redeploy to v2 preserves all 3 public ports
      const v2Http = await alloc();
      const v2Smtp = await alloc();
      const v2Smtps = await alloc();
      const v2Imaps = await alloc();
      const v2Name = `frost-test-stalwart-v2-${now}`;
      containersToCleanup.push(v2Name);

      const runV2 = await runContainer({
        imageName: "node:22-slim",
        name: v2Name,
        hostPort: v2Http,
        containerPort: 8080,
        portBinding: "loopback",
        extraPorts: [
          { hostPort: v2Smtp, containerPort: 2525, portBinding: "loopback" },
          {
            hostPort: v2Smtps,
            containerPort: 4650,
            portBinding: "loopback",
          },
          {
            hostPort: v2Imaps,
            containerPort: 9930,
            portBinding: "loopback",
          },
        ],
        envVars: { APP_VERSION: "v2", ...tlsEnv },
        command: ["node", "-e", MULTI_PORT_SERVER_JS],
      });
      expect(runV2.success).toBe(true);

      await waitForHttpReady(v2Http);

      const dep2Id = newDeploymentId();
      await db
        .insertInto("deployments")
        .values({
          id: dep2Id,
          environmentId: envId,
          serviceId,
          commitSha: "v2",
          status: "running",
          containerId: runV2.containerId,
          hostPort: v2Http,
          containerPort: 8080,
          createdAt: now + 1,
        })
        .execute();
      await db
        .insertInto("replicas")
        .values({
          id: newReplicaId(),
          deploymentId: dep2Id,
          replicaIndex: 0,
          containerId: runV2.containerId,
          hostPort: v2Http,
          portMappings: serializeReplicaPortMappings({
            2525: v2Smtp,
            4650: v2Smtps,
            9930: v2Imaps,
          }),
          status: "running",
        })
        .execute();
      await db
        .updateTable("services")
        .set({ currentDeploymentId: dep2Id })
        .where("id", "=", serviceId)
        .execute();

      await reconcileServicePublicPorts(serviceId, { listenRetries: 1 });
      await stopContainer(v1Name);

      expect(await readTcpGreeting(hostPortSmtp)).toBe(
        "220 stalwart-v2.test ESMTP",
      );
      expect(await readTlsGreeting(hostPortSmtps)).toBe("220 smtps-v2.test");
      expect(await readTlsGreeting(hostPortImaps)).toBe("* OK imaps-v2.test");

      // AC #3: Conflicting host port is identified before applying, and existing listeners keep working
      const externalBlocker = createServer((s) => s.end("blocker\n"));
      await new Promise<void>((resolve) =>
        externalBlocker.listen(0, "0.0.0.0", () => resolve()),
      );
      serversToCleanup.push(externalBlocker);
      const blockerAddr = externalBlocker.address();
      const blockerPort =
        blockerAddr && typeof blockerAddr !== "string" ? blockerAddr.port : 0;

      await expect(
        addServicePublicPort(serviceId, {
          hostPort: blockerPort,
          containerPort: 1430,
        }),
      ).rejects.toThrow(ServicePublicPortConflictError);

      await expect(
        addServicePublicPort(serviceId, {
          hostPort: 443,
          containerPort: 8443,
        }),
      ).rejects.toThrow(/443/);

      // Existing listeners still work after rejected conflicts
      expect(await readTcpGreeting(hostPortSmtp)).toBe(
        "220 stalwart-v2.test ESMTP",
      );

      // AC #4: Removing one mapping closes that listener while others keep working
      const removed = await removeServicePublicPort(serviceId, pImaps.id);
      expect(removed).toBe(true);

      const remaining = await listServicePublicPortsWithStatus(serviceId);
      expect(remaining.map((r) => r.hostPort)).toEqual(
        [hostPortSmtp, hostPortSmtps].sort((a, b) => a - b),
      );
      expect(remaining.every((r) => r.active)).toBe(true);

      await expect(readTlsGreeting(hostPortImaps)).rejects.toThrow();
      expect(await readTcpGreeting(hostPortSmtp)).toBe(
        "220 stalwart-v2.test ESMTP",
      );
      expect(await readTlsGreeting(hostPortSmtps)).toBe("220 smtps-v2.test");
    }, 30_000);

    test("diagnoses backend rejecting Frost gateway while working on container loopback", async () => {
      runMigrations();

      const now = Date.now();
      const diagServiceId = newServiceId();
      await db
        .insertInto("services")
        .values({
          id: diagServiceId,
          environmentId: envId,
          name: `stalwart-diag-${now}`,
          hostname: `stalwart-diag-${now}`,
          deployType: "image",
          imageUrl: "node:22-slim",
          containerPort: 8080,
          createdAt: now,
        })
        .execute();

      // Simulates a Stalwart-like backend that banned Frost's Docker gateway IP:
      // accepts TLS on container loopback and container self-IP, but immediately
      // closes connections from any other peer (such as Frost's Docker gateway).
      const GATEWAY_BLOCKING_SERVER_JS = `
const http = require('http');
const net = require('net');
const os = require('os');
const tls = require('tls');

const key = Buffer.from(process.env.TLS_KEY_B64, 'base64');
const cert = Buffer.from(process.env.TLS_CERT_B64, 'base64');

const ownIps = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
for (const ifaces of Object.values(os.networkInterfaces())) {
  for (const iface of ifaces || []) {
    ownIps.add(iface.address);
    ownIps.add('::ffff:' + iface.address);
  }
}

const tlsCtx = tls.createSecureContext({ key, cert });

// Port 4650: rejects gateway (early close before TLS handshake), allows container loopback & own IP
net.createServer((raw) => {
  const peer = raw.remoteAddress || '';
  if (!ownIps.has(peer)) {
    raw.destroy();
    return;
  }
  const tlsSock = new tls.TLSSocket(raw, { isServer: true, secureContext: tlsCtx });
  tlsSock.on('error', () => {});
  tlsSock.once('secure', () => {
    tlsSock.end('220 loopback-ok.test\\r\\n');
  });
}).listen(4650, '0.0.0.0');

// Port 9930: healthy TLS listener accepting all peers
tls.createServer({ key, cert }, (s) => {
  s.end('* OK healthy-tls.test\\r\\n');
}).listen(9930, '0.0.0.0');

http.createServer((req, res) => { res.end('ok'); }).listen(8080, '0.0.0.0');
`;

      const hostPortBlocked = await getFreePort();
      const hostPortHealthy = await getFreePort();

      const pBlocked = await addServicePublicPort(diagServiceId, {
        hostPort: hostPortBlocked,
        containerPort: 4650,
      });
      const pHealthy = await addServicePublicPort(diagServiceId, {
        hostPort: hostPortHealthy,
        containerPort: 9930,
      });

      const tried = new Set<number>([hostPortBlocked, hostPortHealthy]);
      const alloc = async () => {
        const p = await getAvailablePort(15000, 19000, tried);
        tried.add(p);
        return p;
      };
      const httpPort = await alloc();
      const blockedUpstream = await alloc();
      const healthyUpstream = await alloc();
      const containerName = `frost-test-stalwart-diag-${now}`;
      containersToCleanup.push(containerName);

      const tlsMaterial = generateSelfSignedCert();
      const runRes = await runContainer({
        imageName: "node:22-slim",
        name: containerName,
        hostPort: httpPort,
        containerPort: 8080,
        portBinding: "loopback",
        extraPorts: [
          {
            hostPort: blockedUpstream,
            containerPort: 4650,
            portBinding: "loopback",
          },
          {
            hostPort: healthyUpstream,
            containerPort: 9930,
            portBinding: "loopback",
          },
        ],
        envVars: {
          TLS_KEY_B64: Buffer.from(tlsMaterial.key).toString("base64"),
          TLS_CERT_B64: Buffer.from(tlsMaterial.cert).toString("base64"),
        },
        command: ["node", "-e", GATEWAY_BLOCKING_SERVER_JS],
      });
      expect(runRes.success).toBe(true);
      await waitForHttpReady(httpPort);

      const depId = newDeploymentId();
      await db
        .insertInto("deployments")
        .values({
          id: depId,
          environmentId: envId,
          serviceId: diagServiceId,
          commitSha: "diag",
          status: "running",
          containerId: runRes.containerId,
          hostPort: httpPort,
          containerPort: 8080,
          createdAt: now,
        })
        .execute();
      await db
        .insertInto("replicas")
        .values({
          id: newReplicaId(),
          deploymentId: depId,
          replicaIndex: 0,
          containerId: runRes.containerId,
          hostPort: httpPort,
          portMappings: serializeReplicaPortMappings({
            4650: blockedUpstream,
            9930: healthyUpstream,
          }),
          status: "running",
        })
        .execute();
      await db
        .updateTable("services")
        .set({ currentDeploymentId: depId })
        .where("id", "=", diagServiceId)
        .execute();

      try {
        await reconcileServicePublicPorts(diagServiceId, { listenRetries: 1 });

        const blockedDiag = await diagnoseServicePublicPort(
          diagServiceId,
          pBlocked.id,
          { mode: "tls" },
        );
        expect(blockedDiag?.gatewayListening).toBe(true);
        expect(blockedDiag?.publishedRoute?.outcome).toBe("early_close");
        expect(blockedDiag?.containerLoopback?.outcome).toBe("tls_ok");
        expect(blockedDiag?.verdict).toBe("gateway_rejected");
        expect(blockedDiag?.gatewayIp).toBeTruthy();
        expect(blockedDiag?.failedConnection).toContain(
          blockedDiag?.gatewayIp ?? "",
        );

        const healthyDiag = await diagnoseServicePublicPort(
          diagServiceId,
          pHealthy.id,
          { mode: "tls" },
        );
        expect(healthyDiag?.gatewayListening).toBe(true);
        expect(healthyDiag?.publishedRoute?.outcome).toBe("tls_ok");
        expect(healthyDiag?.verdict).toBe("healthy");
        expect(healthyDiag?.failedConnection).toBeNull();
      } finally {
        await stopServicePublicPortGateways(diagServiceId);
      }
    }, 30_000);
  },
);
