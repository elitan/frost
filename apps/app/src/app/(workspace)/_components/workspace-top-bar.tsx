"use client";

import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  BookOpen,
  LogOut,
  MoreHorizontal,
  Settings,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { toast } from "sonner";
import { BrandLockup } from "@/components/brand-lockup";
import { CommandPaletteTrigger } from "@/components/command-palette";
import { EnvironmentPicker } from "@/components/environment-picker";
import { MobileNavTrigger } from "@/components/mobile-nav";
import { ProjectPicker } from "@/components/project-picker";
import { SkeletonBlock } from "@/components/skeletons";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useProjects } from "@/hooks/use-projects";
import { orpc } from "@/lib/orpc-client";
import { cn } from "@/lib/utils";

interface EnvironmentItem {
  id: string;
  name: string;
  type: string;
}

interface WorkspaceTopBarProps {
  hasSidebar: boolean;
  isProjectPage: boolean;
  projectId: string;
  projectName: string | null;
  environments: EnvironmentItem[];
  currentEnvId: string;
  isEnvironmentsLoading: boolean;
  onOpenCreateEnvironment: () => void;
}

function BreadcrumbSlash() {
  return (
    <span
      aria-hidden="true"
      className="select-none text-sm font-light text-neutral-700"
    >
      /
    </span>
  );
}

export function WorkspaceTopBar({
  hasSidebar,
  isProjectPage,
  projectId,
  projectName,
  environments,
  currentEnvId,
  isEnvironmentsLoading,
  onOpenCreateEnvironment,
}: WorkspaceTopBarProps) {
  const pathname = usePathname();
  const router = useRouter();
  const { data: projects = [] } = useProjects();
  const { data: updateStatus } = useQuery({
    ...orpc.updates.get.queryOptions(),
    staleTime: 5 * 60 * 1000,
  });
  const hasUpdate = Boolean(updateStatus?.updateAvailable);

  const isMonitoring = pathname === "/settings/monitoring";
  const isServerSettings =
    pathname === "/settings" ||
    (pathname.startsWith("/settings/") && !isMonitoring);
  const isProjectsRoot = pathname === "/" || pathname === "/projects/new";

  async function handleLogout() {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
      router.push("/login");
      router.refresh();
    } catch {
      toast.error("Failed to log out");
    }
  }

  function handleProjectChange(nextProjectId: string) {
    const settingsSuffix = pathname.match(/^\/projects\/[^/]+(\/settings.*)$/);
    if (settingsSuffix) {
      router.push(`/projects/${nextProjectId}${settingsSuffix[1]}`);
      return;
    }
    router.push(`/projects/${nextProjectId}`);
  }

  function handleEnvironmentChange(nextEnvId: string) {
    router.push(`/projects/${projectId}/environments/${nextEnvId}`);
  }

  return (
    <header className="flex h-13 shrink-0 items-center justify-between gap-2 border-b border-neutral-800 bg-neutral-950/90 px-3 backdrop-blur-sm sm:px-4">
      <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
        {hasSidebar && <MobileNavTrigger />}

        <Link
          href="/"
          title="All Projects"
          className={cn(
            "h-8 shrink-0 items-center rounded-md px-1.5 text-neutral-100 transition-colors hover:bg-neutral-900 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-neutral-400",
            isProjectPage ? "hidden sm:inline-flex" : "inline-flex",
          )}
        >
          <BrandLockup
            textClassName={isProjectPage ? "hidden sm:inline" : undefined}
          />
        </Link>

        {isProjectPage ? (
          <nav
            aria-label="Project context"
            className="flex min-w-0 items-center gap-1 sm:gap-1.5"
          >
            <span className="hidden sm:inline">
              <BreadcrumbSlash />
            </span>
            {projectName ? (
              <ProjectPicker
                projects={projects}
                currentProjectId={projectId}
                currentProjectName={projectName}
                onSelect={handleProjectChange}
                onCreateNew={function createProject() {
                  router.push("/projects/new");
                }}
              />
            ) : (
              <SkeletonBlock className="mx-2 h-4 w-24" />
            )}

            <BreadcrumbSlash />
            {isEnvironmentsLoading ? (
              <SkeletonBlock className="mx-2 h-4 w-20" />
            ) : environments.length > 0 ? (
              <EnvironmentPicker
                environments={environments}
                currentEnvId={currentEnvId}
                onSelect={handleEnvironmentChange}
                onCreateNew={onOpenCreateEnvironment}
              />
            ) : (
              <span className="px-2 text-sm text-neutral-500">
                No environment
              </span>
            )}
          </nav>
        ) : (
          <nav
            aria-label="Server navigation"
            className="hidden items-center gap-1 pl-2 md:flex"
          >
            <span aria-hidden="true" className="mr-2 h-4 w-px bg-neutral-800" />
            <Link
              href="/"
              aria-current={isProjectsRoot ? "page" : undefined}
              className={cn(
                "rounded-md px-2.5 py-1.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-neutral-400",
                isProjectsRoot
                  ? "bg-neutral-800/80 font-medium text-neutral-100"
                  : "text-neutral-400 hover:bg-neutral-900 hover:text-neutral-100",
              )}
            >
              Projects
            </Link>
            <Link
              href="/settings/monitoring"
              aria-current={isMonitoring ? "page" : undefined}
              className={cn(
                "rounded-md px-2.5 py-1.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-neutral-400",
                isMonitoring
                  ? "bg-neutral-800/80 font-medium text-neutral-100"
                  : "text-neutral-400 hover:bg-neutral-900 hover:text-neutral-100",
              )}
            >
              Monitoring
            </Link>
            <Link
              href="/settings"
              aria-current={isServerSettings ? "page" : undefined}
              className={cn(
                "relative inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-neutral-400",
                isServerSettings
                  ? "bg-neutral-800/80 font-medium text-neutral-100"
                  : "text-neutral-400 hover:bg-neutral-900 hover:text-neutral-100",
              )}
            >
              Server Settings
              {hasUpdate && (
                <>
                  <span
                    aria-hidden="true"
                    className="h-1.5 w-1.5 rounded-full bg-blue-400"
                  />
                  <span className="sr-only">(update available)</span>
                </>
              )}
            </Link>
          </nav>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
        <CommandPaletteTrigger className="hidden w-48 md:flex lg:w-56" />
        <CommandPaletteTrigger compact className="md:hidden" />

        {isProjectPage && (
          <div className="hidden items-center gap-1 sm:flex">
            <Link
              href="/settings/monitoring"
              title="Server Monitoring"
              aria-label="Server Monitoring"
              className="inline-flex h-8 w-8 items-center justify-center rounded-md text-neutral-400 transition-colors hover:bg-neutral-900 hover:text-neutral-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-neutral-400"
            >
              <Activity className="h-4 w-4" aria-hidden="true" />
            </Link>
            <Link
              href="/settings"
              title={
                hasUpdate
                  ? "Server Settings (Update available)"
                  : "Server Settings"
              }
              aria-label={
                hasUpdate
                  ? "Server Settings (Update available)"
                  : "Server Settings"
              }
              className="relative inline-flex h-8 w-8 items-center justify-center rounded-md text-neutral-400 transition-colors hover:bg-neutral-900 hover:text-neutral-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-neutral-400"
            >
              <Settings className="h-4 w-4" aria-hidden="true" />
              {hasUpdate && (
                <span
                  aria-hidden="true"
                  className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-blue-400"
                />
              )}
            </Link>
          </div>
        )}

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Server menu"
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-transparent text-neutral-400 transition-colors hover:border-neutral-800 hover:bg-neutral-900 hover:text-neutral-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-neutral-400 data-[state=open]:border-neutral-800 data-[state=open]:bg-neutral-900 data-[state=open]:text-neutral-100"
            >
              <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuLabel className="text-[11px] font-medium uppercase tracking-wide text-neutral-500">
              Frost Server
            </DropdownMenuLabel>
            <DropdownMenuItem asChild>
              <Link
                href="/settings/monitoring"
                className="flex items-center gap-2"
              >
                <Activity className="h-4 w-4 text-neutral-400" />
                Monitoring
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <Link href="/settings" className="flex items-center gap-2">
                <Settings className="h-4 w-4 text-neutral-400" />
                Server Settings
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <Link href="/docs" className="flex items-center gap-2">
                <BookOpen className="h-4 w-4 text-neutral-400" />
                Docs
              </Link>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="text-red-300 focus:bg-red-500/20 focus:text-red-200"
              onSelect={function onSelectLogout() {
                void handleLogout();
              }}
            >
              <LogOut className="mr-2 h-4 w-4" />
              Log Out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}
