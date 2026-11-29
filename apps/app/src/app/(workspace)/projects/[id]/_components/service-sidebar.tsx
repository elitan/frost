"use client";

import { useQuery } from "@tanstack/react-query";
import { ExternalLink, Loader2, RotateCw } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { ServiceRuntimeIndicator } from "@/components/service-runtime-indicator";
import { Button } from "@/components/ui/button";
import { useDeployService, useService } from "@/hooks/use-services";
import { orpc } from "@/lib/orpc-client";
import { FALLBACK_ICON, getServiceIcon } from "@/lib/service-logo";
import { getPreferredDomain } from "@/lib/service-url";
import {
  type CoreSidebarTab,
  ResourceSidebarCore,
} from "./resource-sidebar-core";
import { SidebarDeployments } from "./sidebar-deployments";
import { SidebarLogs } from "./sidebar-logs";
import { SidebarOverview } from "./sidebar-overview";
import { type SettingsTab, SidebarSettings } from "./sidebar-settings";

interface ServiceSidebarProps {
  projectId: string;
  serviceId: string | null;
  onClose: () => void;
  onOpenDeploymentPage?: (deploymentId: string) => void;
  initialTab?: CoreSidebarTab;
  initialSettingsTab?: SettingsTab;
}

export function ServiceSidebar({
  projectId,
  serviceId,
  onClose,
  onOpenDeploymentPage,
  initialTab,
  initialSettingsTab,
}: ServiceSidebarProps) {
  const [activeTab, setActiveTab] = useState<CoreSidebarTab>(
    initialTab ?? "overview",
  );
  const { data: service } = useService(serviceId || "", {
    refetchInterval: activeTab === "settings" ? false : 2000,
  });
  const { data: domains = [] } = useQuery({
    ...orpc.domains.listByServiceIds.queryOptions({
      input: { serviceIds: service ? [service.id] : [] },
    }),
    enabled: Boolean(service),
  });
  const { data: settings } = useQuery(orpc.settings.get.queryOptions());
  const deployService = useDeployService(
    service?.id ?? "",
    service?.environmentId ?? "",
  );

  useEffect(
    function syncInitialTab() {
      setActiveTab(initialTab ?? "overview");
    },
    [initialTab],
  );

  const preferredDomain = getPreferredDomain(domains);
  const publicHref = preferredDomain
    ? `https://${preferredDomain.domain}`
    : service?.latestDeployment?.hostPort
      ? `http://${settings?.serverIp || "localhost"}:${service.latestDeployment.hostPort}`
      : null;

  async function handleRedeploy() {
    if (!service) {
      return;
    }
    try {
      await deployService.mutateAsync();
      toast.success(`Redeploying ${service.name}`);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to redeploy service",
      );
    }
  }

  return (
    service && (
      <ResourceSidebarCore
        isOpen={!!serviceId}
        onClose={onClose}
        title={service.name}
        statusBadge={
          <ServiceRuntimeIndicator
            runtimeStatus={service.runtimeStatus}
            attentionStatus={service.attentionStatus}
          />
        }
        headerActions={
          <>
            {publicHref && service.serviceType !== "database" && (
              <Button variant="ghost" size="sm" className="h-7 px-2" asChild>
                <a href={publicHref} target="_blank" rel="noopener noreferrer">
                  <ExternalLink className="mr-1.5 h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Open</span>
                </a>
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5"
              disabled={deployService.isPending}
              onClick={function onRedeployClick() {
                void handleRedeploy();
              }}
            >
              {deployService.isPending ? (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <RotateCw className="mr-1.5 h-3.5 w-3.5" />
              )}
              Redeploy
            </Button>
          </>
        }
        resetKey={service.id}
        initialTab={initialTab}
        onActiveTabChange={(tab) => {
          if (
            tab === "overview" ||
            tab === "deployments" ||
            tab === "logs" ||
            tab === "settings"
          ) {
            setActiveTab(tab);
          }
        }}
        getContentMode={function getContentMode(tab) {
          return tab === "overview" || tab === "settings" ? "center" : "full";
        }}
        icon={
          <img
            src={getServiceIcon(service) ?? FALLBACK_ICON}
            alt=""
            className="h-4 w-4 object-contain"
          />
        }
        coreSections={{
          overview: <SidebarOverview service={service} />,
          deployments: (
            <SidebarDeployments
              service={service}
              onOpenDeploymentPage={onOpenDeploymentPage}
            />
          ),
          logs: <SidebarLogs service={service} />,
          settings: (
            <SidebarSettings
              service={service}
              projectId={projectId}
              initialTab={initialSettingsTab}
            />
          ),
        }}
      />
    )
  );
}
