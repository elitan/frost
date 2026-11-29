import {
  flushBufferedChunks,
  getTcpGatewayActiveConnections,
  isTcpGatewayRunning,
  listTcpGatewayKeys,
  startTcpGateway,
  stopTcpGateway,
  stopTcpGatewaysByPrefix,
} from "./tcp-gateway";

export { flushBufferedChunks };

const DB_GATEWAY_PREFIX = "db:";

function gatewayKey(targetId: string): string {
  return `${DB_GATEWAY_PREFIX}${targetId}`;
}

interface DatabaseTargetGatewayConfig {
  targetId: string;
  listenPort: number;
  ensureRunning: () => Promise<number>;
  onActivity: () => void;
}

export async function startDatabaseTargetGateway(
  config: DatabaseTargetGatewayConfig,
): Promise<void> {
  await startTcpGateway({
    key: gatewayKey(config.targetId),
    listenPort: config.listenPort,
    resolveUpstream: config.ensureRunning,
    onActivity: config.onActivity,
  });
}

export async function stopDatabaseTargetGateway(
  targetId: string,
): Promise<void> {
  await stopTcpGateway(gatewayKey(targetId));
}

export async function stopAllDatabaseTargetGateways(): Promise<void> {
  await stopTcpGatewaysByPrefix(DB_GATEWAY_PREFIX);
}

export function isDatabaseTargetGatewayRunning(targetId: string): boolean {
  return isTcpGatewayRunning(gatewayKey(targetId));
}

export function getDatabaseTargetGatewayActiveConnections(
  targetId: string,
): number {
  return getTcpGatewayActiveConnections(gatewayKey(targetId));
}

export function listDatabaseTargetGateways(): string[] {
  return listTcpGatewayKeys(DB_GATEWAY_PREFIX).map((key) =>
    key.slice(DB_GATEWAY_PREFIX.length),
  );
}
