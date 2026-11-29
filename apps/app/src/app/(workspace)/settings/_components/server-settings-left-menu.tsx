"use client";

import { motion } from "framer-motion";
import {
  Activity,
  ArrowLeft,
  FolderGit2,
  Globe,
  KeyRound,
  type LucideIcon,
  Package,
  Settings,
  Trash2,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { NAV_ITEMS } from "./settings-sidebar";

const SECTION_ICONS: Record<string, LucideIcon> = {
  general: Settings,
  monitoring: Activity,
  domain: Globe,
  registries: Package,
  "api-keys": KeyRound,
  github: FolderGit2,
  cleanup: Trash2,
};

export function ServerSettingsLeftMenu() {
  const pathname = usePathname();
  const activeSection = pathname.split("/").pop() || "general";

  return (
    <aside className="flex h-full w-60 shrink-0 flex-col border-r border-neutral-800 bg-neutral-950/40">
      <div className="border-b border-neutral-800 p-3">
        <Link
          href="/"
          className="flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm text-neutral-400 transition-colors hover:bg-neutral-900 hover:text-neutral-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-neutral-400"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          <span>All Projects</span>
        </Link>
      </div>

      <nav
        aria-label="Server settings"
        className="flex-1 overflow-auto px-3 py-3"
      >
        <p className="px-2.5 pb-2 text-[11px] font-medium uppercase tracking-wide text-neutral-500">
          Server Settings
        </p>
        <div className="space-y-0.5">
          {NAV_ITEMS.filter((item) => item.id !== "monitoring").map(
            function renderItem(item) {
              const isActive =
                activeSection === item.id ||
                (activeSection === "settings" && item.id === "general");
              const Icon = SECTION_ICONS[item.id] ?? Settings;
              return (
                <Link
                  key={item.id}
                  href={item.href}
                  aria-current={isActive ? "page" : undefined}
                  className="group relative flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm outline-none transition-colors hover:bg-neutral-800/40 focus-visible:ring-1 focus-visible:ring-neutral-500"
                >
                  {isActive && (
                    <motion.div
                      layoutId="server-settings-sidebar-indicator"
                      className="absolute inset-0 rounded-md bg-neutral-800"
                      transition={{
                        type: "spring",
                        bounce: 0.15,
                        duration: 0.45,
                      }}
                    />
                  )}
                  <Icon
                    className={`relative z-10 h-4 w-4 shrink-0 ${
                      isActive
                        ? "text-neutral-100"
                        : "text-neutral-500 group-hover:text-neutral-300"
                    }`}
                    aria-hidden="true"
                  />
                  <span
                    className={`relative z-10 truncate ${
                      isActive
                        ? "font-medium text-white"
                        : "text-neutral-400 group-hover:text-neutral-200"
                    }`}
                  >
                    {item.label}
                  </span>
                </Link>
              );
            },
          )}
        </div>
      </nav>
    </aside>
  );
}
