"use client";

import { useQuery } from "@tanstack/react-query";
import { useParams, useRouter } from "next/navigation";
import { useMemo } from "react";
import { ResourceGridSkeleton } from "@/components/skeletons";
import { Card, CardContent } from "@/components/ui/card";
import { useDatabases } from "@/hooks/use-databases";
import { useObjectStorages } from "@/hooks/use-object-storages";
import { api } from "@/lib/api";
import { orpc } from "@/lib/orpc-client";
import { getPreferredDomain } from "@/lib/service-url";
import { useCreateServiceModal } from "../../../../_components/create-service-modal-provider";
import { EnvironmentOverviewHeader } from "../../_components/environment-overview-header";
import {
  EnvironmentResourceSections,
  getEnvironmentObjectStorages,
  hasEnvironmentResources,
} from "../../_components/environment-resource-sections";

export default function EnvironmentDetailPage() {
  const params = useParams();
  const router = useRouter();
  const { openCreateServiceModal } = useCreateServiceModal();
  const projectId = params.id as string;
  const envId = params.envId as string;

  const { data: environment, isLoading: isEnvironmentLoading } = useQuery({
    ...orpc.environments.get.queryOptions({ input: { envId } }),
    enabled: envId.length > 0,
    refetchInterval: 2000,
  });

  const { data: databases = [], isLoading: isDatabasesLoading } =
    useDatabases(projectId);
  const { data: objectStorages = [], isLoading: isObjectStoragesLoading } =
    useObjectStorages(projectId);
  const { data: settings } = useQuery({
    queryKey: ["settings"],
    queryFn: function fetchSettings() {
      return api.settings.get();
    },
  });

  const services = useMemo(
    function getServices() {
      return environment?.services ?? [];
    },
    [environment?.services],
  );

  const environmentObjectStorages = useMemo(
    function getCurrentEnvironmentObjectStorages() {
      return getEnvironmentObjectStorages(objectStorages, envId);
    },
    [envId, objectStorages],
  );

  const serviceIds = useMemo(
    function getServiceIds() {
      return services.map(function getServiceId(service) {
        return service.id;
      });
    },
    [services],
  );

  const { data: allDomains = [] } = useQuery({
    ...orpc.domains.listByServiceIds.queryOptions({ input: { serviceIds } }),
    enabled: serviceIds.length > 0,
  });

  const domains = useMemo(
    function getDomains() {
      const domainMap: Record<string, string> = {};
      for (const domain of allDomains) {
        if (!domainMap[domain.serviceId]) {
          const serviceDomains = allDomains.filter(
            function byServiceId(candidate) {
              return candidate.serviceId === domain.serviceId;
            },
          );
          const preferred = getPreferredDomain(serviceDomains);
          if (preferred) {
            domainMap[domain.serviceId] = preferred.domain;
          }
        }
      }
      return domainMap;
    },
    [allDomains],
  );

  const hasResources = hasEnvironmentResources({
    services,
    databases,
    objectStorages: environmentObjectStorages,
  });
  const serverIp = settings?.serverIp ?? null;
  const isLoading =
    isEnvironmentLoading || isDatabasesLoading || isObjectStoragesLoading;

  function openDatabase(databaseId: string) {
    router.push(
      `/projects/${projectId}/environments/${envId}/databases/${databaseId}`,
    );
  }

  if (isLoading) {
    return <ResourceGridSkeleton />;
  }

  if (!environment) {
    return (
      <Card className="border-neutral-800 bg-neutral-900">
        <CardContent className="py-10 text-center text-sm text-neutral-400">
          Environment not found.
        </CardContent>
      </Card>
    );
  }

  const header = (
    <EnvironmentOverviewHeader
      projectId={projectId}
      environmentName={environment.name}
      environmentType={environment.type}
      serviceCount={services.length}
      databaseCount={databases.length}
      objectStorageCount={environmentObjectStorages.length}
      onAddResource={openCreateServiceModal}
    />
  );

  if (!hasResources) {
    return (
      <div className="space-y-6">
        {header}
        <Card className="border-neutral-800 bg-neutral-900/60">
          <CardContent className="py-12 text-center text-sm text-neutral-400">
            No services, databases, or object storage yet. Click{" "}
            <span className="font-medium text-neutral-200">Add Resource</span>{" "}
            to deploy your first workload.
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {header}

      <EnvironmentResourceSections
        projectId={projectId}
        services={services}
        databases={databases}
        objectStorages={environmentObjectStorages}
        domains={domains}
        serverIp={serverIp}
        onOpenDatabase={openDatabase}
      />
    </div>
  );
}
