"use client";

import { useQuery } from "@tanstack/react-query";
import { Archive, LayoutGrid, Plus, SlidersHorizontal } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { type ReactNode, type SyntheticEvent, useMemo } from "react";
import { ServiceRuntimeIndicator } from "@/components/service-runtime-indicator";
import { useDatabases } from "@/hooks/use-databases";
import { useObjectStorages } from "@/hooks/use-object-storages";
import type { Service } from "@/lib/api";
import { api } from "@/lib/api";
import {
  DATABASE_LOGO_FALLBACK,
  getDatabaseLogoUrl,
} from "@/lib/database-logo";
import { orpc } from "@/lib/orpc-client";
import { FALLBACK_ICON, getServiceIcon } from "@/lib/service-logo";
import { getPreferredDomain } from "@/lib/service-url";
import { cn } from "@/lib/utils";
import {
  getEnvironmentObjectStorages,
  hasEnvironmentResources,
} from "./environment-resource-sections";

interface ProjectLeftMenuProps {
  projectId: string;
  currentEnvId: string;
  selectedServiceId: string | null;
  selectedDatabaseId: string | null;
  selectedObjectStorageId: string | null;
  onOpenCreateService: () => void;
}

function getResourceItemClass(isActive: boolean): string {
  if (isActive) {
    return "block w-full rounded-lg border border-neutral-600 bg-neutral-800/70 px-3 py-2 text-left";
  }
  return "block w-full rounded-lg border border-transparent px-3 py-2 text-left transition-colors hover:border-neutral-800 hover:bg-neutral-900";
}

function handleImageFallback(
  event: SyntheticEvent<HTMLImageElement>,
  fallbackSrc: string,
) {
  const image = event.currentTarget;
  if (image.src === fallbackSrc) {
    return;
  }
  image.src = fallbackSrc;
}

interface ResourceListItemProps {
  href: string;
  isActive: boolean;
  icon?: ReactNode;
  iconSrc?: string;
  iconFallback?: string;
  name: string;
  subtitle: string;
  runtimeStatus?: Service["runtimeStatus"];
  attentionStatus?: Service["attentionStatus"];
}

function ResourceListItem({
  href,
  isActive,
  icon,
  iconSrc,
  iconFallback,
  name,
  subtitle,
  runtimeStatus,
  attentionStatus,
}: ResourceListItemProps) {
  return (
    <Link href={href} className={getResourceItemClass(isActive)}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-neutral-800 text-neutral-400">
            {icon ? (
              icon
            ) : iconSrc && iconFallback ? (
              <img
                src={iconSrc}
                alt=""
                className="h-4 w-4 object-contain"
                onError={function onIconError(event) {
                  handleImageFallback(event, iconFallback);
                }}
              />
            ) : null}
          </span>
          <span className="truncate text-sm text-neutral-100">{name}</span>
        </div>
        {runtimeStatus ? (
          <ServiceRuntimeIndicator
            runtimeStatus={runtimeStatus}
            attentionStatus={attentionStatus}
            className="shrink-0"
          />
        ) : null}
      </div>
      <p className="mt-1 truncate text-xs text-neutral-500">{subtitle}</p>
    </Link>
  );
}

export function ProjectLeftMenu({
  projectId,
  currentEnvId,
  selectedServiceId,
  selectedDatabaseId,
  selectedObjectStorageId,
  onOpenCreateService,
}: ProjectLeftMenuProps) {
  const pathname = usePathname();
  const { data: databases = [] } = useDatabases(projectId);
  const { data: objectStorages = [] } = useObjectStorages(projectId);
  const { data: settings } = useQuery({
    queryKey: ["settings"],
    queryFn: function fetchSettings() {
      return api.settings.get();
    },
  });
  const { data: environment, isPending: isEnvironmentPending } = useQuery({
    ...orpc.environments.get.queryOptions({ input: { envId: currentEnvId } }),
    enabled: currentEnvId.length > 0,
    refetchInterval: 2000,
  });

  const services = useMemo(
    function getServices() {
      return environment?.services || [];
    },
    [environment?.services],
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

  const environmentObjectStorages = useMemo(
    function getCurrentEnvironmentObjectStorages() {
      return getEnvironmentObjectStorages(objectStorages, currentEnvId);
    },
    [currentEnvId, objectStorages],
  );

  const hasResources = hasEnvironmentResources({
    services,
    databases,
    objectStorages: environmentObjectStorages,
  });
  const serverIp = settings?.serverIp ?? null;
  const projectStartHref = `/projects/${projectId}`;
  const environmentStartHref = currentEnvId
    ? `/projects/${projectId}/environments/${currentEnvId}`
    : projectStartHref;
  const projectSettingsHref = `/projects/${projectId}/settings`;

  const isProjectSettings = pathname.startsWith(projectSettingsHref);
  const hasSelectedResource =
    selectedServiceId !== null ||
    selectedDatabaseId !== null ||
    selectedObjectStorageId !== null;
  const isOverviewActive = !isProjectSettings && !hasSelectedResource;

  return (
    <aside className="flex h-full w-64 shrink-0 flex-col border-r border-neutral-800 bg-neutral-950/40">
      <nav
        aria-label="Project navigation"
        className="space-y-0.5 border-b border-neutral-800 p-3"
      >
        <Link
          href={environmentStartHref}
          aria-current={isOverviewActive ? "page" : undefined}
          className={cn(
            "flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-neutral-400",
            isOverviewActive
              ? "bg-neutral-800/80 font-medium text-neutral-100"
              : "text-neutral-400 hover:bg-neutral-900 hover:text-neutral-100",
          )}
        >
          <LayoutGrid className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Overview</span>
        </Link>
        <Link
          href={projectSettingsHref}
          aria-current={isProjectSettings ? "page" : undefined}
          className={cn(
            "flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-neutral-400",
            isProjectSettings
              ? "bg-neutral-800/80 font-medium text-neutral-100"
              : "text-neutral-400 hover:bg-neutral-900 hover:text-neutral-100",
          )}
        >
          <SlidersHorizontal className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Project Settings</span>
        </Link>
      </nav>

      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex-1 space-y-3 overflow-auto px-3 py-3">
          <div className="flex items-center justify-between px-1">
            <p className="text-[11px] font-medium uppercase tracking-wide text-neutral-500">
              Resources
            </p>
            <button
              type="button"
              onClick={onOpenCreateService}
              disabled={!currentEnvId}
              className="inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-neutral-400 transition-colors hover:bg-neutral-800 hover:text-neutral-100 disabled:cursor-not-allowed disabled:text-neutral-700"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Add
            </button>
          </div>

          {hasResources && (
            <div className="space-y-4">
              {services.length > 0 && (
                <div className="space-y-1">
                  <p className="px-1 text-[10px] font-medium uppercase tracking-wider text-neutral-600">
                    Services
                  </p>
                  {services.map(function renderService(service) {
                    const serviceIcon =
                      getServiceIcon(service) ?? FALLBACK_ICON;
                    const url =
                      domains[service.id] ||
                      (service.latestDeployment?.hostPort
                        ? `${serverIp || "localhost"}:${service.latestDeployment.hostPort}`
                        : null);
                    const href = currentEnvId
                      ? `/projects/${projectId}/environments/${currentEnvId}/services/${service.id}`
                      : `/projects/${projectId}`;
                    return (
                      <ResourceListItem
                        key={service.id}
                        href={href}
                        isActive={selectedServiceId === service.id}
                        iconSrc={serviceIcon}
                        iconFallback={FALLBACK_ICON}
                        name={service.name}
                        subtitle={url ?? "No public URL"}
                        runtimeStatus={service.runtimeStatus}
                        attentionStatus={service.attentionStatus}
                      />
                    );
                  })}
                </div>
              )}

              {databases.length > 0 && (
                <div className="space-y-1">
                  <p className="px-1 text-[10px] font-medium uppercase tracking-wider text-neutral-600">
                    Databases
                  </p>
                  {databases.map(function renderDatabase(database) {
                    const href = currentEnvId
                      ? `/projects/${projectId}/environments/${currentEnvId}/databases/${database.id}`
                      : `/projects/${projectId}`;
                    return (
                      <ResourceListItem
                        key={database.id}
                        href={href}
                        isActive={selectedDatabaseId === database.id}
                        iconSrc={getDatabaseLogoUrl(database.engine)}
                        iconFallback={DATABASE_LOGO_FALLBACK}
                        name={database.name}
                        subtitle={`${database.engine} · manual`}
                        runtimeStatus={database.runtimeStatus}
                        attentionStatus={database.attentionStatus}
                      />
                    );
                  })}
                </div>
              )}

              {environmentObjectStorages.length > 0 && (
                <div className="space-y-1">
                  <p className="px-1 text-[10px] font-medium uppercase tracking-wider text-neutral-600">
                    Storage
                  </p>
                  {environmentObjectStorages.map(
                    function renderObjectStorage(objectStorage) {
                      const href = currentEnvId
                        ? `/projects/${projectId}/environments/${currentEnvId}/object-storages/${objectStorage.id}`
                        : `/projects/${projectId}`;
                      return (
                        <ResourceListItem
                          key={objectStorage.id}
                          href={href}
                          isActive={
                            selectedObjectStorageId === objectStorage.id
                          }
                          icon={<Archive className="h-4 w-4" />}
                          name={objectStorage.name}
                          subtitle={objectStorage.endpoint ?? "S3 API"}
                          runtimeStatus={objectStorage.runtimeStatus}
                          attentionStatus={objectStorage.attentionStatus}
                        />
                      );
                    },
                  )}
                </div>
              )}
            </div>
          )}

          {!hasResources && currentEnvId && isEnvironmentPending && (
            <div className="space-y-2 px-1" aria-hidden="true">
              <div className="h-9 rounded-md bg-neutral-900 motion-safe:animate-pulse" />
              <div className="h-9 rounded-md bg-neutral-900 motion-safe:animate-pulse" />
            </div>
          )}

          {!hasResources && !(currentEnvId && isEnvironmentPending) && (
            <div className="rounded-lg border border-neutral-800 bg-neutral-900/60 p-3 text-xs text-neutral-400">
              No resources yet.
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}
