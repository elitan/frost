"use client";

import { AlertCircle, Loader2, Plus, RefreshCw, Trash2 } from "lucide-react";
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
import {
  useAddServicePublicPort,
  useDeployService,
  useRemoveServicePublicPort,
  useService,
  useServicePublicPorts,
} from "@/hooks/use-services";

interface PublicTcpPortsCardProps {
  serviceId: string;
}

export function PublicTcpPortsCard({ serviceId }: PublicTcpPortsCardProps) {
  const { data: service } = useService(serviceId);
  const { data: publicPorts = [] } = useServicePublicPorts(serviceId);
  const envId = service?.environmentId ?? "";
  const addMutation = useAddServicePublicPort(serviceId);
  const removeMutation = useRemoveServicePublicPort(serviceId);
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

  if (!service || service.serviceType !== "app") return null;

  const pendingRedeployPorts = publicPorts.filter((p) => p.redeployRequired);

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
        toast.success(`Public TCP port ${created.hostPort} is now listening`);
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

  async function handleConfirmRemove() {
    if (!confirmRemove) return;
    try {
      await removeMutation.mutateAsync(confirmRemove.id);
      toast.success(`Closed public TCP port ${confirmRemove.hostPort}`);
      setConfirmRemove(null);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to remove public port";
      toast.error(message);
    }
  }

  async function handleRedeploy() {
    try {
      await deployMutation.mutateAsync();
      toast.success("Redeploy started");
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to start redeploy";
      toast.error(message);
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
            Skipped in preview environments. Use PROXY v2 to preserve client IPs
            (e.g. SMTP).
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
                    <th className="w-10 px-3 py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-800">
                  {publicPorts.map((mapping) => (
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
                        {mapping.active ? (
                          <span className="inline-flex items-center gap-1.5 text-emerald-400">
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                            Listening
                          </span>
                        ) : mapping.redeployRequired ? (
                          <span className="inline-flex items-center gap-1.5 text-amber-400">
                            <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                            Redeploy required
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 text-neutral-400">
                            <span className="h-1.5 w-1.5 rounded-full bg-neutral-500" />
                            Pending deploy
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right">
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
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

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
