import type { Kysely } from "kysely";
import { db } from "./db";
import type { DB } from "./db-types";
import type { ReplicaStatus } from "./deployment-statuses";

/**
 * Single writer for `replicas.status` updates across deployment lifecycle
 * transitions and runtime reconciliation.
 */
export async function setDeploymentReplicasStatus(
  deploymentId: string,
  status: ReplicaStatus,
  executor: Kysely<DB> = db,
): Promise<void> {
  await executor
    .updateTable("replicas")
    .set({ status })
    .where("deploymentId", "=", deploymentId)
    .execute();
}

export async function setReplicaStatus(
  replicaId: string,
  status: ReplicaStatus,
  executor: Kysely<DB> = db,
): Promise<void> {
  await executor
    .updateTable("replicas")
    .set({ status })
    .where("id", "=", replicaId)
    .execute();
}
