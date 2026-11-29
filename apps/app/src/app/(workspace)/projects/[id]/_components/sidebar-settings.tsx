"use client";

import { useQuery } from "@tanstack/react-query";
import { motion } from "framer-motion";
import { Loader2 } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { EnvVarEditor } from "@/components/env-var-editor";
import { SettingCard } from "@/components/setting-card";
import { Button } from "@/components/ui/button";
import { useProject } from "@/hooks/use-projects";
import { useDeployService, useUpdateService } from "@/hooks/use-services";
import type { EnvVar, Service } from "@/lib/api";
import { orpc } from "@/lib/orpc-client";
import { DomainsSection } from "../services/[serviceId]/_components/domains-section";
import { BuildConfigCard } from "../services/[serviceId]/settings/_components/build-config-card";
import { ContainerPortCard } from "../services/[serviceId]/settings/_components/container-port-card";
import { CpuLimitCard } from "../services/[serviceId]/settings/_components/cpu-limit-card";
import { DangerZoneCard } from "../services/[serviceId]/settings/_components/danger-zone-card";
import { DrainTimeoutCard } from "../services/[serviceId]/settings/_components/drain-timeout-card";
import { HealthCheckCard } from "../services/[serviceId]/settings/_components/health-check-card";
import { HostnameCard } from "../services/[serviceId]/settings/_components/hostname-card";
import { ImageConfigCard } from "../services/[serviceId]/settings/_components/image-config-card";
import { MemoryLimitCard } from "../services/[serviceId]/settings/_components/memory-limit-card";
import { PublicTcpPortsCard } from "../services/[serviceId]/settings/_components/public-tcp-ports-card";
import { ReplicaCountCard } from "../services/[serviceId]/settings/_components/replica-count-card";
import { RequestTimeoutCard } from "../services/[serviceId]/settings/_components/request-timeout-card";
import { ScaleToZeroCard } from "../services/[serviceId]/settings/_components/scale-to-zero-card";
import { ServiceNameCard } from "../services/[serviceId]/settings/_components/service-name-card";
import { ShutdownTimeoutCard } from "../services/[serviceId]/settings/_components/shutdown-timeout-card";
import { VolumesCard } from "../services/[serviceId]/settings/_components/volumes-card";

interface SidebarSettingsProps {
  service: Service;
  projectId: string;
  initialTab?: SettingsTab;
}

export type SettingsTab =
  | "general"
  | "variables"
  | "domains"
  | "volumes"
  | "runtime";

export function isSettingsTab(value: string): value is SettingsTab {
  return (
    value === "general" ||
    value === "variables" ||
    value === "domains" ||
    value === "volumes" ||
    value === "runtime"
  );
}

function parseEnvVars(json: string | null): EnvVar[] {
  return json ? JSON.parse(json) : [];
}

function getServiceEnvVars(service: Service): EnvVar[] {
  return parseEnvVars(service.envVars).filter((v) => v.key !== "PORT");
}

interface ReadOnlyVarProps {
  name: string;
  value: string;
}

function buildFrostVars(
  service: Service,
  projectName: string,
  projectId: string,
): ReadOnlyVarProps[] {
  const vars: ReadOnlyVarProps[] = [
    { name: "FROST", value: "1" },
    { name: "FROST_SERVICE_NAME", value: service.name },
    { name: "FROST_SERVICE_ID", value: service.id },
    { name: "FROST_PROJECT_NAME", value: projectName },
    { name: "FROST_PROJECT_ID", value: projectId },
    { name: "FROST_DEPLOYMENT_ID", value: "(set at runtime)" },
    {
      name: "FROST_INTERNAL_HOSTNAME",
      value: service.hostname ?? service.name,
    },
  ];

  if (service.deployType === "repo") {
    vars.push(
      { name: "FROST_GIT_COMMIT_SHA", value: "(set at runtime)" },
      { name: "FROST_GIT_BRANCH", value: service.branch ?? "main" },
    );
  }

  vars.push({ name: "PORT", value: String(service.containerPort ?? 8080) });
  return vars;
}

interface VariablesTabProps {
  service: Service;
  projectId: string;
  runtimeSettingsUrl: string;
}

function ReadOnlyVar({ name, value }: ReadOnlyVarProps) {
  return (
    <div className="flex flex-wrap gap-x-2 font-mono text-sm">
      <span className="text-neutral-400">{name}</span>
      <span className="text-neutral-600">=</span>
      <span className="min-w-0 break-all text-neutral-500">{value}</span>
    </div>
  );
}

interface InheritedVarsCardProps {
  title: string;
  description: ReactNode;
  vars: EnvVar[];
  emptyMessage: string;
}

function InheritedVarsCard({
  title,
  description,
  vars,
  emptyMessage,
}: InheritedVarsCardProps) {
  return (
    <SettingCard title={title} description={description}>
      {vars.length > 0 ? (
        <div className="space-y-1">
          {vars.map((v) => (
            <ReadOnlyVar key={v.key} name={v.key} value="••••••••" />
          ))}
        </div>
      ) : (
        <p className="text-sm text-neutral-500">{emptyMessage}</p>
      )}
    </SettingCard>
  );
}

function VariablesTab({
  service,
  projectId,
  runtimeSettingsUrl,
}: VariablesTabProps) {
  const updateMutation = useUpdateService(service.id, service.environmentId);
  const deployMutation = useDeployService(service.id, service.environmentId);
  const { data: project } = useProject(projectId);
  const { data: environment } = useQuery({
    ...orpc.environments.get.queryOptions({
      input: { envId: service.environmentId },
    }),
    enabled: !!service.environmentId,
  });

  const [envVars, setEnvVars] = useState<EnvVar[]>([]);
  const [hasValidationErrors, setHasValidationErrors] = useState(false);
  const initialEnvVars = useRef<EnvVar[]>([]);
  const initialized = useRef(false);

  useEffect(() => {
    if (!initialized.current) {
      const vars = getServiceEnvVars(service);
      setEnvVars(vars);
      initialEnvVars.current = vars;
      initialized.current = true;
    }
  }, [service]);

  const hasChanges =
    JSON.stringify(envVars) !== JSON.stringify(initialEnvVars.current);

  async function handleSave() {
    const validEnvVars = envVars
      .map((v) => ({ ...v, key: v.key.trim() }))
      .filter((v) => v.key !== "");
    try {
      await updateMutation.mutateAsync({ envVars: validEnvVars });
      initialEnvVars.current = validEnvVars;
      setEnvVars(validEnvVars);
      toast.success("Environment variables saved", {
        description: "Redeploy required for changes to take effect",
        duration: 10000,
        action: {
          label: "Redeploy",
          onClick: async () => {
            try {
              await deployMutation.mutateAsync();
            } catch (err) {
              toast.error(
                err instanceof Error
                  ? err.message
                  : "Failed to trigger redeploy",
              );
            }
          },
        },
      });
    } catch {
      toast.error("Failed to save");
    }
  }

  const projectVars = parseEnvVars(project?.envVars ?? null);
  const previewVars = parseEnvVars(project?.previewEnvVars ?? null);
  const isPreview = environment?.type === "preview";
  const previewInheritsProduction = Boolean(project?.previewInheritEnvVars);
  const projectVarsSettingsUrl = `/projects/${projectId}/settings/variables`;
  const editLink = (
    <a href={projectVarsSettingsUrl} className="text-blue-400 hover:underline">
      Edit in project settings
    </a>
  );

  const frostVars = buildFrostVars(service, project?.name ?? "", projectId);

  return (
    <div className="space-y-4">
      <SettingCard
        title="Service Environment Variables"
        description={`These are specific to this service and override ${
          isPreview ? "preview" : "project-level"
        } vars. The PORT variable is managed by the Container Port setting in Runtime.`}
        onSubmit={handleSave}
        footerRight={
          <Button
            size="sm"
            type="submit"
            disabled={
              updateMutation.isPending || !hasChanges || hasValidationErrors
            }
          >
            {updateMutation.isPending ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              "Save"
            )}
          </Button>
        }
      >
        <EnvVarEditor
          value={envVars}
          onChange={setEnvVars}
          onValidationChange={setHasValidationErrors}
          managedKeySettingsUrl={runtimeSettingsUrl}
        />
      </SettingCard>

      {environment && isPreview ? (
        <>
          <InheritedVarsCard
            title="Preview Environment Variables"
            description={
              <>
                Inherited from the project&apos;s preview variables. {editLink}
              </>
            }
            vars={previewVars}
            emptyMessage="No preview environment variables configured"
          />
          {previewInheritsProduction ? (
            <InheritedVarsCard
              title="Production Environment Variables"
              description={
                <>
                  Inherited because preview environments inherit production
                  variables. Preview variables take precedence. {editLink}
                </>
              }
              vars={projectVars}
              emptyMessage="No project environment variables configured"
            />
          ) : (
            <p className="px-1 text-xs text-neutral-500">
              Production project variables are not inherited by preview
              environments. Enable &ldquo;Preview environments inherit
              production variables&rdquo; in{" "}
              <a
                href={projectVarsSettingsUrl}
                className="text-blue-400 hover:underline"
              >
                project settings
              </a>{" "}
              to include them.
            </p>
          )}
        </>
      ) : environment ? (
        <InheritedVarsCard
          title="Project Environment Variables"
          description={<>Inherited from project settings. {editLink}</>}
          vars={projectVars}
          emptyMessage="No project environment variables configured"
        />
      ) : null}

      <SettingCard
        title="Frost Environment Variables"
        description="Automatically injected by Frost at runtime."
      >
        <div className="space-y-1">
          {frostVars.map((v) => (
            <ReadOnlyVar key={v.name} name={v.name} value={v.value} />
          ))}
        </div>
      </SettingCard>
    </div>
  );
}

function DomainsTab({ service }: { service: Service }) {
  const { data: settings } = useQuery(orpc.settings.get.queryOptions());
  const { data: wildcard } = useQuery(
    orpc.settings.wildcard.get.queryOptions(),
  );
  const serverIp = settings?.serverIp ?? null;
  const wildcardConfigured = wildcard?.configured ?? false;

  return (
    <DomainsSection
      serviceId={service.id}
      hasRunningDeployment={!!service.currentDeploymentId}
      serverIp={serverIp}
      wildcardConfigured={wildcardConfigured}
    />
  );
}

const NAV_ITEMS: { id: SettingsTab; label: string }[] = [
  { id: "general", label: "General" },
  { id: "variables", label: "Env vars" },
  { id: "domains", label: "Domains" },
  { id: "volumes", label: "Volumes" },
  { id: "runtime", label: "Runtime" },
];

export function SidebarSettings({
  service,
  projectId,
  initialTab,
}: SidebarSettingsProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(
    initialTab ?? "general",
  );

  useEffect(
    function syncInitialTab() {
      if (initialTab) {
        setActiveTab(initialTab);
      }
    },
    [initialTab],
  );

  return (
    <div className="flex flex-col gap-4 md:flex-row md:gap-6">
      <nav className="flex gap-1 overflow-x-auto [scrollbar-width:none] md:sticky md:top-0 md:block md:overflow-visible md:w-32 md:shrink-0 md:space-y-0.5 md:self-start">
        {NAV_ITEMS.map((item) => (
          <button
            type="button"
            key={item.id}
            onClick={() => setActiveTab(item.id)}
            className="relative block shrink-0 whitespace-nowrap rounded-md px-3 py-2 text-left text-sm transition-colors md:w-full"
          >
            {activeTab === item.id && (
              <motion.div
                layoutId="sidebar-settings-indicator"
                className="absolute inset-0 rounded-md bg-neutral-800/80"
                transition={{ type: "spring", bounce: 0.15, duration: 0.5 }}
              />
            )}
            <span
              className={
                activeTab === item.id
                  ? "relative z-10 text-white"
                  : "relative z-10 text-neutral-400 hover:text-neutral-200"
              }
            >
              {item.label}
            </span>
          </button>
        ))}
      </nav>

      <div className="min-w-0 flex-1 space-y-4">
        {activeTab === "general" && (
          <>
            <ServiceNameCard serviceId={service.id} />
            <HostnameCard serviceId={service.id} />
            <BuildConfigCard serviceId={service.id} />
            <ImageConfigCard serviceId={service.id} />
            <DangerZoneCard
              serviceId={service.id}
              projectId={projectId}
              environmentId={service.environmentId}
            />
          </>
        )}

        {activeTab === "variables" && (
          <VariablesTab
            service={service}
            projectId={projectId}
            runtimeSettingsUrl={`/projects/${projectId}/environments/${service.environmentId}/services/${service.id}/settings/runtime`}
          />
        )}

        {activeTab === "domains" && <DomainsTab service={service} />}

        {activeTab === "volumes" && <VolumesCard serviceId={service.id} />}

        {activeTab === "runtime" && (
          <>
            <ContainerPortCard serviceId={service.id} />
            <PublicTcpPortsCard serviceId={service.id} />
            <ReplicaCountCard serviceId={service.id} />
            <ScaleToZeroCard serviceId={service.id} />
            <HealthCheckCard serviceId={service.id} />
            <RequestTimeoutCard serviceId={service.id} />
            <DrainTimeoutCard serviceId={service.id} />
            <ShutdownTimeoutCard serviceId={service.id} />
            <MemoryLimitCard serviceId={service.id} />
            <CpuLimitCard serviceId={service.id} />
          </>
        )}
      </div>
    </div>
  );
}
