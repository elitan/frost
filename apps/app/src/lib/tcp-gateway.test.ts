import { afterEach, describe, expect, test } from "bun:test";
import { createConnection, createServer, type Server } from "node:net";
import {
  parseReplicaPortMappings,
  probeHostPortAvailable,
  serializeReplicaPortMappings,
} from "./host-ports";
import {
  encodeProxyProtocolV2Header,
  isTcpGatewayRunning,
  startTcpGateway,
  stopAllTcpGateways,
  stopTcpGateway,
} from "./tcp-gateway";

function listenEphemeral(
  onSocket: (socket: import("node:net").Socket) => void,
): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer(onSocket);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Expected numeric port"));
        return;
      }
      resolve({ server, port: addr.port });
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
      const port = addr.port;
      server.close(() => resolve(port));
    });
  });
}

function sendAndReceive(port: number, payload: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.write(payload);
    });
    socket.on("data", (chunk) => {
      chunks.push(chunk);
    });
    socket.once("end", () => {
      resolve(Buffer.concat(chunks));
    });
  });
}

const cleanupServers: Server[] = [];

afterEach(async () => {
  await stopAllTcpGateways();
  while (cleanupServers.length > 0) {
    const s = cleanupServers.pop();
    if (s) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  }
});

describe("tcp-gateway", () => {
  test("encodes IPv4 PROXY protocol v2 header (including IPv4-mapped IPv6)", () => {
    const header = encodeProxyProtocolV2Header({
      sourceAddress: "::ffff:203.0.113.5",
      sourcePort: 54321,
      destinationAddress: "198.51.100.10",
      destinationPort: 25,
    });

    expect(header.length).toBe(28);
    expect(header.subarray(0, 12)).toEqual(
      Buffer.from([
        0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a,
      ]),
    );
    expect(header[12]).toBe(0x21); // v2 PROXY
    expect(header[13]).toBe(0x11); // AF_INET + STREAM
    expect(header.readUInt16BE(14)).toBe(12);
    expect([...header.subarray(16, 20)]).toEqual([203, 0, 113, 5]);
    expect([...header.subarray(20, 24)]).toEqual([198, 51, 100, 10]);
    expect(header.readUInt16BE(24)).toBe(54321);
    expect(header.readUInt16BE(26)).toBe(25);
  });

  test("encodes IPv6 PROXY protocol v2 header", () => {
    const header = encodeProxyProtocolV2Header({
      sourceAddress: "2001:db8::1",
      sourcePort: 40000,
      destinationAddress: "::1",
      destinationPort: 465,
    });

    expect(header.length).toBe(52);
    expect(header[12]).toBe(0x21);
    expect(header[13]).toBe(0x21); // AF_INET6 + STREAM
    expect(header.readUInt16BE(14)).toBe(36);
    expect(header.readUInt16BE(16)).toBe(0x2001);
    expect(header.readUInt16BE(18)).toBe(0x0db8);
    expect(header.readUInt16BE(30)).toBe(0x0001);
    expect(header.readUInt16BE(46)).toBe(0x0001);
    expect(header.readUInt16BE(48)).toBe(40000);
    expect(header.readUInt16BE(50)).toBe(465);
  });

  test("forwards raw TCP and atomically swaps upstream without dropping listener", async () => {
    const upstream1 = await listenEphemeral((socket) => {
      socket.once("data", (data) => {
        socket.end(`v1:${data.toString()}`);
      });
    });
    const upstream2 = await listenEphemeral((socket) => {
      socket.once("data", (data) => {
        socket.end(`v2:${data.toString()}`);
      });
    });
    cleanupServers.push(upstream1.server, upstream2.server);

    const listenPort = await getFreePort();
    let currentUpstream = upstream1.port;

    await startTcpGateway({
      key: "svc:test:swap",
      listenPort,
      listenHost: "127.0.0.1",
      listenRetries: 1,
      resolveUpstream: async () => currentUpstream,
    });

    expect(isTcpGatewayRunning("svc:test:swap")).toBe(true);
    const res1 = await sendAndReceive(listenPort, "EHLO");
    expect(res1.toString()).toBe("v1:EHLO");

    // Hot-swap upstream port
    currentUpstream = upstream2.port;
    const res2 = await sendAndReceive(listenPort, "EHLO");
    expect(res2.toString()).toBe("v2:EHLO");

    await stopTcpGateway("svc:test:swap");
    expect(isTcpGatewayRunning("svc:test:swap")).toBe(false);
  });

  test("prepends PROXY protocol v2 header when enabled", async () => {
    const upstream = await listenEphemeral((socket) => {
      const chunks: Buffer[] = [];
      socket.on("data", (chunk) => {
        chunks.push(chunk);
        const combined = Buffer.concat(chunks);
        if (combined.length >= 28 + 4) {
          socket.end(combined);
        }
      });
    });
    cleanupServers.push(upstream.server);

    const listenPort = await getFreePort();
    await startTcpGateway({
      key: "svc:test:ppv2",
      listenPort,
      listenHost: "127.0.0.1",
      listenRetries: 1,
      proxyProtocol: "v2",
      resolveUpstream: async () => upstream.port,
    });

    const received = await sendAndReceive(listenPort, "HELO");
    expect(received.length).toBe(28 + 4);
    expect(received.subarray(0, 12)).toEqual(
      Buffer.from([
        0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a,
      ]),
    );
    expect(received.subarray(28).toString()).toBe("HELO");
  });

  test("preserves existing listener if re-binding to a conflicting port fails", async () => {
    const blocker = await listenEphemeral((socket) => socket.end());
    const upstream = await listenEphemeral((socket) => {
      socket.once("data", (data) => socket.end(`ok:${data.toString()}`));
    });
    cleanupServers.push(blocker.server, upstream.server);

    const listenPort = await getFreePort();
    await startTcpGateway({
      key: "svc:test:conflict",
      listenPort,
      listenHost: "127.0.0.1",
      listenRetries: 1,
      resolveUpstream: async () => upstream.port,
    });

    await expect(
      startTcpGateway({
        key: "svc:test:conflict",
        listenPort: blocker.port,
        listenHost: "127.0.0.1",
        listenRetries: 1,
        resolveUpstream: async () => upstream.port,
      }),
    ).rejects.toThrow();

    // Existing listener still serves traffic!
    const res = await sendAndReceive(listenPort, "PING");
    expect(res.toString()).toBe("ok:PING");
  });

  test("forwards client half-close FIN received while upstream is connecting", async () => {
    const upstream = await listenEphemeral((socket) => {
      const chunks: Buffer[] = [];
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.on("end", () => {
        socket.end(Buffer.concat([Buffer.from("done:"), ...chunks]));
      });
    });
    cleanupServers.push(upstream.server);

    const listenPort = await getFreePort();
    await startTcpGateway({
      key: "svc:test:half-close",
      listenPort,
      listenHost: "127.0.0.1",
      resolveUpstream: async () => {
        await new Promise((r) => setTimeout(r, 40));
        return upstream.port;
      },
    });

    const response = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const client = createConnection({ host: "127.0.0.1", port: listenPort });
      client.once("connect", () => {
        client.end("HELLO");
      });
      client.on("data", (chunk) => chunks.push(chunk));
      client.once("end", () => resolve(Buffer.concat(chunks)));
      client.once("error", reject);
    });

    expect(response.toString()).toBe("done:HELLO");
  });
});

describe("host-ports helpers", () => {
  test("parses and serializes replica port mappings", () => {
    const serialized = serializeReplicaPortMappings({ 25: 10025, 465: 10465 });
    expect(serialized).toBe('{"25":10025,"465":10465}');
    expect(parseReplicaPortMappings(serialized)).toEqual({
      25: 10025,
      465: 10465,
    });
    expect(parseReplicaPortMappings(null)).toEqual({});
    expect(parseReplicaPortMappings("invalid-json")).toEqual({});
    expect(serializeReplicaPortMappings({})).toBeNull();
  });

  test("probeHostPortAvailable detects occupied and free ports", async () => {
    const occupied = await listenEphemeral((socket) => socket.end());
    cleanupServers.push(occupied.server);

    const occupiedRes = await probeHostPortAvailable(
      occupied.port,
      "127.0.0.1",
    );
    expect(occupiedRes.available).toBe(false);

    const freePort = await getFreePort();
    const freeRes = await probeHostPortAvailable(freePort, "127.0.0.1");
    expect(freeRes.available).toBe(true);
  });
});
