"use client";

import {
  Activity,
  AlertCircle,
  Copy,
  Info,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { SettingCard } from "@/components/setting-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { ContractOutputs } from "@/contracts";
import {
  useAddServicePublicPort,
  useDeployService,
  useDiagnoseServicePublicPort,
  useRemoveServicePublicPort,
  useService,
  useServicePublicPorts,
} from "@/hooks/use-services";
import {
  type PublicPortProbeMode,
  resolvePublicPortProbeMode,
} from "@/lib/public-tcp-ports-shared";
import { copyText } from "@/lib/utils";

type PublicPortDiagnostic = ContractOutputs["services"]["diagnosePublicPort"];

interface PublicTcpPortsCardProps {
  serviceId: string;
}

const VERDICT_STYLES: Record<
  PublicPortDiagnostic["verdict"],
  { dot: string; text: string; box: string; label: string }
> = {
  healthy: {
    dot: "bg-emerald-400",
    text: "text-emerald-400",
    box: "border-emerald-500/30 bg-emerald-500/5",
    label: "Backend responded",
  },
  open_no_banner: {
    dot: "bg-sky-400",
    text: "text-sky-400",
    box: "border-sky-500/30 bg-sky-500/5",
    label: "TCP open (no banner)",
  },
  gateway_rejected: {
    dot: "bg-red-400",
    text: "text-red-400",
    box: "border-red-500/30 bg-red-500/10",
    label: "Gateway rejected",
  },
  backend_failed: {
    dot: "bg-red-400",
    text: "text-red-400",
    box: "border-red-500/30 bg-red-500/10",
    label: "Route failed",
  },
  listener_inactive: {
    dot: "bg-amber-400",
    text: "text-amber-400",
    box: "border-amber-500/30 bg-amber-500/10",
    label: "Listener inactive",
  },
};

function getStatusLabel(diagnostic: PublicPortDiagnostic): {
  label: string;
  sublabel?: string;
  dot: string;
  text: string;
} {
  const style = VERDICT_STYLES[diagnostic.verdict];
  let label = style.label;
  if (diagnostic.verdict === "healthy" && diagnostic.probeMode === "tls") {
    label = "TLS handshake ok";
  } else if (
    diagnostic.verdict === "backend_failed" &&
    diagnostic.publishedRoute?.outcome === "early_close" &&
    diagnostic.probeMode === "tls"
  ) {
    label = "Closed before TLS";
  }
  const sublabel =
    diagnostic.verdict === "gateway_rejected"
      ? "Loopback ok"
      : diagnostic.gatewayListening
        ? "Gateway listening"
        : undefined;
  return { label, sublabel, dot: style.dot, text: style.text };
}

export function PublicTcpPortsCard({ serviceId }: PublicTcpPortsCardProps) {
  const { data: service } = useService(serviceId);
  const { data: publicPorts = [] } = useServicePublicPorts(serviceId);
  const envId = service?.environmentId ?? "";
  const addMutation = useAddServicePublicPort(serviceId);
  const removeMutation = useRemoveServicePublicPort(serviceId);
  const diagnoseMutation = useDiagnoseServicePublicPort(serviceId);
  const deployMutation = useDeployService(serviceId, envId);

  const [hostPort, setHostPort] = useState("");
  const [containerPort, setContainerPort] = useState("");
  const [proxyProtocol, setProxyProtocol] = useState<"off" | "v2">("off");
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<{
    id: string;
    hostPort: number;
    containerPort: number;
  } | null>(null);
  const [diagnostics, setDiagnostics] = useState<
    Record<string, PublicPortDiagnostic>
  >({});
  const [activeDiagId, setActiveDiagId] = useState<string | null>(null);
  const [diagnosingId, setDiagnosingId] = useState<string | null>(null);

  if (!service || service.serviceType !== "app") return null;

  const pendingRedeployPorts = publicPorts.filter((p) => p.redeployRequired);
  const activeDiag = activeDiagId ? diagnostics[activeDiagId] : undefined;
  const gatewayIp =
    activeDiag?.gatewayIp ??
    publicPorts.find((p) => p.gatewayIp)?.gatewayIp ??
    null;

  async function handleAdd() {
    setFormError(null);
    const parsedHost = Number.parseInt(hostPort, 10);
    const parsedContainer = Number.parseInt(containerPort || hostPort, 10);

    if (!Number.isInteger(parsedHost) || parsedHost < 1 || parsedHost > 65535) {
      setFormError("Host port must be between 1 and 65535.");
      return;
    }
    if (
      !Number.isInteger(parsedContainer) ||
      parsedContainer < 1 ||
      parsedContainer > 65535
    ) {
      setFormError("Container port must be between 1 and 65535.");
      return;
    }

    try {
      const created = await addMutation.mutateAsync({
        hostPort: parsedHost,
        containerPort: parsedContainer,
        proxyProtocol,
      });
      setHostPort("");
      setContainerPort("");
      setProxyProtocol("off");

      if (created.redeployRequired) {
        toast.success(`Public TCP port ${created.hostPort} saved`, {
          description: "Redeploy required to publish the new container port",
          duration: 10000,
          action: {
            label: "Redeploy",
            onClick: () => deployMutation.mutateAsync(),
          },
        });
      } else if (created.active) {
        toast.success(
          `Frost gateway listening on host port ${created.hostPort}`,
          {
            description: "Use Test route to verify the backend responds.",
          },
        );
      } else {
        toast.success(`Public TCP port ${created.hostPort} saved`);
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to add public port";
      setFormError(message);
      toast.error(message);
    }
  }

  async function handleDiagnose(
    portId: string,
    mode: "auto" | PublicPortProbeMode,
  ) {
    setDiagnosingId(portId);
    try {
      const result = await diagnoseMutation.mutateAsync({ portId, mode });
      setDiagnostics((prev) => ({ ...prev, [portId]: result }));
      setActiveDiagId(portId);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to test route",
      );
    } finally {
      setDiagnosingId(null);
    }
  }

  async function handleConfirmRemove() {
    if (!confirmRemove) return;
    try {
      await removeMutation.mutateAsync(confirmRemove.id);
      setDiagnostics((prev) => {
        const next = { ...prev };
        delete next[confirmRemove.id];
        return next;
      });
      if (activeDiagId === confirmRemove.id) setActiveDiagId(null);
      toast.success(`Closed public TCP port ${confirmRemove.hostPort}`);
      setConfirmRemove(null);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to remove public port",
      );
    }
  }

  async function handleRedeploy() {
    try {
      await deployMutation.mutateAsync();
      toast.success("Redeploy started");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to start redeploy",
      );
    }
  }

  return (
    <>
      <SettingCard
        title="Public TCP Ports"
        description="Expose fixed host TCP ports directly to this service. Traffic passes through untouched so the service handles its own protocol and TLS."
        onSubmit={handleAdd}
        footerLeft={
          <span className="text-xs text-neutral-500">
            Skipped in preview environments. Listener status only confirms Frost
            is bound; use Test route to verify backend responses.
          </span>
        }
        footerRight={
          <Button
            size="sm"
            type="submit"
            disabled={addMutation.isPending || !hostPort.trim()}
          >
            {addMutation.isPending ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <>
                <Plus className="mr-1 h-3.5 w-3.5" />
                Add Port
              </>
            )}
          </Button>
        }
      >
        <div className="space-y-4">
          {pendingRedeployPorts.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
              <span>
                {pendingRedeployPorts.length === 1
                  ? `Host port ${pendingRedeployPorts[0].hostPort} needs a redeploy to publish container port ${pendingRedeployPorts[0].containerPort}.`
                  : `${pendingRedeployPorts.length} ports need a redeploy to publish their container ports.`}
              </span>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-7 text-xs"
                disabled={deployMutation.isPending}
                onClick={handleRedeploy}
              >
                {deployMutation.isPending ? (
                  <Loader2 className="mr-1.5 h-3 w-3 animate-spin" />
                ) : (
                  <RefreshCw className="mr-1.5 h-3 w-3" />
                )}
                Redeploy now
              </Button>
            </div>
          )}

          {publicPorts.length > 0 && (
            <div className="overflow-x-auto rounded-md border border-neutral-800 bg-neutral-950/40">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-neutral-800 text-left text-xs text-neutral-400">
                    <th className="px-3 py-2 font-medium">Host Port</th>
                    <th className="px-3 py-2 font-medium">Container Port</th>
                    <th className="px-3 py-2 font-medium">Mode</th>
                    <th className="px-3 py-2 font-medium">Status</th>
                    <th className="px-3 py-2 text-right font-medium" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-800">
                  {publicPorts.map((mapping) => {
                    const diag = diagnostics[mapping.id];
                    const defaultMode = resolvePublicPortProbeMode(
                      "auto",
                      mapping.hostPort,
                      mapping.containerPort,
                    );
                    const status = diag
                      ? getStatusLabel(diag)
                      : mapping.active
                        ? {
                            label: "Gateway listening",
                            sublabel: "Route unchecked",
                            dot: "bg-sky-400",
                            text: "text-neutral-200",
                          }
                        : mapping.redeployRequired
                          ? {
                              label: "Redeploy required",
                              dot: "bg-amber-400",
                              text: "text-amber-400",
                            }
                          : {
                              label: "Pending deploy",
                              dot: "bg-neutral-500",
                              text: "text-neutral-400",
                            };

                    return (
                      <tr key={mapping.id}>
                        <td className="px-3 py-2 font-mono text-xs text-neutral-100">
                          :{mapping.hostPort}
                        </td>
                        <td className="px-3 py-2 font-mono text-xs text-neutral-300">
                          :{mapping.containerPort}
                        </td>
                        <td className="px-3 py-2 text-xs text-neutral-400">
                          {mapping.proxyProtocol === "v2"
                            ? "PROXY v2"
                            : "Raw TCP"}
                        </td>
                        <td className="px-3 py-2 text-xs">
                          <div className="flex flex-col gap-0.5">
                            <span
                              className={`inline-flex items-center gap-1.5 ${status.text}`}
                            >
                              <span
                                className={`h-1.5 w-1.5 rounded-full ${status.dot}`}
                              />
                              {status.label}
                            </span>
                            {status.sublabel && (
                              <span className="pl-3 text-[11px] text-neutral-500">
                                {status.sublabel}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-2 text-right">
                          <div className="inline-flex items-center gap-1">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-7 px-2 text-xs text-neutral-300 hover:text-white"
                              disabled={diagnosingId === mapping.id}
                              onClick={() =>
                                void handleDiagnose(mapping.id, defaultMode)
                              }
                            >
                              {diagnosingId === mapping.id ? (
                                <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                              ) : defaultMode === "tls" ? (
                                <Lock className="mr-1 h-3 w-3" />
                              ) : (
                                <Activity className="mr-1 h-3 w-3" />
                              )}
                              {defaultMode === "tls"
                                ? "Test TLS"
                                : "Test route"}
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7 text-neutral-500 hover:text-red-400"
                              disabled={removeMutation.isPending}
                              onClick={() =>
                                setConfirmRemove({
                                  id: mapping.id,
                                  hostPort: mapping.hostPort,
                                  containerPort: mapping.containerPort,
                                })
                              }
                              aria-label={`Remove host port ${mapping.hostPort}`}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {activeDiag && (
            <div
              className={`space-y-2.5 rounded-md border p-3 text-xs ${VERDICT_STYLES[activeDiag.verdict].box}`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2 font-medium text-neutral-100">
                    <span>
                      :{activeDiag.hostPort} → :{activeDiag.containerPort}
                    </span>
                    <span className="rounded bg-neutral-900/80 px-1.5 py-0.5 font-mono text-[10px] text-neutral-300">
                      {activeDiag.probeMode === "tls" ? "Implicit TLS" : "TCP"}{" "}
                      · {activeDiag.proxyProtocol === "v2" ? "PROXY v2" : "Raw"}
                    </span>
                  </div>
                  <p className="leading-relaxed text-neutral-300">
                    {activeDiag.summary}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-6 w-6 shrink-0 text-neutral-400 hover:text-neutral-100"
                  onClick={() => setActiveDiagId(null)}
                  aria-label="Close diagnostic result"
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              </div>

              {activeDiag.failedConnection && (
                <div className="rounded border border-neutral-800 bg-neutral-950/70 px-2.5 py-1.5">
                  <span className="text-neutral-400">Failed connection: </span>
                  <span className="font-mono text-neutral-100">
                    {activeDiag.failedConnection}
                  </span>
                </div>
              )}

              <div className="space-y-1 rounded border border-neutral-800 bg-neutral-950/60 p-2 text-[11px] text-neutral-400">
                <div>
                  <span className="text-neutral-300">Frost listener:</span>{" "}
                  {activeDiag.gatewayListening ? "Listening" : "Not listening"}
                </div>
                {activeDiag.publishedRoute && (
                  <div>
                    <span className="text-neutral-300">Published route:</span>{" "}
                    {activeDiag.publishedRoute.detail} (
                    {activeDiag.publishedRoute.latencyMs}ms)
                  </div>
                )}
                {activeDiag.containerLoopback && (
                  <div>
                    <span className="text-neutral-300">
                      Container loopback ({activeDiag.containerLoopback.target}
                      ):
                    </span>{" "}
                    {activeDiag.containerLoopback.detail}
                  </div>
                )}
              </div>

              {activeDiag.guidance.length > 0 && (
                <ul className="list-disc space-y-1 pl-4 leading-relaxed text-neutral-300">
                  {activeDiag.guidance.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              )}

              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-7 text-xs"
                  disabled={diagnosingId === activeDiag.portId}
                  onClick={() => void handleDiagnose(activeDiag.portId, "tcp")}
                >
                  <Activity className="mr-1.5 h-3 w-3" />
                  Test TCP
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-7 text-xs"
                  disabled={diagnosingId === activeDiag.portId}
                  onClick={() => void handleDiagnose(activeDiag.portId, "tls")}
                >
                  <Lock className="mr-1.5 h-3 w-3" />
                  Test TLS handshake
                </Button>
              </div>
            </div>
          )}

          <div className="space-y-2 rounded-md border border-neutral-800 bg-neutral-950/40 p-3 text-xs text-neutral-400">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-medium text-neutral-200">
                <Info className="h-3.5 w-3.5 text-neutral-400" />
                Source IP &amp; PROXY protocol
              </span>
              {gatewayIp && (
                <button
                  type="button"
                  onClick={async () => {
                    if (await copyText(gatewayIp)) {
                      toast.success(`Copied ${gatewayIp}`);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded border border-neutral-700 bg-neutral-900 px-2 py-0.5 font-mono text-[11px] text-neutral-200 hover:border-neutral-600"
                >
                  Gateway: {gatewayIp}
                  <Copy className="h-3 w-3 text-neutral-400" />
                </button>
              )}
            </div>
            <p className="leading-relaxed">
              With <strong className="text-neutral-200">Raw TCP</strong> (PROXY
              protocol off), every external client appears to your backend as
              Frost&apos;s Docker gateway IP{" "}
              {gatewayIp ? (
                <code className="rounded bg-neutral-900 px-1 py-0.5 font-mono text-neutral-200">
                  {gatewayIp}
                </code>
              ) : (
                <>
                  (for example <code className="font-mono">172.18.0.1</code>)
                </>
              )}
              . Services that rate-limit or ban by IP (such as Stalwart or
              Postfix) can accidentally block Frost&apos;s gateway and cut off
              all public TCP and HTTP traffic.
            </p>
            <p className="leading-relaxed">
              To preserve real client IPs, enable{" "}
              <strong className="text-neutral-200">PROXY protocol v2</strong> on
              both Frost (<code className="font-mono">proxy_protocol: v2</code>)
              and the backend listener, and configure the backend to trust{" "}
              <strong className="text-neutral-200">only</strong>{" "}
              {gatewayIp ? (
                <code className="rounded bg-neutral-900 px-1 py-0.5 font-mono text-neutral-200">
                  {gatewayIp}
                </code>
              ) : (
                "Frost's Docker gateway IP"
              )}{" "}
              (never <code className="font-mono">0.0.0.0/0</code>).
            </p>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label
                htmlFor={`public-host-port-${serviceId}`}
                className="text-xs text-neutral-400"
              >
                Host port
              </Label>
              <Input
                id={`public-host-port-${serviceId}`}
                type="number"
                min={1}
                max={65535}
                value={hostPort}
                onChange={(e) => {
                  setHostPort(e.target.value);
                  if (formError) setFormError(null);
                }}
                placeholder="25"
                className="font-mono"
              />
            </div>

            <div className="space-y-1.5">
              <Label
                htmlFor={`public-container-port-${serviceId}`}
                className="text-xs text-neutral-400"
              >
                Container port
              </Label>
              <Input
                id={`public-container-port-${serviceId}`}
                type="number"
                min={1}
                max={65535}
                value={containerPort}
                onChange={(e) => {
                  setContainerPort(e.target.value);
                  if (formError) setFormError(null);
                }}
                placeholder={hostPort || "25"}
                className="font-mono"
              />
            </div>

            <div className="space-y-1.5">
              <Label
                htmlFor={`public-proxy-protocol-${serviceId}`}
                className="text-xs text-neutral-400"
              >
                Mode
              </Label>
              <Select
                value={proxyProtocol}
                onValueChange={(val) =>
                  setProxyProtocol(val === "v2" ? "v2" : "off")
                }
              >
                <SelectTrigger id={`public-proxy-protocol-${serviceId}`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="off">Raw TCP</SelectItem>
                  <SelectItem value="v2">PROXY protocol v2</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {formError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300"
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{formError}</span>
            </div>
          )}
        </div>
      </SettingCard>

      <ConfirmDialog
        open={confirmRemove !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmRemove(null);
        }}
        title="Remove public TCP port"
        description={
          confirmRemove
            ? `Close public listener on host port ${confirmRemove.hostPort} (mapped to container port ${confirmRemove.containerPort})? Other port mappings on this service will continue working.`
            : ""
        }
        confirmLabel="Remove"
        variant="destructive"
        loading={removeMutation.isPending}
        onConfirm={handleConfirmRemove}
      />
    </>
  );
}
