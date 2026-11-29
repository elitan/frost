"use client";

import { useParams, usePathname } from "next/navigation";
import { useRef } from "react";
import { SettingsPageHeader } from "@/app/(workspace)/settings/_components/settings-page-header";
import { useSaveShortcut } from "@/app/(workspace)/settings/_components/use-save-shortcut";
import {
  getProjectSettingsPage,
  SettingsMobileTabs,
} from "./_components/settings-sidebar";

export default function ProjectSettingsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const params = useParams();
  const projectId = params.id as string;

  const pathname = usePathname();
  const parts = pathname.split("/");
  const activeSection = parts[parts.length - 1] || "general";
  const page = getProjectSettingsPage(activeSection);
  const contentRef = useRef<HTMLDivElement>(null);
  useSaveShortcut(contentRef);

  return (
    <div ref={contentRef} className="mx-auto max-w-3xl space-y-6">
      <div className="border-b border-neutral-800 pb-3">
        <SettingsMobileTabs
          projectId={projectId}
          activeSection={activeSection}
        />
      </div>

      <SettingsPageHeader title={page.title} description={page.description} />
      {children}
    </div>
  );
}
