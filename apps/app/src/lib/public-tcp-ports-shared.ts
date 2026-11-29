export type PublicPortProbeMode = "tcp" | "tls";
export type PublicPortProbeModeInput = "auto" | PublicPortProbeMode;

export const IMPLICIT_TLS_PORTS = new Set([
  465, // SMTPS
  636, // LDAPS
  853, // DNS over TLS
  990, // FTPS
  993, // IMAPS
  995, // POP3S
  6697, // IRC over TLS
  8443, // Alt HTTPS
  8883, // MQTTS
  9443, // Alt HTTPS
]);

export function isImplicitTlsPort(port: number): boolean {
  return IMPLICIT_TLS_PORTS.has(port);
}

export function resolvePublicPortProbeMode(
  requested: PublicPortProbeModeInput | undefined,
  hostPort: number,
  containerPort: number,
): PublicPortProbeMode {
  if (requested === "tcp" || requested === "tls") {
    return requested;
  }
  return isImplicitTlsPort(containerPort) || isImplicitTlsPort(hostPort)
    ? "tls"
    : "tcp";
}
