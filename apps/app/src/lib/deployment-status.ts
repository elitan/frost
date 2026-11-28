import type { Kysely, Updateable } from "kysely";
import { db } from "./db";
import type { DB, Deployments } from "./db-types";
import type { DeploymentStatus } from "./deployment-statuses";

export type DeploymentTransitionFields = Omit<
  Updateable<Deployments>,
  "id" | "status"
>;

/** A held row in `deployment_locks`; see `claimServiceDeployment`. */
export interface DeploymentLockClaim {
  serviceId: string;
  deploymentId: string;
  claimToken: string;
}

export interface DeploymentTransitionOptions {
  /** Run inside an existing transaction. */
  executor?: Kysely<DB>;
  /** Only apply while the row still points at this container. */
  expectedContainerId?: string;
  /** Only apply while this deployment lock claim is still held. */
  requireClaim?: DeploymentLockClaim;
}

/**
 * The single writer of deployments.status. Compare-and-set: the update only
 * applies while the row is still in one of `fromStatuses`, so concurrent
 * writers (deployer, cancellation, reconciler) cannot overwrite a newer state.
 * Returns whether the transition was applied.
 */
export async function transitionDeploymentStatus(
  deploymentId: string,
  fromStatuses: readonly DeploymentStatus[],
  toStatus: DeploymentStatus,
  extraFields: DeploymentTransitionFields = {},
  options: DeploymentTransitionOptions = {},
): Promise<boolean> {
  if (fromStatuses.length === 0) {
    return false;
  }

  let query = (options.executor ?? db)
    .updateTable("deployments")
    .set({ ...extraFields, status: toStatus })
    .where("id", "=", deploymentId)
    .where("status", "in", [...fromStatuses]);

  if (options.expectedContainerId !== undefined) {
    query = query.where("containerId", "=", options.expectedContainerId);
  }

  const claim = options.requireClaim;
  if (claim !== undefined) {
    query = query.where(function claimStillHeld(eb) {
      return eb.exists(
        eb
          .selectFrom("deploymentLocks")
          .select("deploymentLocks.serviceId")
          .where("deploymentLocks.serviceId", "=", claim.serviceId)
          .where("deploymentLocks.deploymentId", "=", claim.deploymentId)
          .where("deploymentLocks.claimToken", "=", claim.claimToken),
      );
    });
  }

  const result = await query.executeTakeFirst();
  return Number(result.numUpdatedRows ?? 0) > 0;
}
