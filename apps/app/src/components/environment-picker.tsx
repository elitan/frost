"use client";

import { Check, ChevronsUpDown, Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";

interface Environment {
  id: string;
  name: string;
  type: string;
}

interface EnvironmentPickerProps {
  environments: Environment[];
  currentEnvId: string;
  onSelect: (envId: string) => void;
  onCreateNew: () => void;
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

export function EnvironmentPicker({
  environments,
  currentEnvId,
  onSelect,
  onCreateNew,
}: EnvironmentPickerProps) {
  const currentEnv = environments.find(function byId(environment) {
    return environment.id === currentEnvId;
  });
  const currentName = currentEnv?.name ?? "Select environment";

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`Switch environment (current: ${currentName})`}
          className="inline-flex h-8 max-w-[112px] shrink-0 items-center gap-1.5 rounded-md border border-transparent px-2 text-sm text-neutral-200 outline-none transition-colors hover:border-neutral-800 hover:bg-neutral-900 focus-visible:ring-1 focus-visible:ring-neutral-400 data-[state=open]:border-neutral-800 data-[state=open]:bg-neutral-900 sm:max-w-[200px]"
        >
          <span
            aria-hidden="true"
            className={cn(
              "h-2 w-2 shrink-0 rounded-full",
              getEnvDotClass(currentEnv?.type ?? ""),
            )}
          />
          <span className="truncate">{currentName}</span>
          <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuLabel className="text-[11px] font-medium uppercase tracking-wide text-neutral-500">
          Environments
        </DropdownMenuLabel>
        <div className="max-h-60 overflow-auto">
          {environments.map(function renderEnvironment(environment) {
            const isSelected = environment.id === currentEnvId;
            return (
              <DropdownMenuItem
                key={environment.id}
                onSelect={function selectEnvironment() {
                  onSelect(environment.id);
                }}
                className="flex items-center justify-between gap-2"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    aria-hidden="true"
                    className={cn(
                      "h-2 w-2 shrink-0 rounded-full",
                      getEnvDotClass(environment.type),
                    )}
                  />
                  <span className="truncate">{environment.name}</span>
                </span>
                {isSelected && (
                  <Check className="h-3.5 w-3.5 shrink-0 text-neutral-200" />
                )}
              </DropdownMenuItem>
            );
          })}
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onCreateNew}>
          <Plus className="mr-2 h-4 w-4 text-neutral-400" />
          New Environment
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
