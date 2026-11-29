"use client";

import { useParams, useRouter } from "next/navigation";
import { ServiceSidebar } from "../../../../../../_components/service-sidebar";
import { isSettingsTab } from "../../../../../../_components/sidebar-settings";

export default function ServiceSettingsSectionPage() {
  const params = useParams();
  const router = useRouter();
  const projectId = params.id as string;
  const envId = params.envId as string;
  const serviceId = params.serviceId as string;
  const rawSection =
    typeof params.section === "string" ? params.section : undefined;
  const initialSettingsTab =
    rawSection && isSettingsTab(rawSection) ? rawSection : undefined;

  return (
    <div className="h-full min-h-0 overflow-hidden">
      <ServiceSidebar
        projectId={projectId}
        serviceId={serviceId}
        initialTab="settings"
        initialSettingsTab={initialSettingsTab}
        onClose={function onClose() {
          router.push(`/projects/${projectId}/environments/${envId}`);
        }}
        onOpenDeploymentPage={function onOpenDeploymentPage(
          deploymentId: string,
        ) {
          router.push(
            `/projects/${projectId}/environments/${envId}/services/${serviceId}/deployments/${deploymentId}`,
          );
        }}
      />
    </div>
  );
}
