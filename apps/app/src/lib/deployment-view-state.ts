import type { LogStreamState } from "@/components/log-viewer";
import { isInProgressDeploymentStatus } from "@/lib/deployment-statuses";

/**
 * Build output only streams while the deployment is being built/rolled out.
 * Once it reaches a terminal status the stored log is final.
 */
export function shouldStreamBuildLogs(status: string): boolean {
  return isInProgressDeploymentStatus(status);
}

export function getBuildLogStreamState(
  status: string,
  isConnected: boolean,
): LogStreamState {
  if (!shouldStreamBuildLogs(status)) {
    return status === "failed" ? "failed" : "finished";
  }
  return isConnected ? "live" : "reconnecting";
}

export function replicaStatusToDotStatus(
  status: string,
): "running" | "failed" | "pending" {
  if (status === "running") return "running";
  if (status === "failed") return "failed";
  return "pending";
}
