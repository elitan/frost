"use client";

import {
  Archive,
  ChevronRight,
  Database,
  ExternalLink,
  GitBranch,
  Github,
  Globe,
  Loader2,
  MoreHorizontal,
  RotateCw,
  Settings,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { RelativeTime } from "@/components/relative-time";
import { ServiceRuntimeIndicator } from "@/components/service-runtime-indicator";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useDeployProject } from "@/hooks/use-projects";
import type { ProjectLatestDeployment, ProjectListItem } from "@/lib/api";
import { isInProgressDeploymentStatus } from "@/lib/deployment-statuses";
import {
  formatProjectResourceBreakdown,
  getProjectResourceSummaryTone,
  type ProjectResourceSummaryTone,
} from "@/lib/project-resource-summary";
import { FALLBACK_ICON, getServiceIcon } from "@/lib/service-logo";
import { cn } from "@/lib/utils";
import { ProjectAvatar } from "./project-avatar";

const MAX_VISIBLE_SERVICES = 3;

const HEALTH_PILL_STYLES: Record<
  ProjectResourceSummaryTone,
  { badge: string; dot: string }
> = {
  neutral: {
    badge: "border-neutral-700/80 bg-neutral-800/70 text-neutral-400",
    dot: "bg-neutral-400",
  },
  success: {
    badge: "border-emerald-500/20 bg-emerald-500/10 text-emerald-400",
    dot: "bg-emerald-400",
  },
  warning: {
    badge: "border-amber-500/20 bg-amber-500/10 text-amber-400",
    dot: "bg-amber-400",
  },
  danger: {
    badge: "border-red-500/20 bg-red-500/10 text-red-400",
    dot: "bg-red-400",
  },
};

function extractRepoPath(url: string): string | null {
  const match = url.match(/github\.com[/:]([\w.-]+\/[\w.-]+)/);
  if (match) return match[1].replace(/\.git$/, "");
  return null;
}

function getExternalHref(runningUrl: string): string {
  if (/^https?:\/\//i.test(runningUrl)) {
    return runningUrl;
  }
  return `http://${runningUrl}`;
}

function getDeploymentActivityMeta(status: string): {
  label: string;
  className?: string;
} {
  if (isInProgressDeploymentStatus(status)) {
    return { label: "Deploying", className: "text-blue-400" };
  }
  switch (status) {
    case "running":
      return { label: "Deployed" };
    case "stopped":
      return { label: "Stopped" };
    case "failed":
      return { label: "Deploy failed", className: "text-red-400/90" };
    default:
      return { label: "Updated" };
  }
}

interface ProjectCardProps {
  id: string;
  name: string;
  createdAt: number;
  runningUrl?: string | null;
  repoUrl?: string | null;
  latestDeployment?: ProjectLatestDeployment | null;
  resourceSummary: ProjectListItem["resourceSummary"];
  services: ProjectListItem["services"];
}

export function ProjectCard({
  id,
  name,
  createdAt,
  runningUrl,
  repoUrl,
  latestDeployment,
  resourceSummary,
  services,
}: ProjectCardProps) {
  const router = useRouter();
  const deployProject = useDeployProject(id);
  const repoPath = repoUrl ? extractRepoPath(repoUrl) : null;
  const healthTone = getProjectResourceSummaryTone(resourceSummary);
  const healthStyle = HEALTH_PILL_STYLES[healthTone];
  const visibleServices = services.slice(0, MAX_VISIBLE_SERVICES);
  const remainingServicesCount = Math.max(
    0,
    services.length - visibleServices.length,
  );
  const activityMeta = latestDeployment
    ? getDeploymentActivityMeta(latestDeployment.status)
    : null;
  const externalHref = runningUrl ? getExternalHref(runningUrl) : null;

  async function handleRedeploy() {
    try {
      await deployProject.mutateAsync();
      toast.success(`Redeploying ${name}`);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to redeploy project",
      );
    }
  }

  return (
    <article className="group relative flex h-full flex-col rounded-xl border border-neutral-800/90 bg-neutral-900/90 transition-colors duration-150 hover:border-neutral-700 hover:bg-neutral-900 focus-within:border-neutral-600 has-[a[data-card-link]:focus-visible]:ring-1 has-[a[data-card-link]:focus-visible]:ring-neutral-400">
      <div className="flex items-center justify-between gap-3 px-4 pt-4">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <ProjectAvatar name={name} />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-[15px] font-semibold leading-snug tracking-tight text-neutral-100 transition-colors group-hover:text-white">
              <Link
                href={`/projects/${id}`}
                data-card-link=""
                className="outline-none after:absolute after:inset-0"
              >
                {name}
              </Link>
            </h2>
            {runningUrl && externalHref ? (
              <a
                href={externalHref}
                target="_blank"
                rel="noopener noreferrer"
                className="relative z-10 mt-0.5 inline-flex max-w-full items-center gap-1 text-xs text-neutral-400 transition-colors hover:text-neutral-200 focus-visible:rounded focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-neutral-400"
              >
                <Globe className="h-3 w-3 shrink-0 text-neutral-500" />
                <span className="truncate">{runningUrl}</span>
                <ExternalLink className="h-2.5 w-2.5 shrink-0 opacity-0 transition-opacity group-hover:opacity-100" />
              </a>
            ) : (
              <p className="mt-0.5 truncate text-xs text-neutral-500">
                {resourceSummary.totalCount > 0
                  ? formatProjectResourceBreakdown(resourceSummary)
                  : "No resources yet"}
              </p>
            )}
          </div>
        </div>

        <div className="relative z-10 flex shrink-0 items-center gap-1.5">
          {resourceSummary.totalCount > 0 && (
            <span
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium tabular-nums",
                healthStyle.badge,
              )}
            >
              <span
                aria-hidden="true"
                className={cn("h-1.5 w-1.5 rounded-full", healthStyle.dot)}
              />
              {resourceSummary.onlineCount}/{resourceSummary.totalCount} online
            </span>
          )}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={`Actions for ${name}`}
                className="inline-flex h-7 w-7 items-center justify-center rounded-md text-neutral-500 transition-colors hover:bg-neutral-800 hover:text-neutral-200 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-neutral-400"
              >
                {deployProject.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <MoreHorizontal className="h-4 w-4" />
                )}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              <DropdownMenuItem
                onSelect={function openProject() {
                  router.push(`/projects/${id}`);
                }}
              >
                <ChevronRight className="mr-2 h-3.5 w-3.5 text-neutral-400" />
                Open project
              </DropdownMenuItem>
              {externalHref && (
                <DropdownMenuItem asChild>
                  <a
                    href={externalHref}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <ExternalLink className="mr-2 h-3.5 w-3.5 text-neutral-400" />
                    Open live URL
                  </a>
                </DropdownMenuItem>
              )}
              {services.length > 0 && (
                <DropdownMenuItem
                  disabled={deployProject.isPending}
                  onSelect={function onRedeploy() {
                    void handleRedeploy();
                  }}
                >
                  <RotateCw className="mr-2 h-3.5 w-3.5 text-neutral-400" />
                  Redeploy all
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={function openSettings() {
                  router.push(`/projects/${id}/settings`);
                }}
              >
                <Settings className="mr-2 h-3.5 w-3.5 text-neutral-400" />
                Project settings
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <div className="flex flex-1 flex-col gap-2.5 px-4 py-3.5">
        {resourceSummary.totalCount > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {visibleServices.map(function renderService(service) {
              const serviceIcon = getServiceIcon(service) ?? FALLBACK_ICON;
              return (
                <span
                  key={service.id}
                  title={`${service.name} · ${service.runtimeStatus}`}
                  className="inline-flex max-w-[168px] items-center gap-1.5 rounded-md border border-neutral-800/90 bg-neutral-950/60 px-2 py-1 text-xs text-neutral-300 transition-colors group-hover:border-neutral-700/80"
                >
                  <img
                    src={serviceIcon}
                    alt=""
                    className="h-3.5 w-3.5 shrink-0 object-contain"
                  />
                  <span className="truncate">{service.name}</span>
                  <ServiceRuntimeIndicator
                    runtimeStatus={service.runtimeStatus}
                    showAttention={false}
                    className="ml-0.5 shrink-0"
                  />
                </span>
              );
            })}

            {remainingServicesCount > 0 && (
              <span className="inline-flex items-center rounded-md border border-neutral-800/80 bg-neutral-950/40 px-2 py-1 text-xs text-neutral-400 tabular-nums">
                +{remainingServicesCount} more
              </span>
            )}

            {resourceSummary.databaseCount > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-neutral-800/90 bg-neutral-950/60 px-2 py-1 text-xs text-neutral-400">
                <Database className="h-3 w-3 shrink-0 text-neutral-500" />
                {resourceSummary.databaseCount}{" "}
                {resourceSummary.databaseCount === 1 ? "database" : "databases"}
              </span>
            )}

            {resourceSummary.objectStorageCount > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-neutral-800/90 bg-neutral-950/60 px-2 py-1 text-xs text-neutral-400">
                <Archive className="h-3 w-3 shrink-0 text-neutral-500" />
                {resourceSummary.objectStorageCount}{" "}
                {resourceSummary.objectStorageCount === 1
                  ? "storage"
                  : "storages"}
              </span>
            )}

            {resourceSummary.sleepingCount > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-violet-500/20 bg-violet-500/10 px-2 py-1 text-xs text-violet-300 tabular-nums">
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 rounded-full bg-violet-400"
                />
                {resourceSummary.sleepingCount} sleeping
              </span>
            )}

            {resourceSummary.attentionCount > 0 && (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/20 bg-amber-500/10 px-2 py-1 text-xs text-amber-300 tabular-nums">
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 rounded-full bg-amber-400"
                />
                {resourceSummary.attentionCount} attention
              </span>
            )}
          </div>
        ) : (
          <p className="text-xs text-neutral-500">
            Add a service, database, or storage bucket to get started.
          </p>
        )}

        {(repoPath || latestDeployment?.commitMessage) && (
          <div className="space-y-1.5">
            {repoPath && (
              <div className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-neutral-800 bg-neutral-950/60 px-2 py-0.5 text-[11px] text-neutral-400">
                <Github className="h-3 w-3 shrink-0 text-neutral-500" />
                <span className="truncate">{repoPath}</span>
              </div>
            )}
            {latestDeployment?.commitMessage && (
              <p className="truncate text-xs text-neutral-400">
                {latestDeployment.commitMessage}
              </p>
            )}
          </div>
        )}
      </div>

      <div className="mt-auto flex items-center justify-between gap-3 rounded-b-xl border-t border-neutral-800/70 bg-neutral-950/35 px-4 py-2.5 text-xs text-neutral-500">
        <div className="flex min-w-0 items-center gap-1.5">
          {latestDeployment && activityMeta ? (
            <>
              <span className={cn("shrink-0", activityMeta.className)}>
                {activityMeta.label}
              </span>
              <RelativeTime
                date={latestDeployment.createdAt}
                className={cn("shrink-0", activityMeta.className)}
              />
              {latestDeployment.branch && (
                <>
                  <span aria-hidden="true" className="text-neutral-700">
                    ·
                  </span>
                  <span className="inline-flex min-w-0 max-w-[130px] items-center gap-1 text-neutral-400">
                    <GitBranch className="h-3 w-3 shrink-0 text-neutral-500" />
                    <span className="truncate">{latestDeployment.branch}</span>
                  </span>
                </>
              )}
            </>
          ) : (
            <RelativeTime date={createdAt} prefix="Created" />
          )}
        </div>

        <ChevronRight
          aria-hidden="true"
          className="h-3.5 w-3.5 shrink-0 text-neutral-600 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-neutral-300"
        />
      </div>
    </article>
  );
}
