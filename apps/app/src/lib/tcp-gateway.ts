import {
  createConnection,
  createServer,
  isIPv4,
  isIPv6,
  type Server,
  type Socket,
} from "node:net";

const DEFAULT_CONNECT_TIMEOUT_MS = 60_000;
const GATEWAY_BUFFER_LIMIT_BYTES = 1024 * 1024;
const DEFAULT_LISTEN_RETRY_COUNT = 60;
const DEFAULT_LISTEN_RETRY_MS = 250;

const PROXY_V2_SIGNATURE = Buffer.from([
  0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a,
]);

export type TcpProxyProtocol = "off" | "v2";

export interface TcpGatewayConfig {
  key: string;
  listenPort: number;
  listenHost?: string;
  proxyProtocol?: TcpProxyProtocol;
  resolveUpstream: () => Promise<number>;
  onActivity?: () => void;
  connectTimeoutMs?: number;
  listenRetries?: number;
  listenRetryMs?: number;
}

interface TcpGatewayEntry {
  key: string;
  listenPort: number;
  listenHost: string;
  proxyProtocol: TcpProxyProtocol;
  resolveUpstream: () => Promise<number>;
  onActivity?: () => void;
  connectTimeoutMs: number;
  server: Server;
  sockets: Set<Socket>;
  activeConnections: number;
}

// On globalThis so every module instance (instrumentation vs route handlers)
// sees the same listening gateways.
const globalForTcpGateways = globalThis as typeof globalThis & {
  frostTcpGatewayEntries?: Map<string, TcpGatewayEntry>;
  frostTcpGatewayShutdownRegistered?: boolean;
};
globalForTcpGateways.frostTcpGatewayEntries ??= new Map();
const gatewayEntries = globalForTcpGateways.frostTcpGatewayEntries;

function registerShutdownHooks(): void {
  if (globalForTcpGateways.frostTcpGatewayShutdownRegistered) {
    return;
  }
  globalForTcpGateways.frostTcpGatewayShutdownRegistered = true;

  const closeListeningServers = () => {
    for (const entry of gatewayEntries.values()) {
      for (const socket of entry.sockets) {
        if (!socket.destroyed) {
          socket.destroy();
        }
      }
      entry.sockets.clear();
      if (entry.server.listening) {
        entry.server.close();
      }
    }
    gatewayEntries.clear();
  };

  process.once("SIGTERM", closeListeningServers);
  process.once("SIGINT", closeListeningServers);
}

function normalizeAddress(addr: string | undefined): string | null {
  if (!addr) return null;
  const trimmed = addr.trim();
  if (trimmed.toLowerCase().startsWith("::ffff:")) {
    const v4 = trimmed.slice(7);
    if (isIPv4(v4)) {
      return v4;
    }
  }
  return trimmed;
}

function ipv4ToBytes(ip: string): Buffer {
  const parts = ip.split(".").map((part) => Number.parseInt(part, 10));
  return Buffer.from(parts);
}

function ipv6ToBytes(ip: string): Buffer {
  const buf = Buffer.alloc(16);
  // Handle IPv4-mapped IPv6 like ::ffff:1.2.3.4
  const lastColon = ip.lastIndexOf(":");
  let normalized = ip;
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const v4 = ipv4ToBytes(ip.slice(lastColon + 1));
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    normalized = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const [leftRaw, rightRaw] = normalized.split("::");
  const left = leftRaw ? leftRaw.split(":").filter(Boolean) : [];
  const right = rightRaw ? rightRaw.split(":").filter(Boolean) : [];
  const missing = 8 - left.length - right.length;
  const groups = [
    ...left,
    ...Array.from({ length: Math.max(0, missing) }, () => "0"),
    ...right,
  ];

  for (let i = 0; i < 8; i++) {
    const val = Number.parseInt(groups[i] ?? "0", 16);
    buf.writeUInt16BE(Number.isNaN(val) ? 0 : val, i * 2);
  }
  return buf;
}

export function encodeProxyProtocolV2Header(input: {
  sourceAddress?: string;
  sourcePort?: number;
  destinationAddress?: string;
  destinationPort?: number;
}): Buffer {
  const src = normalizeAddress(input.sourceAddress);
  const dst = normalizeAddress(input.destinationAddress);
  const srcPort = input.sourcePort ?? 0;
  const dstPort = input.destinationPort ?? 0;

  if (src && dst && isIPv4(src) && isIPv4(dst)) {
    const header = Buffer.alloc(16 + 12);
    PROXY_V2_SIGNATURE.copy(header, 0);
    header[12] = 0x21; // version 2, PROXY
    header[13] = 0x11; // AF_INET, STREAM (TCP)
    header.writeUInt16BE(12, 14);
    ipv4ToBytes(src).copy(header, 16);
    ipv4ToBytes(dst).copy(header, 20);
    header.writeUInt16BE(srcPort, 24);
    header.writeUInt16BE(dstPort, 26);
    return header;
  }

  if (
    src &&
    dst &&
    (isIPv6(src) || isIPv4(src)) &&
    (isIPv6(dst) || isIPv4(dst))
  ) {
    const src6 = isIPv4(src) ? `::ffff:${src}` : src;
    const dst6 = isIPv4(dst) ? `::ffff:${dst}` : dst;
    const header = Buffer.alloc(16 + 36);
    PROXY_V2_SIGNATURE.copy(header, 0);
    header[12] = 0x21; // version 2, PROXY
    header[13] = 0x21; // AF_INET6, STREAM (TCP)
    header.writeUInt16BE(36, 14);
    ipv6ToBytes(src6).copy(header, 16);
    ipv6ToBytes(dst6).copy(header, 32);
    header.writeUInt16BE(srcPort, 48);
    header.writeUInt16BE(dstPort, 50);
    return header;
  }

  // Fallback LOCAL header when addresses are unavailable
  const local = Buffer.alloc(16);
  PROXY_V2_SIGNATURE.copy(local, 0);
  local[12] = 0x20; // version 2, LOCAL
  local[13] = 0x00;
  local.writeUInt16BE(0, 14);
  return local;
}

function withTimeout<T>(
  input: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  return new Promise(function withTimeoutPromise(resolve, reject) {
    const timeoutId = setTimeout(function onTimeout() {
      reject(new Error(message));
    }, ms);

    input
      .then(function onResolve(value) {
        clearTimeout(timeoutId);
        resolve(value);
      })
      .catch(function onReject(error) {
        clearTimeout(timeoutId);
        reject(error);
      });
  });
}

function waitForUpstreamConnection(
  port: number,
  timeoutMs: number,
): Promise<Socket> {
  return new Promise(function waitForUpstream(resolve, reject) {
    const socket = createConnection({
      host: "127.0.0.1",
      port,
      allowHalfOpen: true,
    });

    const timeoutId = setTimeout(function onTimeout() {
      socket.off("connect", onConnect);
      socket.off("error", onError);
      socket.destroy();
      reject(new Error("Gateway timed out while connecting to upstream"));
    }, timeoutMs);

    function onConnect() {
      clearTimeout(timeoutId);
      socket.off("error", onError);
      resolve(socket);
    }

    function onError(error: Error) {
      clearTimeout(timeoutId);
      socket.off("connect", onConnect);
      reject(error);
    }

    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
}

/**
 * Writes every buffered chunk to the upstream socket and empties the buffer.
 * Returns false when the socket asked for backpressure, so the caller can
 * pause the client until "drain".
 */
export function flushBufferedChunks(
  socket: { write(chunk: Buffer): boolean },
  chunks: Buffer[],
): boolean {
  let writable = true;
  for (const chunk of chunks) {
    if (!socket.write(chunk)) {
      writable = false;
    }
  }
  chunks.length = 0;
  return writable;
}

function decreaseActiveConnections(entry: TcpGatewayEntry): void {
  if (entry.activeConnections <= 0) {
    entry.activeConnections = 0;
    return;
  }
  entry.activeConnections -= 1;
}

function handleGatewayConnection(
  entry: TcpGatewayEntry,
  clientSocket: Socket,
): void {
  entry.sockets.add(clientSocket);
  entry.activeConnections += 1;

  // Capture endpoints before socket can close or change state
  const clientRemoteAddress = clientSocket.remoteAddress;
  const clientRemotePort = clientSocket.remotePort;
  const clientLocalAddress = clientSocket.localAddress;
  const clientLocalPort = clientSocket.localPort;
  const proxyProtocol = entry.proxyProtocol;

  let upstreamSocket: Socket | null = null;
  let upstreamReady = false;
  let clientEnded = false;
  let completed = false;
  let bufferedBytes = 0;
  const bufferedChunks: Buffer[] = [];

  function cleanup(): void {
    if (completed) {
      return;
    }
    completed = true;

    entry.sockets.delete(clientSocket);
    if (upstreamSocket) {
      entry.sockets.delete(upstreamSocket);
    }
    decreaseActiveConnections(entry);
  }

  function closeBoth(): void {
    if (!clientSocket.destroyed) {
      clientSocket.destroy();
    }
    if (upstreamSocket && !upstreamSocket.destroyed) {
      upstreamSocket.destroy();
    }
  }

  clientSocket.on("data", function onClientData(chunk: Buffer) {
    entry.onActivity?.();

    if (!upstreamReady) {
      bufferedBytes += chunk.length;
      if (bufferedBytes > GATEWAY_BUFFER_LIMIT_BYTES) {
        closeBoth();
        return;
      }
      bufferedChunks.push(Buffer.from(chunk));
      return;
    }

    if (!upstreamSocket || upstreamSocket.destroyed) {
      closeBoth();
      return;
    }

    if (!upstreamSocket.write(chunk)) {
      clientSocket.pause();
    }
  });

  clientSocket.on("error", function onClientError() {
    closeBoth();
  });
  clientSocket.on("end", function onClientEnd() {
    clientEnded = true;
    if (upstreamReady && upstreamSocket && !upstreamSocket.destroyed) {
      upstreamSocket.end();
    }
  });
  clientSocket.on("close", function onClientClose() {
    cleanup();
  });

  void (async function bootstrapUpstream(): Promise<void> {
    let upstreamPort: number;
    try {
      upstreamPort = await withTimeout(
        entry.resolveUpstream(),
        entry.connectTimeoutMs,
        "Gateway timed out while resolving upstream",
      );
    } catch {
      closeBoth();
      return;
    }

    try {
      upstreamSocket = await waitForUpstreamConnection(
        upstreamPort,
        entry.connectTimeoutMs,
      );
    } catch {
      closeBoth();
      return;
    }

    if (clientSocket.destroyed || !upstreamSocket || upstreamSocket.destroyed) {
      closeBoth();
      return;
    }

    entry.sockets.add(upstreamSocket);

    upstreamSocket.on("data", function onUpstreamData(chunk: Buffer) {
      entry.onActivity?.();
      if (!clientSocket.write(chunk)) {
        upstreamSocket?.pause();
      }
    });

    upstreamSocket.on("drain", function onUpstreamDrain() {
      clientSocket.resume();
    });

    clientSocket.on("drain", function onClientDrain() {
      upstreamSocket?.resume();
    });

    upstreamSocket.on("error", function onUpstreamError() {
      closeBoth();
    });
    upstreamSocket.on("end", function onUpstreamEnd() {
      clientSocket.end();
    });
    upstreamSocket.on("close", function onUpstreamClose() {
      if (upstreamSocket) {
        entry.sockets.delete(upstreamSocket);
      }
    });

    let writable = true;
    if (proxyProtocol === "v2") {
      const header = encodeProxyProtocolV2Header({
        sourceAddress: clientRemoteAddress,
        sourcePort: clientRemotePort,
        destinationAddress: clientLocalAddress,
        destinationPort: clientLocalPort,
      });
      if (!upstreamSocket.write(header)) {
        writable = false;
      }
    }

    const flushed = flushBufferedChunks(upstreamSocket, bufferedChunks);
    bufferedBytes = 0;
    upstreamReady = true;
    if (clientEnded && !upstreamSocket.destroyed) {
      upstreamSocket.end();
    } else if (!writable || !flushed) {
      clientSocket.pause();
    }
  })();
}

function closeServer(server: Server): Promise<void> {
  return new Promise(function closeServerPromise(resolve) {
    server.close(function onClose() {
      resolve();
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise(function sleepPromise(resolve) {
    setTimeout(resolve, ms);
  });
}

function shouldRetryGatewayListen(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  const code = "code" in error ? error.code : undefined;

  return (
    code === "EADDRINUSE" ||
    code === "EACCES" ||
    error.message.includes("Failed to listen")
  );
}

function listenServer(
  server: Server,
  listenPort: number,
  listenHost: string,
): Promise<void> {
  return new Promise(function startServer(resolve, reject) {
    server.once("error", reject);
    server.listen(listenPort, listenHost, function onListen() {
      server.off("error", reject);
      server.on("error", function onRuntimeServerError(error) {
        console.error(
          `[tcp-gateway] server error on ${listenHost}:${listenPort}:`,
          error,
        );
      });
      resolve();
    });
  });
}

function createGatewayServer(key: string): Server {
  return createServer(
    { allowHalfOpen: true },
    function onConnection(clientSocket) {
      const entry = gatewayEntries.get(key);
      if (!entry) {
        clientSocket.destroy();
        return;
      }
      handleGatewayConnection(entry, clientSocket);
    },
  );
}

async function createListeningGatewayServer(
  key: string,
  listenPort: number,
  listenHost: string,
  retries: number,
  retryMs: number,
): Promise<Server> {
  let lastError: unknown;
  const maxAttempts = Math.max(1, retries);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const server = createGatewayServer(key);

    try {
      await listenServer(server, listenPort, listenHost);
      return server;
    } catch (error) {
      lastError = error;
      server.close();
      if (attempt === maxAttempts - 1 || !shouldRetryGatewayListen(error)) {
        break;
      }
      await sleep(retryMs);
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`Failed to listen on ${listenHost}:${listenPort}`);
}

export async function startTcpGateway(config: TcpGatewayConfig): Promise<void> {
  registerShutdownHooks();

  const listenHost = config.listenHost ?? "0.0.0.0";
  const proxyProtocol = config.proxyProtocol ?? "off";
  const connectTimeoutMs =
    config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const retries = config.listenRetries ?? DEFAULT_LISTEN_RETRY_COUNT;
  const retryMs = config.listenRetryMs ?? DEFAULT_LISTEN_RETRY_MS;

  const existing = gatewayEntries.get(config.key);

  if (
    existing &&
    existing.listenPort === config.listenPort &&
    existing.listenHost === listenHost
  ) {
    existing.resolveUpstream = config.resolveUpstream;
    existing.onActivity = config.onActivity;
    existing.proxyProtocol = proxyProtocol;
    existing.connectTimeoutMs = connectTimeoutMs;
    return;
  }

  // Bind the new server before tearing down an old one on a different port,
  // so a bind failure leaves the existing listener running.
  const server = await createListeningGatewayServer(
    config.key,
    config.listenPort,
    listenHost,
    retries,
    retryMs,
  );

  if (existing) {
    for (const socket of existing.sockets) {
      if (!socket.destroyed) {
        socket.destroy();
      }
    }
    existing.sockets.clear();
    existing.activeConnections = 0;
    if (existing.server.listening) {
      await closeServer(existing.server);
    }
  }

  gatewayEntries.set(config.key, {
    key: config.key,
    listenPort: config.listenPort,
    listenHost,
    proxyProtocol,
    resolveUpstream: config.resolveUpstream,
    onActivity: config.onActivity,
    connectTimeoutMs,
    server,
    sockets: new Set(),
    activeConnections: 0,
  });
}

export async function stopTcpGateway(key: string): Promise<void> {
  const entry = gatewayEntries.get(key);
  if (!entry) {
    return;
  }

  for (const socket of entry.sockets) {
    if (!socket.destroyed) {
      socket.destroy();
    }
  }

  entry.sockets.clear();
  entry.activeConnections = 0;
  gatewayEntries.delete(key);

  if (!entry.server.listening) {
    return;
  }

  await closeServer(entry.server);
}

export async function stopTcpGatewaysByPrefix(prefix: string): Promise<void> {
  const keys = Array.from(gatewayEntries.keys()).filter((key) =>
    key.startsWith(prefix),
  );
  for (const key of keys) {
    await stopTcpGateway(key);
  }
}

export async function stopAllTcpGateways(): Promise<void> {
  const keys = Array.from(gatewayEntries.keys());
  for (const key of keys) {
    await stopTcpGateway(key);
  }
}

export function isTcpGatewayRunning(key: string): boolean {
  return gatewayEntries.has(key);
}

export function getTcpGatewayActiveConnections(key: string): number {
  const entry = gatewayEntries.get(key);
  return entry?.activeConnections ?? 0;
}

export function listTcpGatewayKeys(prefix?: string): string[] {
  const keys = Array.from(gatewayEntries.keys());
  return prefix ? keys.filter((key) => key.startsWith(prefix)) : keys;
}
