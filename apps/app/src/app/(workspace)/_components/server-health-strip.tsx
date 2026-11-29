"use client";

import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  ArrowUpCircle,
  Cpu,
  HardDrive,
  MemoryStick,
} from "lucide-react";
import Link from "next/link";
import { useMonitoringStats } from "@/hooks/use-monitoring";
import { orpc } from "@/lib/orpc-client";
import { cn } from "@/lib/utils";

function getBarColor(percent: number): string {
  if (percent >= 85) {
    return "bg-red-400";
  }
  if (percent >= 65) {
    return "bg-amber-400";
  }
  return "bg-emerald-400";
}

interface MetricPillProps {
  label: string;
  percent: number | null;
  icon: React.ReactNode;
}

function MetricPill({ label, percent, icon }: MetricPillProps) {
  const clamped =
    percent === null ? 0 : Math.min(100, Math.max(0, Math.round(percent)));
  return (
    <div className="flex items-center gap-2 text-xs text-neutral-400">
      <span className="text-neutral-500" aria-hidden="true">
        {icon}
      </span>
      <span className="hidden sm:inline">{label}</span>
      <div className="h-1.5 w-14 overflow-hidden rounded-full bg-neutral-800">
        {percent !== null && (
          <div
            className={cn(
              "h-full rounded-full transition-all duration-300",
              getBarColor(clamped),
            )}
            style={{ width: `${clamped}%` }}
          />
        )}
      </div>
      <span className="w-8 text-right font-mono text-[11px] tabular-nums text-neutral-300">
        {percent === null ? "—" : `${clamped}%`}
      </span>
    </div>
  );
}

export function ServerHealthStrip() {
  const { data: snapshot } = useMonitoringStats();
  const { data: updateStatus } = useQuery({
    ...orpc.updates.get.queryOptions(),
    staleTime: 5 * 60 * 1000,
  });

  const system = snapshot?.system;

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-neutral-800/90 bg-neutral-900/60 px-4 py-2.5">
      <Link
        href="/settings/monitoring"
        className="group flex flex-wrap items-center gap-4 sm:gap-5 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-neutral-400 rounded-md"
      >
        <span className="inline-flex items-center gap-2 text-xs font-medium text-neutral-300 transition-colors group-hover:text-white">
          <span
            aria-hidden="true"
            className="h-2 w-2 rounded-full bg-emerald-400"
          />
          <Activity
            className="h-3.5 w-3.5 text-neutral-500"
            aria-hidden="true"
          />
          Server
        </span>
        <div className="flex flex-wrap items-center gap-4">
          <MetricPill
            label="CPU"
            percent={system ? system.cpuPercent : null}
            icon={<Cpu className="h-3.5 w-3.5" />}
          />
          <MetricPill
            label="RAM"
            percent={system ? system.memoryPercent : null}
            icon={<MemoryStick className="h-3.5 w-3.5" />}
          />
          <MetricPill
            label="Disk"
            percent={system ? system.diskPercent : null}
            icon={<HardDrive className="h-3.5 w-3.5" />}
          />
        </div>
      </Link>

      <div className="flex items-center gap-2">
        {updateStatus?.updateAvailable && updateStatus.latestVersion ? (
          <Link
            href="/settings"
            className="inline-flex items-center gap-1.5 rounded-full border border-blue-500/30 bg-blue-500/10 px-2.5 py-0.5 text-xs font-medium text-blue-300 transition-colors hover:bg-blue-500/20"
          >
            <ArrowUpCircle className="h-3.5 w-3.5" aria-hidden="true" />
            Update v{updateStatus.latestVersion}
          </Link>
        ) : updateStatus?.currentVersion ? (
          <Link
            href="/settings"
            className="text-xs font-mono text-neutral-500 transition-colors hover:text-neutral-300"
          >
            v{updateStatus.currentVersion}
          </Link>
        ) : null}
      </div>
    </div>
  );
}
