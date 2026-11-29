import type { Selectable } from "kysely";
import type { Deployments, Replicas } from "./db-types";

/**
 * The deployment and replica status vocabulary. Pure (no I/O, no db import),
 * so client components, API routes and query builders share one definition.
 *
 * Status changes are owned by `transitionDeploymentStatus` in
 * `deployment-status.ts` (compare-and-set). Lifecycle:
 *
 *   pending → cloning | pulling → building → deploying → running → stopped
 *   pending…deploying → failed | cancelled
 *   running → failed
 *
 * `scripts/check-state-ownership.ts` fails CI on new hand-copied status lists.
 */
export const DEPLOYMENT_STATUSES = [
  "pending",
  "cloning",
  "pulling",
  "building",
  "deploying",
  "running",
  "failed",
  "stopped",
  "cancelled",
] as const;

export type DeploymentStatus = (typeof DEPLOYMENT_STATUSES)[number];

/** Not finished yet: being cloned, pulled, built or rolled out. */
export const IN_PROGRESS_DEPLOYMENT_STATUSES = [
  "pending",
  "cloning",
  "pulling",
  "building",
  "deploying",
] as const satisfies readonly DeploymentStatus[];

export type InProgressDeploymentStatus =
  (typeof IN_PROGRESS_DEPLOYMENT_STATUSES)[number];

/** In progress or live: may hold a host port and a growing build log. */
export const ACTIVE_DEPLOYMENT_STATUSES = [
  ...IN_PROGRESS_DEPLOYMENT_STATUSES,
  "running",
] as const satisfies readonly DeploymentStatus[];

export type ActiveDeploymentStatus =
  (typeof ACTIVE_DEPLOYMENT_STATUSES)[number];

export const REPLICA_STATUSES = [
  "pending",
  "running",
  "failed",
  "stopped",
] as const;

export type ReplicaStatus = (typeof REPLICA_STATUSES)[number];

export function isInProgressDeploymentStatus(
  status: string,
): status is InProgressDeploymentStatus {
  return (IN_PROGRESS_DEPLOYMENT_STATUSES as readonly string[]).includes(
    status,
  );
}

export function isActiveDeploymentStatus(
  status: string,
): status is ActiveDeploymentStatus {
  return (ACTIVE_DEPLOYMENT_STATUSES as readonly string[]).includes(status);
}

// Compile-time drift guards: these fail typecheck if the CHECK constraints in
// schema/ (surfaced through the generated db-types.ts) and the lists above
// stop matching.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export const DEPLOYMENT_STATUSES_MATCH_SCHEMA: Same<
  DeploymentStatus,
  Selectable<Deployments>["status"]
> = true;

export const REPLICA_STATUSES_MATCH_SCHEMA: Same<
  ReplicaStatus,
  Selectable<Replicas>["status"]
> = true;
