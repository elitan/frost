import type { Deployment, Service } from "@/lib/api";
import { isActiveDeploymentStatus } from "@/lib/deployment-statuses";

export function getCurrentDeployment(
  service: Service | { currentDeploymentId: string | null },
  deployments: Deployment[],
): Deployment | null {
  if (service.currentDeploymentId) {
    const deployment =
      deployments.find((d) => d.id === service.currentDeploymentId) ?? null;
    if (!deployment) {
      return null;
    }
    return isActiveDeploymentStatus(deployment.status) ? deployment : null;
  }
  return deployments.find((d) => isActiveDeploymentStatus(d.status)) ?? null;
}
