import { createConnection } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { ContainerNetworkEndpoint } from "./docker";
import { runCommand } from "./process-runner";
import {
  isImplicitTlsPort,
  type PublicPortProbeMode,
  type PublicPortProbeModeInput,
  resolvePublicPortProbeMode,
} from "./public-tcp-ports-shared";
import type { TcpProxyProtocol } from "./tcp-gateway";

export {
  isImplicitTlsPort,
  type PublicPortProbeMode,
  type PublicPortProbeModeInput,
  resolvePublicPortProbeMode,
};

export type EndpointProbeOutcome =
  | "tls_ok"
  | "responded"
  | "open"
  | "early_close"
  | "refused"
  | "failed"
  | "unavailable";

export interface EndpointProbeResult {
  target: string;
  outcome: EndpointProbeOutcome;
  latencyMs: number;
  detail: string;
}

export type PublicPortDiagnosticVerdict =
  | "healthy"
  | "open_no_banner"
  | "gateway_rejected"
  | "backend_failed"
  | "listener_inactive";

export interface PublicPortDiagnosticResult {
  portId: string;
  hostPort: number;
  containerPort: number;
  proxyProtocol: TcpProxyProtocol;
  probeMode: PublicPortProbeMode;
  gatewayListening: boolean;
  gatewayIp: string | null;
  publishedRoute: EndpointProbeResult | null;
  containerLoopback: EndpointProbeResult | null;
  verdict: PublicPortDiagnosticVerdict;
  summary: string;
  failedConnection: string | null;
  guidance: string[];
}

const CONNECT_TIMEOUT_MS = 3000;
const BANNER_WAIT_MS = 750;
const TLS_TIMEOUT_MS = 4000;

export function sanitizeBannerPreview(
  raw: Buffer | string,
): string | undefined {
  const firstLine = (
    typeof raw === "string" ? raw : raw.toString("utf8")
  ).split(/\r?\n/)[0];
  const cleaned = (firstLine ?? "").replace(/[^\x20-\x7e]/g, "").trim();
  if (!cleaned) return undefined;
  return cleaned.length > 80 ? `${cleaned.slice(0, 77)}...` : cleaned;
}

function getErrCode(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err
    ? String((err as { code?: unknown }).code ?? "")
    : undefined;
}

function isEarlyCloseError(code: string | undefined, message: string): boolean {
  if (
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ECONNABORTED" ||
    code === "ERR_SOCKET_CLOSED"
  ) {
    return true;
  }
  const lower = message.toLowerCase();
  return (
    lower.includes("socket disconnected before secure tls connection") ||
    lower.includes("socket hang up") ||
    lower.includes("unexpected eof") ||
    lower.includes("connection reset")
  );
}

export function probeTcpEndpoint(options: {
  host: string;
  port: number;
  connectTimeoutMs?: number;
  bannerWaitMs?: number;
}): Promise<EndpointProbeResult> {
  const {
    host,
    port,
    connectTimeoutMs = CONNECT_TIMEOUT_MS,
    bannerWaitMs = BANNER_WAIT_MS,
  } = options;
  const target = `${host}:${port}`;
  const startedAt = Date.now();

  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    let bannerTimer: ReturnType<typeof setTimeout> | null = null;
    const socket = createConnection({ host, port });

    const finish = (outcome: EndpointProbeOutcome, detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      if (bannerTimer) clearTimeout(bannerTimer);
      if (!socket.destroyed) socket.destroy();
      resolve({
        target,
        outcome,
        latencyMs: Math.max(0, Date.now() - startedAt),
        detail,
      });
    };

    const connectTimer = setTimeout(
      () => finish("failed", `Timed out connecting to ${target}.`),
      connectTimeoutMs,
    );

    socket.once("connect", () => {
      connected = true;
      clearTimeout(connectTimer);
      bannerTimer = setTimeout(
        () =>
          finish(
            "open",
            "TCP stayed open without closing, but the backend sent no initial banner.",
          ),
        bannerWaitMs,
      );
    });

    socket.once("data", (chunk: Buffer) => {
      const preview = sanitizeBannerPreview(chunk);
      finish(
        "responded",
        preview
          ? `Backend responded: ${preview}`
          : `Backend responded (${chunk.length} bytes).`,
      );
    });

    socket.once("end", () => {
      if (connected) {
        finish("early_close", "Connection closed before any backend response.");
      }
    });

    socket.once("error", (err: Error) => {
      const code = getErrCode(err);
      if (!connected) {
        finish(
          code === "ECONNREFUSED" ? "refused" : "failed",
          code === "ECONNREFUSED"
            ? `Connection refused at ${target}.`
            : `Failed to connect to ${target}: ${err.message}`,
        );
        return;
      }
      if (isEarlyCloseError(code, err.message)) {
        finish(
          "early_close",
          `Connection reset (${code ?? "EOF"}) before any backend response.`,
        );
        return;
      }
      finish("failed", `Connection error: ${err.message}`);
    });

    socket.once("close", () => {
      if (connected) {
        finish("early_close", "Connection closed before any backend response.");
      }
    });
  });
}

export function probeTlsEndpoint(options: {
  host: string;
  port: number;
  servername?: string;
  timeoutMs?: number;
}): Promise<EndpointProbeResult> {
  const { host, port, servername, timeoutMs = TLS_TIMEOUT_MS } = options;
  const target = `${host}:${port}`;
  const startedAt = Date.now();

  return new Promise((resolve) => {
    let settled = false;
    let tcpConnected = false;
    let tlsCompleted = false;
    let tlsSocket: ReturnType<typeof tlsConnect> | null = null;
    const rawSocket = createConnection({ host, port });

    const finish = (outcome: EndpointProbeOutcome, detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (tlsSocket && !tlsSocket.destroyed) tlsSocket.destroy();
      if (!rawSocket.destroyed) rawSocket.destroy();
      resolve({
        target,
        outcome,
        latencyMs: Math.max(0, Date.now() - startedAt),
        detail,
      });
    };

    const timer = setTimeout(
      () =>
        finish(
          "failed",
          tcpConnected
            ? "TCP connected, but the TLS handshake timed out."
            : `Timed out connecting to ${target}.`,
        ),
      timeoutMs,
    );

    rawSocket.once("error", (err: Error) => {
      const code = getErrCode(err);
      if (!tcpConnected) {
        finish(
          code === "ECONNREFUSED" ? "refused" : "failed",
          code === "ECONNREFUSED"
            ? `Connection refused at ${target}.`
            : `Failed to connect to ${target}: ${err.message}`,
        );
        return;
      }
      if (!tlsCompleted) {
        finish(
          isEarlyCloseError(code, err.message) ? "early_close" : "failed",
          isEarlyCloseError(code, err.message)
            ? `Connection closed before the TLS handshake completed (${code ?? "EOF"}).`
            : `Socket error during TLS handshake: ${err.message}`,
        );
      }
    });

    rawSocket.once("connect", () => {
      tcpConnected = true;
      const trimmedServername = servername?.trim();
      tlsSocket = tlsConnect({
        socket: rawSocket,
        rejectUnauthorized: false,
        ...(trimmedServername ? { servername: trimmedServername } : {}),
      });

      tlsSocket.once("secureConnect", () => {
        tlsCompleted = true;
        const rawCn = tlsSocket?.getPeerCertificate()?.subject?.CN;
        const cn = Array.isArray(rawCn)
          ? rawCn[0]
          : typeof rawCn === "string"
            ? rawCn
            : undefined;
        const info = [
          tlsSocket?.getProtocol(),
          tlsSocket?.getCipher()?.name,
          cn ? `CN=${cn}` : undefined,
        ].filter(Boolean);
        finish(
          "tls_ok",
          info.length > 0
            ? `TLS handshake completed (${info.join(", ")}).`
            : "TLS handshake completed.",
        );
      });

      tlsSocket.once("error", (err: Error) => {
        if (tlsCompleted) return;
        const code = getErrCode(err);
        if (isEarlyCloseError(code, err.message)) {
          finish(
            "early_close",
            `Connection closed before the TLS handshake completed (${code ?? "early close"}).`,
          );
          return;
        }
        finish("failed", `TLS handshake failed: ${err.message}`);
      });

      const onEarlyEnd = () => {
        if (!tlsCompleted) {
          finish(
            "early_close",
            "Connection closed before the TLS handshake completed.",
          );
        }
      };
      tlsSocket.once("end", onEarlyEnd);
      tlsSocket.once("close", onEarlyEnd);
    });

    rawSocket.once("close", () => {
      if (tcpConnected && !tlsCompleted) {
        finish(
          "early_close",
          "Connection closed before the TLS handshake completed.",
        );
      }
    });
  });
}

// Compact probe script run via host Bun inside the container's network namespace
// (`nsenter -t <pid> -n`) so minimal/distroless containers (e.g. Stalwart) work
// without shell/openssl/nc inside the image, with a `docker exec` fallback.
const CONTAINER_PROBE_SCRIPT = `
const net=require("node:net"),tls=require("node:tls");
const [h,pStr,mode,tStr,sn]=process.argv.slice(1),p=+pStr,ms=+tStr||3000,target=h+":"+p,t0=Date.now();
let done=false,up=false,ok=false,bt=null,ts=null;
const raw=net.createConnection({host:h,port:p});
const end=(outcome,detail)=>{if(done)return;done=true;clearTimeout(tm);if(bt)clearTimeout(bt);try{ts&&ts.destroy()}catch{}try{raw.destroy()}catch{}process.stdout.write(JSON.stringify({target,outcome,latencyMs:Math.max(0,Date.now()-t0),detail})+"\\n");process.exit(0)};
const tm=setTimeout(()=>end("failed",up?"Timed out after connect.":"Timed out connecting to "+target+"."),ms);
const ec=(e)=>["ECONNRESET","EPIPE","ECONNABORTED"].includes(e.code)||/disconnected before secure tls|hang up|unexpected eof/i.test(e.message||"");
raw.once("error",(e)=>!up?end(e.code==="ECONNREFUSED"?"refused":"failed",e.code==="ECONNREFUSED"?"Connection refused at "+target+".":e.message):(!ok&&end(ec(e)?"early_close":"failed",e.message)));
raw.once("connect",()=>{up=true;if(mode==="tls"){ts=tls.connect({socket:raw,rejectUnauthorized:false,...(sn?{servername:sn}:{})});ts.once("secureConnect",()=>{ok=true;const cn=ts.getPeerCertificate()?.subject?.CN;const info=[ts.getProtocol(),ts.getCipher()?.name,cn?"CN="+(Array.isArray(cn)?cn[0]:cn):""].filter(Boolean);end("tls_ok",info.length?"TLS handshake completed ("+info.join(", ")+").":"TLS handshake completed.")});ts.once("error",(e)=>!ok&&end(ec(e)?"early_close":"failed",ec(e)?"Connection closed before the TLS handshake completed.":"TLS handshake failed: "+e.message));const c=()=>!ok&&end("early_close","Connection closed before the TLS handshake completed.");ts.once("end",c);ts.once("close",c)}else{clearTimeout(tm);bt=setTimeout(()=>end("open","TCP stayed open without an initial banner."),750);raw.once("data",(b)=>{const s=b.toString("utf8").split(/\\r?\\n/)[0].replace(/[^\\x20-\\x7e]/g,"").trim().slice(0,80);end("responded",s?"Backend responded: "+s:"Backend responded.")});raw.once("end",()=>end("early_close","Connection closed before any backend response."))}});
raw.once("close",()=>{if(up&&!ok)end("early_close",mode==="tls"?"Connection closed before the TLS handshake completed.":"Connection closed before any backend response.")});
`.trim();

function parseProbeJson(stdout: string): EndpointProbeResult | null {
  for (const line of stdout.trim().split("\n").reverse()) {
    try {
      const parsed = JSON.parse(line.trim()) as Partial<EndpointProbeResult>;
      if (
        typeof parsed.target === "string" &&
        typeof parsed.outcome === "string" &&
        typeof parsed.detail === "string" &&
        typeof parsed.latencyMs === "number"
      ) {
        return parsed as EndpointProbeResult;
      }
    } catch {}
  }
  return null;
}

export async function probeContainerEndpoint(input: {
  containerId: string;
  endpoint: ContainerNetworkEndpoint;
  targetHost: string;
  port: number;
  mode: PublicPortProbeMode;
  servername?: string;
  timeoutMs?: number;
}): Promise<EndpointProbeResult> {
  const {
    containerId,
    endpoint,
    targetHost,
    port,
    mode,
    servername,
    timeoutMs = TLS_TIMEOUT_MS,
  } = input;
  const probeArgs = [
    targetHost,
    String(port),
    mode,
    String(timeoutMs),
    servername?.trim() ?? "",
  ];

  const commands: Array<[string, string[]]> = [];
  if (process.platform === "linux" && endpoint.pid !== null) {
    commands.push([
      "nsenter",
      [
        "-t",
        String(endpoint.pid),
        "-n",
        "--",
        process.execPath,
        "-e",
        CONTAINER_PROBE_SCRIPT,
        ...probeArgs,
      ],
    ]);
  }
  for (const runtime of ["node", "bun"]) {
    commands.push([
      "docker",
      [
        "exec",
        containerId,
        runtime,
        "-e",
        CONTAINER_PROBE_SCRIPT,
        ...probeArgs,
      ],
    ]);
  }

  for (const [command, args] of commands) {
    const res = await runCommand({
      command,
      args,
      timeoutMs: timeoutMs + 2000,
    });
    if (res.code === 0 && !res.timedOut) {
      const parsed = parseProbeJson(res.stdout);
      if (parsed) return parsed;
    }
  }

  return {
    target: `${targetHost}:${port}`,
    outcome: "unavailable",
    latencyMs: 0,
    detail: "Container loopback probe unavailable on this host/image.",
  };
}

function isReachable(probe: EndpointProbeResult | null): boolean {
  return (
    probe !== null &&
    (probe.outcome === "tls_ok" ||
      probe.outcome === "responded" ||
      probe.outcome === "open")
  );
}

function isFailure(probe: EndpointProbeResult | null): boolean {
  return (
    probe !== null &&
    (probe.outcome === "early_close" ||
      probe.outcome === "refused" ||
      probe.outcome === "failed")
  );
}

export interface ClassifyDiagnosisInput {
  hostPort: number;
  containerPort: number;
  proxyProtocol: TcpProxyProtocol;
  probeMode: PublicPortProbeMode;
  gatewayListening: boolean;
  redeployRequired: boolean;
  hasRunningDeployment: boolean;
  gatewayIp: string | null;
  containerIp: string | null;
  publishedRoute: EndpointProbeResult | null;
  containerLoopback: EndpointProbeResult | null;
  containerInterface: EndpointProbeResult | null;
}

export function classifyPublicPortDiagnosis(input: ClassifyDiagnosisInput): {
  verdict: PublicPortDiagnosticVerdict;
  summary: string;
  failedConnection: string | null;
  guidance: string[];
} {
  const {
    hostPort,
    containerPort,
    proxyProtocol,
    probeMode,
    gatewayListening,
    redeployRequired,
    hasRunningDeployment,
    gatewayIp,
    containerIp,
    publishedRoute,
    containerLoopback,
    containerInterface,
  } = input;

  const gw = gatewayIp ?? "Frost's Docker gateway IP";
  const gwLabel = gatewayIp
    ? `Frost's Docker gateway (${gatewayIp})`
    : "Frost's Docker gateway";

  if (!gatewayListening) {
    if (redeployRequired) {
      return {
        verdict: "listener_inactive",
        summary: `Frost is not listening on :${hostPort} because container port :${containerPort} is not published on the running deployment yet.`,
        failedConnection: `Container port mapping (:${containerPort} not exposed by running deployment)`,
        guidance: [
          `Deploy this service so Docker publishes container port ${containerPort} and Frost can open :${hostPort}.`,
        ],
      };
    }
    return {
      verdict: "listener_inactive",
      summary: hasRunningDeployment
        ? `Frost's public TCP listener on :${hostPort} is not active.`
        : `Frost is not listening on :${hostPort} because this service has no running deployment.`,
      failedConnection: hasRunningDeployment
        ? `Frost public listener (0.0.0.0:${hostPort})`
        : "No running deployment",
      guidance: [
        hasRunningDeployment
          ? `Check Frost host logs for bind errors on port ${hostPort}.`
          : `Start or deploy this service before testing :${hostPort}.`,
      ],
    };
  }

  if (
    publishedRoute?.outcome === "tls_ok" ||
    publishedRoute?.outcome === "responded"
  ) {
    return {
      verdict: "healthy",
      summary:
        probeMode === "tls"
          ? `Frost is listening on :${hostPort} and the backend completed a TLS handshake through the published route.`
          : `Frost is listening on :${hostPort} and the backend responded through the published route.`,
      failedConnection: null,
      guidance: [],
    };
  }

  if (publishedRoute?.outcome === "open") {
    return {
      verdict: "open_no_banner",
      summary: `Frost is listening on :${hostPort} and TCP stayed open, but the backend sent no initial banner.`,
      failedConnection: null,
      guidance: [
        "Normal for client-speaks-first protocols (HTTP, Postgres, Redis). If this port uses implicit TLS (such as 465 or 993), run Test TLS to verify the handshake completes.",
      ],
    };
  }

  const routeFailure =
    publishedRoute?.outcome === "early_close"
      ? probeMode === "tls"
        ? "closed before the TLS handshake completed"
        : "closed immediately without a backend response"
      : (publishedRoute?.detail ?? "failed");
  const routeConn = `Published route via ${gwLabel} -> container :${containerPort}`;

  if (isReachable(containerLoopback)) {
    // Distinguish "app bound only to 127.0.0.1" from "backend rejects Frost's gateway IP"
    if (containerInterface?.outcome === "refused") {
      const iface = containerIp
        ? `${containerIp}:${containerPort}`
        : `container interface :${containerPort}`;
      return {
        verdict: "gateway_rejected",
        summary: `Frost is listening on :${hostPort} and container loopback (127.0.0.1:${containerPort}) succeeded, but ${iface} refused connections.`,
        failedConnection: `Container network interface (${iface})`,
        guidance: [
          `The backend appears to listen only on 127.0.0.1:${containerPort}. Bind it to 0.0.0.0:${containerPort} so traffic forwarded from ${gwLabel} can connect.`,
        ],
      };
    }

    if (proxyProtocol === "v2") {
      return {
        verdict: "gateway_rejected",
        summary: `Frost is listening on :${hostPort} (PROXY v2) and container loopback succeeded without PROXY headers, but the published route via ${gwLabel} ${routeFailure}.`,
        failedConnection: `${routeConn} (PROXY v2)`,
        guidance: [
          `Verify the backend has PROXY protocol v2 enabled on container port ${containerPort} and trusts only ${gw} as a proxy source.`,
          `Also check whether the backend's IP blocklist or rate-limiter has blocked ${gw}.`,
        ],
      };
    }

    return {
      verdict: "gateway_rejected",
      summary: `Frost is listening on :${hostPort} and container loopback (127.0.0.1:${containerPort}) succeeded, but the published route via ${gwLabel} ${routeFailure}.`,
      failedConnection: routeConn,
      guidance: [
        `The backend works inside the container, so the failure is specific to connections arriving from ${gwLabel}.`,
        `Check the backend's IP blocklist, rate-limiter, or connection filter for ${gw} and clear any entry blocking it.`,
        `With PROXY protocol off (Raw TCP), all external clients appear to come from ${gw}. To preserve real client IPs while keeping abuse protection active, enable PROXY protocol v2 on both Frost and the backend and trust only ${gw}.`,
      ],
    };
  }

  if (isFailure(containerLoopback)) {
    return {
      verdict: "backend_failed",
      summary: `Frost is listening on :${hostPort}, but the backend failed on container loopback (127.0.0.1:${containerPort}) as well as through the published route.`,
      failedConnection: `Backend listener inside container (127.0.0.1:${containerPort})`,
      guidance: [
        `Verify the service is listening on container port ${containerPort}${probeMode === "tls" ? " with implicit TLS enabled" : ""} and check container logs.`,
      ],
    };
  }

  return {
    verdict: "backend_failed",
    summary: `Frost is listening on :${hostPort}, but the published route via ${gwLabel} ${routeFailure}.`,
    failedConnection: routeConn,
    guidance:
      proxyProtocol === "v2"
        ? [
            `Confirm the backend has PROXY protocol v2 enabled on container port ${containerPort}, trusts only ${gw}, and has not blocked ${gw}.`,
          ]
        : [
            `Check whether the backend works on container loopback (127.0.0.1:${containerPort}) while rejecting ${gwLabel} (for example, an IP blocklist entry for ${gw} or binding only to 127.0.0.1).`,
            `With PROXY protocol off (Raw TCP), every client appears as ${gw}. For IP-based rate-limiting or banning, enable PROXY protocol v2 on both ends and trust only ${gw}.`,
          ],
  };
}

export interface RunPublicPortDiagnosticDeps {
  probeTcp?: typeof probeTcpEndpoint;
  probeTls?: typeof probeTlsEndpoint;
  probeContainer?: typeof probeContainerEndpoint;
}

export async function runPublicPortDiagnostic(
  input: {
    portId: string;
    hostPort: number;
    containerPort: number;
    proxyProtocol: TcpProxyProtocol;
    mode?: PublicPortProbeModeInput;
    servername?: string;
    listenHost?: string;
    gatewayListening: boolean;
    redeployRequired: boolean;
    hasRunningDeployment: boolean;
    gatewayIp: string | null;
    containerId: string | null;
    containerEndpoint: ContainerNetworkEndpoint | null;
  },
  deps: RunPublicPortDiagnosticDeps = {},
): Promise<PublicPortDiagnosticResult> {
  const probeMode = resolvePublicPortProbeMode(
    input.mode,
    input.hostPort,
    input.containerPort,
  );
  const gatewayIp = input.containerEndpoint?.gatewayIp ?? input.gatewayIp;
  const containerIp = input.containerEndpoint?.containerIp ?? null;

  let publishedRoute: EndpointProbeResult | null = null;
  let containerLoopback: EndpointProbeResult | null = null;
  let containerInterface: EndpointProbeResult | null = null;

  if (input.gatewayListening) {
    const host =
      input.listenHost &&
      input.listenHost !== "0.0.0.0" &&
      input.listenHost !== "::"
        ? input.listenHost
        : "127.0.0.1";

    publishedRoute =
      probeMode === "tls"
        ? await (deps.probeTls ?? probeTlsEndpoint)({
            host,
            port: input.hostPort,
            servername: input.servername,
          })
        : await (deps.probeTcp ?? probeTcpEndpoint)({
            host,
            port: input.hostPort,
          });

    if (isFailure(publishedRoute)) {
      if (input.containerId && input.containerEndpoint?.running) {
        const probeContainer = deps.probeContainer ?? probeContainerEndpoint;
        containerLoopback = await probeContainer({
          containerId: input.containerId,
          endpoint: input.containerEndpoint,
          targetHost: "127.0.0.1",
          port: input.containerPort,
          mode: probeMode,
          servername: input.servername,
        });
        if (isReachable(containerLoopback) && containerIp) {
          containerInterface = await probeContainer({
            containerId: input.containerId,
            endpoint: input.containerEndpoint,
            targetHost: containerIp,
            port: input.containerPort,
            mode: probeMode,
            servername: input.servername,
          });
        }
      } else {
        containerLoopback = {
          target: `127.0.0.1:${input.containerPort}`,
          outcome: "unavailable",
          latencyMs: 0,
          detail: "No running container endpoint available to probe loopback.",
        };
      }
    }
  }

  return {
    portId: input.portId,
    hostPort: input.hostPort,
    containerPort: input.containerPort,
    proxyProtocol: input.proxyProtocol,
    probeMode,
    gatewayListening: input.gatewayListening,
    gatewayIp,
    publishedRoute,
    containerLoopback,
    ...classifyPublicPortDiagnosis({
      hostPort: input.hostPort,
      containerPort: input.containerPort,
      proxyProtocol: input.proxyProtocol,
      probeMode,
      gatewayListening: input.gatewayListening,
      redeployRequired: input.redeployRequired,
      hasRunningDeployment: input.hasRunningDeployment,
      gatewayIp,
      containerIp,
      publishedRoute,
      containerLoopback,
      containerInterface,
    }),
  };
}
