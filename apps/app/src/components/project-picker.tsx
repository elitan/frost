"use client";

import { Check, ChevronsUpDown, LayoutGrid, Plus, Search } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import type { ProjectListItem } from "@/lib/api";
import {
  getProjectResourceSummaryTone,
  type ProjectResourceSummaryTone,
} from "@/lib/project-resource-summary";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";

const HEALTH_DOT_CLASS: Record<ProjectResourceSummaryTone, string> = {
  neutral: "bg-neutral-500",
  success: "bg-emerald-400",
  warning: "bg-amber-400",
  danger: "bg-red-400",
};

interface Project {
  id: string;
  name: string;
  resourceSummary?: ProjectListItem["resourceSummary"];
}

interface ProjectPickerProps {
  projects: Project[];
  currentProjectId: string;
  currentProjectName: string;
  onSelect: (projectId: string) => void;
  onCreateNew: () => void;
}

export function ProjectPicker({
  projects,
  currentProjectId,
  currentProjectName,
  onSelect,
  onCreateNew,
}: ProjectPickerProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");

  const showSearch = projects.length > 5;

  const filteredProjects = useMemo(
    function filterProjects() {
      const query = search.trim().toLowerCase();
      if (!query) {
        return projects;
      }
      return projects.filter(function matches(project) {
        return project.name.toLowerCase().includes(query);
      });
    },
    [projects, search],
  );

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen);
    if (!nextOpen) {
      setSearch("");
    }
  }

  return (
    <DropdownMenu open={open} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`Switch project (current: ${currentProjectName})`}
          className="inline-flex h-8 min-w-0 max-w-[180px] items-center gap-2 rounded-md border border-transparent px-2 text-sm font-medium text-neutral-100 outline-none transition-colors hover:border-neutral-800 hover:bg-neutral-900 focus-visible:ring-1 focus-visible:ring-neutral-400 data-[state=open]:border-neutral-800 data-[state=open]:bg-neutral-900 sm:max-w-[220px]"
        >
          <span
            aria-hidden="true"
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded border border-neutral-700 bg-neutral-800/90 text-[10px] font-semibold text-neutral-200"
          >
            {currentProjectName.charAt(0).toUpperCase()}
          </span>
          <span className="truncate">{currentProjectName}</span>
          <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-60">
        {showSearch && (
          <div className="flex items-center gap-2 border-b border-neutral-800 px-2.5 py-1.5">
            <Search
              className="h-3.5 w-3.5 shrink-0 text-neutral-500"
              aria-hidden="true"
            />
            <input
              type="text"
              value={search}
              onKeyDown={function stopPropagation(event) {
                event.stopPropagation();
              }}
              onChange={function onSearchChange(event) {
                setSearch(event.target.value);
              }}
              placeholder="Find project…"
              className="w-full bg-transparent text-xs text-neutral-100 placeholder:text-neutral-500 focus:outline-none"
            />
          </div>
        )}
        <DropdownMenuLabel className="text-[11px] font-medium uppercase tracking-wide text-neutral-500">
          Projects
        </DropdownMenuLabel>
        <div className="max-h-60 overflow-auto">
          {filteredProjects.map(function renderProject(project) {
            const isSelected = project.id === currentProjectId;
            const summary = project.resourceSummary;
            const dotTone =
              summary && summary.totalCount > 0
                ? getProjectResourceSummaryTone(summary)
                : null;
            return (
              <DropdownMenuItem
                key={project.id}
                onSelect={function selectProject() {
                  onSelect(project.id);
                }}
                className="flex items-center justify-between gap-2"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    aria-hidden="true"
                    className={cn(
                      "flex h-5 w-5 shrink-0 items-center justify-center rounded border text-[10px] font-medium",
                      isSelected
                        ? "border-neutral-600 bg-neutral-800 text-neutral-100"
                        : "border-neutral-800 bg-neutral-900 text-neutral-400",
                    )}
                  >
                    {project.name.charAt(0).toUpperCase()}
                  </span>
                  <span className="truncate">{project.name}</span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {dotTone && (
                    <span
                      aria-hidden="true"
                      className={cn(
                        "h-1.5 w-1.5 rounded-full",
                        HEALTH_DOT_CLASS[dotTone],
                      )}
                    />
                  )}
                  {isSelected && (
                    <Check className="h-3.5 w-3.5 text-neutral-200" />
                  )}
                </span>
              </DropdownMenuItem>
            );
          })}
          {filteredProjects.length === 0 && (
            <p className="px-2 py-3 text-center text-xs text-neutral-500">
              No matching projects
            </p>
          )}
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href="/" className="flex items-center gap-2">
            <LayoutGrid className="h-4 w-4 text-neutral-400" />
            All Projects
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onCreateNew}>
          <Plus className="mr-2 h-4 w-4 text-neutral-400" />
          New Project
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
