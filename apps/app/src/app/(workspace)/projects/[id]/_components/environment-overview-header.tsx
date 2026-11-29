"use client";

import { Loader2, Plus, RotateCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useDeployProject } from "@/hooks/use-projects";
import { cn } from "@/lib/utils";

interface EnvironmentOverviewHeaderProps {
  projectId: string;
  environmentName: string;
  environmentType: string;
  serviceCount: number;
  databaseCount: number;
  objectStorageCount: number;
  onAddResource: () => void;
}

function getEnvDotClass(type: string): string {
  if (type === "production") {
    return "bg-emerald-400";
  }
  if (type === "pr") {
    return "bg-sky-400";
  }
  return "bg-neutral-400";
}

function formatSummary(
  services: number,
  databases: number,
  storages: number,
): string {
  const parts: string[] = [];
  if (services > 0) {
    parts.push(`${services} ${services === 1 ? "service" : "services"}`);
  }
  if (databases > 0) {
    parts.push(`${databases} ${databases === 1 ? "database" : "databases"}`);
  }
  if (storages > 0) {
    parts.push(`${storages} ${storages === 1 ? "storage" : "storages"}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "No resources yet";
}

export function EnvironmentOverviewHeader({
  projectId,
  environmentName,
  environmentType,
  serviceCount,
  databaseCount,
  objectStorageCount,
  onAddResource,
}: EnvironmentOverviewHeaderProps) {
  const deployProject = useDeployProject(projectId);

  async function handleDeployAll() {
    try {
      await deployProject.mutateAsync();
      toast.success("Deploying all services");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to deploy services",
      );
    }
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-800/80 pb-4">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className={cn(
              "h-2 w-2 shrink-0 rounded-full",
              getEnvDotClass(environmentType),
            )}
          />
          <h1 className="truncate text-lg font-semibold tracking-tight text-neutral-100">
            {environmentName}
          </h1>
        </div>
        <p className="mt-0.5 text-xs text-neutral-500">
          {formatSummary(serviceCount, databaseCount, objectStorageCount)}
        </p>
      </div>

      <div className="flex items-center gap-2">
        {serviceCount > 0 && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={deployProject.isPending}
            onClick={function onDeployAllClick() {
              void handleDeployAll();
            }}
          >
            {deployProject.isPending ? (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
            ) : (
              <RotateCw className="mr-1.5 h-3.5 w-3.5" />
            )}
            Deploy all
          </Button>
        )}
        <Button type="button" size="sm" onClick={onAddResource}>
          <Plus className="mr-1.5 h-3.5 w-3.5" />
          Add Resource
        </Button>
      </div>
    </div>
  );
}
