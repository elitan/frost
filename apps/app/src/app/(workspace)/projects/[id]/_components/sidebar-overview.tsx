"use client";

import { useQuery } from "@tanstack/react-query";
import {
  Copy,
  Database,
  ExternalLink,
  GitBranch,
  Github,
  Loader2,
  Package,
  Rocket,
} from "lucide-react";
import { toast } from "sonner";
import { RelativeTime } from "@/components/relative-time";
import { ServiceRuntimeIndicator } from "@/components/service-runtime-indicator";
import { StatusNotice } from "@/components/status-notice";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useDomains } from "@/hooks/use-domains";
import {
  useDeployments,
  useDeployService,
  useWakeService,
} from "@/hooks/use-services";
import type { Deployment, EnvVar, Service } from "@/lib/api";
import { buildConnectionString } from "@/lib/connection-strings";
import { getCurrentDeployment } from "@/lib/deployment-utils";
import { orpc } from "@/lib/orpc-client";
import { getPreferredDomain } from "@/lib/service-url";
import { copyText } from "@/lib/utils";
import { RuntimeMetricsCard } from "./runtime-metrics-card";

function getGitHubRepoFromUrl(url: string | null): string | null {
  if (!url) return null;
  const match = url.match(/github\.com\/([^/]+\/[^/]+)/);
  return match ? match[1] : null;
}

function InternalConnectionString({ service }: { service: Service }) {
  const internalHost = `${service.hostname ?? service.name}.frost.internal`;
  const envMap = JSON.parse(service.envVars || "[]").reduce(
    (acc: Record<string, string>, v: EnvVar) => {
      acc[v.key] = v.value;
      return acc;
    },
    {},
  );
  const connStr = buildConnectionString(
    service.imageUrl?.split(":")[0] ?? "",
    internalHost,
    service.containerPort ?? 5432,
    envMap,
  );

  return (
    <div>
      <p className="mb-1 text-xs text-neutral-500">
        Internal Connection (within project)
      </p>
      <div className="flex items-center gap-2">
        <code className="flex-1 rounded bg-neutral-900 px-3 py-2 font-mono text-xs text-neutral-300 overflow-auto">
          {connStr}
        </code>
        <Button
          variant="ghost"
          size="sm"
          aria-label="Copy connection string"
          onClick={async () => {
            if (await copyText(connStr)) {
              toast.success("Copied to clipboard");
            } else {
              toast.error("Failed to copy to clipboard");
            }
          }}
        >
          <Copy className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}

/**
 * The deployments list and the service object are polled by separate queries
 * and can briefly disagree. Prefer the polled list, but fall back to the
 * service's own latestDeployment when it is the current, running deployment.
 */
function getServingDeployment(
  service: Service,
  deployments: Deployment[],
): Deployment | null {
  const fromList = getCurrentDeployment(service, deployments);
  if (fromList) return fromList;
  const latest = service.latestDeployment;
  if (
    latest &&
    latest.id === service.currentDeploymentId &&
    latest.status === "running"
  ) {
    return latest;
  }
  return null;
}

interface SidebarOverviewProps {
  service: Service;
}

export function SidebarOverview({ service }: SidebarOverviewProps) {
  const deployMutation = useDeployService(service.id, service.environmentId);
  const wakeMutation = useWakeService(service.id, service.environmentId);

  const { data: settings } = useQuery(orpc.settings.get.queryOptions());
  const serverIp = settings?.serverIp ?? null;

  const { data: domains = [] } = useDomains(service.id);
  const preferredDomain = getPreferredDomain(domains);

  const { data: deployments = [] } = useDeployments(service.id);
  const currentDeployment = getServingDeployment(service, deployments);
  const latestDeployment = service.latestDeployment;

  const githubRepo = getGitHubRepoFromUrl(service.repoUrl);

  async function handleDeploy() {
    try {
      await deployMutation.mutateAsync();
      toast.success("Deployment started");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to start deployment",
      );
    }
  }

  if (!latestDeployment) {
    return (
      <Card className="border-blue-500/30 bg-blue-950/20">
        <CardContent className="py-6">
          <div className="flex flex-col items-center gap-4 text-center">
            <div className="rounded-full bg-blue-500/10 p-3">
              <Rocket className="h-6 w-6 text-blue-400" />
            </div>
            <div>
              <p className="font-medium text-neutral-200">Ready to deploy</p>
              <p className="mt-1 text-sm text-neutral-400">
                This service hasn&apos;t been deployed yet
              </p>
            </div>
            <Button
              onClick={() => void handleDeploy()}
              disabled={deployMutation.isPending}
              className="w-full"
            >
              {deployMutation.isPending ? (
                <>
                  <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                  Deploying...
                </>
              ) : (
                <>
                  <Rocket className="mr-1.5 h-4 w-4" />
                  Deploy Now
                </>
              )}
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  const visibleDeployment = currentDeployment ?? latestDeployment;
  // The runtime indicator and the notice both derive from runtimeStatus so
  // they can never contradict each other.
  const isStarting = service.runtimeStatus === "starting";
  const isOffline = service.runtimeStatus === "offline";
  const isSleeping = service.runtimeStatus === "sleeping";

  async function handleWake() {
    try {
      await wakeMutation.mutateAsync();
      toast.success("Service is awake");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to wake service",
      );
    }
  }

  return (
    <div className="space-y-4 ">
      <Card className="bg-neutral-800 border-neutral-700">
        <CardContent className="p-4">
          <div className="flex items-center justify-between mb-3">
            <ServiceRuntimeIndicator
              runtimeStatus={service.runtimeStatus}
              attentionStatus={service.attentionStatus}
              showLabel
            />
            {service.serviceType !== "database" &&
              currentDeployment &&
              (preferredDomain || currentDeployment.hostPort) && (
                <a
                  href={
                    preferredDomain
                      ? `https://${preferredDomain.domain}`
                      : `http://${serverIp || "localhost"}:${currentDeployment.hostPort}`
                  }
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1.5 text-sm text-blue-400 hover:text-blue-300"
                >
                  Open
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              )}
          </div>

          {isStarting || isOffline ? (
            <StatusNotice
              tone={isStarting ? "info" : "danger"}
              heading={
                isStarting ? "Deployment in progress" : "Service offline"
              }
              className="mb-3"
            >
              {isStarting
                ? "Latest deployment is still starting."
                : latestDeployment.errorMessage ||
                  "No deployment is serving traffic right now."}
            </StatusNotice>
          ) : null}

          {isSleeping ? (
            <StatusNotice tone="neutral" heading="Sleeping" className="mb-3">
              <p>
                Scaled to zero after a period without traffic. The next request
                to one of its domains wakes it.
              </p>
              <Button
                size="sm"
                variant="secondary"
                className="mt-2"
                onClick={handleWake}
                disabled={wakeMutation.isPending}
              >
                {wakeMutation.isPending ? (
                  <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                ) : null}
                Wake now
              </Button>
            </StatusNotice>
          ) : null}

          {service.serviceType !== "database" &&
            currentDeployment &&
            (preferredDomain || currentDeployment.hostPort) && (
              <a
                href={
                  preferredDomain
                    ? `https://${preferredDomain.domain}`
                    : `http://${serverIp || "localhost"}:${currentDeployment.hostPort}`
                }
                target="_blank"
                rel="noopener noreferrer"
                className="block font-mono text-sm text-blue-400 hover:text-blue-300 truncate mb-3"
              >
                {preferredDomain
                  ? preferredDomain.domain
                  : `${serverIp || "localhost"}:${currentDeployment.hostPort}`}
              </a>
            )}

          {service.deployType === "repo" && githubRepo && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-neutral-700 px-2.5 py-1 text-xs text-neutral-400 mb-2">
              <Github className="h-3.5 w-3.5" />
              {githubRepo}
            </span>
          )}

          {service.deployType === "image" && (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-neutral-700 px-2.5 py-1 text-xs text-neutral-400 mb-2">
              <Package className="h-3.5 w-3.5" />
              {service.imageUrl}
            </span>
          )}

          {service.deployType === "repo" && visibleDeployment.commitSha && (
            <div className="mb-2">
              {githubRepo ? (
                <a
                  href={`https://github.com/${githubRepo}/commit/${visibleDeployment.commitSha}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 font-mono text-xs text-neutral-500 hover:text-neutral-300"
                >
                  {visibleDeployment.commitSha}
                  <ExternalLink className="h-3 w-3" />
                </a>
              ) : (
                <span className="font-mono text-xs text-neutral-500">
                  {visibleDeployment.commitSha}
                </span>
              )}
              {visibleDeployment.commitMessage && (
                <p className="mt-1 text-sm text-neutral-400">
                  {visibleDeployment.commitMessage}
                </p>
              )}
            </div>
          )}

          <div className="flex items-center gap-1.5 text-xs text-neutral-500">
            <RelativeTime
              date={visibleDeployment.createdAt}
              prefix="Deployed"
            />
            {service.deployType === "repo" && (
              <>
                <span>on</span>
                <GitBranch className="h-3 w-3" />
                <span>{service.branch || "main"}</span>
              </>
            )}
          </div>
        </CardContent>
      </Card>

      <RuntimeMetricsCard runtimeServiceId={service.id} />

      {service.serviceType === "database" && currentDeployment && (
        <Card className="bg-neutral-800 border-neutral-700">
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-sm font-medium text-neutral-300">
              <Database className="h-4 w-4" />
              Database Connection
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <InternalConnectionString service={service} />
          </CardContent>
        </Card>
      )}
    </div>
  );
}
