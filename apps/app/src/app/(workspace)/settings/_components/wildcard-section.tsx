"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Loader2,
  XCircle,
} from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { DemoModeAlert } from "@/components/demo-mode-alert";
import { SettingCard } from "@/components/setting-card";
import { StatusNotice } from "@/components/status-notice";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useDemoMode } from "@/hooks/use-demo-mode";
import {
  getDomainNameValidationError,
  normalizeDomainName,
} from "@/lib/domain-validation";
import { orpc } from "@/lib/orpc-client";
import { copyText } from "@/lib/utils";

export function WildcardSection() {
  const demoMode = useDemoMode();
  const queryClient = useQueryClient();
  const [domain, setDomain] = useState("");
  const [apiToken, setApiToken] = useState("");
  const [tokenValid, setTokenValid] = useState<boolean | null>(null);
  const [error, setError] = useState("");
  const [showInstructions, setShowInstructions] = useState(false);
  const [showRemoveDialog, setShowRemoveDialog] = useState(false);
  const domainError = getDomainNameValidationError(domain);

  const { data: config } = useQuery(orpc.settings.wildcard.get.queryOptions());
  const { data: settings } = useQuery(orpc.settings.get.queryOptions());

  useEffect(() => {
    const initialDomain =
      config?.activeWildcardDomain ?? config?.wildcardDomain ?? "";
    if (initialDomain) {
      setDomain(initialDomain);
    }
  }, [config]);

  const testMutation = useMutation(
    orpc.settings.wildcard.test.mutationOptions({
      onSuccess: (data) => {
        setTokenValid(data.valid);
        if (!data.valid && data.error) {
          setError(data.error);
        }
      },
      onError: () => {
        setError("Failed to verify token");
      },
    }),
  );

  const saveMutation = useMutation(
    orpc.settings.wildcard.set.mutationOptions({
      onSuccess: async (data) => {
        if (data.dnsWarning) {
          toast.warning("DNS record not created", {
            description: data.dnsWarning,
            duration: 10000,
          });
        }
        const summaryParts: string[] = [];
        if (data.migratedCount > 0) {
          summaryParts.push(
            `Migrated ${data.migratedCount} existing ${data.migratedCount === 1 ? "route" : "routes"}.`,
          );
        }
        if (data.backfilledCount > 0) {
          summaryParts.push(
            `Added ${data.backfilledCount} new ${data.backfilledCount === 1 ? "route" : "routes"}.`,
          );
        }
        toast.success("Wildcard domain active", {
          description:
            summaryParts.length > 0
              ? summaryParts.join(" ")
              : "New services will get subdomains automatically.",
        });
        setApiToken("");
        setTokenValid(null);
        await queryClient.refetchQueries({
          queryKey: orpc.settings.wildcard.get.key(),
        });
      },
      onError: async (err) => {
        setError(
          err instanceof Error ? err.message : "Failed to save settings",
        );
        await queryClient.refetchQueries({
          queryKey: orpc.settings.wildcard.get.key(),
        });
      },
    }),
  );

  const removeMutation = useMutation(
    orpc.settings.wildcard.delete.mutationOptions({
      onSuccess: async () => {
        setShowRemoveDialog(false);
        toast.success("Wildcard domain removed");
        setDomain("");
        setApiToken("");
        setTokenValid(null);
        await queryClient.refetchQueries({
          queryKey: orpc.settings.wildcard.get.key(),
        });
      },
      onError: (err) => {
        setShowRemoveDialog(false);
        setError(
          err instanceof Error ? err.message : "Failed to remove settings",
        );
      },
    }),
  );

  async function handleTestToken() {
    if (demoMode) return;
    if (!apiToken) return;
    setError("");
    setTokenValid(null);
    testMutation.mutate({ dnsProvider: "cloudflare", dnsApiToken: apiToken });
  }

  async function handleSave() {
    if (demoMode) return;
    if (!domain || !apiToken) return;
    if (domainError) {
      setError(domainError);
      return;
    }
    setError("");
    saveMutation.mutate({
      wildcardDomain: normalizeDomainName(domain),
      dnsProvider: "cloudflare",
      dnsApiToken: apiToken,
    });
  }

  async function handleRemove() {
    if (demoMode) return;
    setError("");
    removeMutation.mutate({});
  }

  const testing = testMutation.isPending;
  const saving = saveMutation.isPending || removeMutation.isPending;
  const activeWildcardDomain =
    config?.activeWildcardDomain ?? config?.wildcardDomain ?? null;
  const failedRequestedDomain =
    config?.requestedWildcardDomain &&
    config.requestedWildcardDomain !== activeWildcardDomain
      ? config.requestedWildcardDomain
      : null;

  return (
    <>
      <SettingCard
        title="Wildcard Domain"
        description="Auto-generate subdomains for services with wildcard SSL. Requires DNS provider API access for certificate verification."
        learnMoreUrl="https://caddyserver.com/docs/automatic-https#dns-challenge"
        learnMoreText="Learn more about DNS-01 challenge"
        onSubmit={handleSave}
        footer={
          <div className="flex items-center gap-2">
            <Button
              type="submit"
              disabled={
                demoMode ||
                !domain ||
                Boolean(domainError) ||
                !apiToken ||
                saving
              }
            >
              {saveMutation.isPending ? (
                <>
                  <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                  Saving...
                </>
              ) : config?.configured ? (
                "Update"
              ) : (
                "Save"
              )}
            </Button>
            {config?.configured && (
              <Button
                type="button"
                variant="destructive"
                onClick={() => setShowRemoveDialog(true)}
                disabled={demoMode || saving}
              >
                {removeMutation.isPending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  "Remove"
                )}
              </Button>
            )}
          </div>
        }
      >
        <div className="space-y-4">
          {demoMode && (
            <DemoModeAlert text="Wildcard settings are locked in demo mode." />
          )}

          {config?.configured && activeWildcardDomain && (
            <StatusNotice
              tone="success"
              icon={<CheckCircle2 className="h-5 w-5" />}
            >
              <span>
                Active wildcard: <strong>*.{activeWildcardDomain}</strong>
              </span>
            </StatusNotice>
          )}

          {failedRequestedDomain && (
            <StatusNotice
              tone="danger"
              icon={<AlertTriangle className="h-5 w-5" />}
            >
              <div className="space-y-1">
                <div>
                  Last requested switch to{" "}
                  <strong>*.{failedRequestedDomain}</strong> failed.
                  {activeWildcardDomain
                    ? ` *.${activeWildcardDomain} continues serving.`
                    : ""}
                </div>
                {config?.lastError && (
                  <p className="text-xs opacity-90">{config.lastError}</p>
                )}
              </div>
            </StatusNotice>
          )}

          {settings?.serverIp && (
            <div className="flex items-center gap-2 rounded-md bg-neutral-800/50 p-3">
              <span className="text-sm text-neutral-400">Your server IP:</span>
              <code className="text-sm font-mono text-neutral-200">
                {settings.serverIp}
              </code>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 w-6 p-0"
                aria-label="Copy server IP"
                onClick={async () => {
                  if (await copyText(settings.serverIp)) {
                    toast.success("Copied to clipboard");
                  } else {
                    toast.error("Failed to copy to clipboard");
                  }
                }}
              >
                <Copy className="h-3.5 w-3.5" />
              </Button>
            </div>
          )}

          <div className="grid gap-2">
            <Label
              htmlFor="wildcard-domain"
              className="text-sm text-neutral-400"
            >
              Wildcard Domain
            </Label>
            <Input
              id="wildcard-domain"
              value={domain}
              onChange={(e) => setDomain(e.target.value.replace(/^\*\./, ""))}
              placeholder="apps.example.com"
              aria-invalid={Boolean(domainError)}
              disabled={demoMode}
              className="border-neutral-800 bg-neutral-900 text-white placeholder:text-neutral-600 focus-visible:ring-neutral-700"
            />
            {domainError && (
              <p className="text-sm text-red-400">{domainError}</p>
            )}
            <p className="text-xs text-neutral-500">
              Services get subdomains like: api-myproject.
              {domain || "apps.example.com"}
            </p>
          </div>

          <div className="grid gap-2">
            <Label htmlFor="dns-provider" className="text-sm text-neutral-400">
              DNS Provider
            </Label>
            <Input
              id="dns-provider"
              value="Cloudflare"
              disabled
              className="border-neutral-800 bg-neutral-800 text-neutral-400"
            />
            <p className="text-xs text-neutral-500">
              More providers coming soon
            </p>
          </div>

          <div className="grid gap-2">
            <Label htmlFor="api-token" className="text-sm text-neutral-400">
              Cloudflare API Token
            </Label>
            <div className="flex gap-2">
              <Input
                id="api-token"
                type="password"
                value={apiToken}
                onChange={(e) => {
                  setApiToken(e.target.value);
                  setTokenValid(null);
                }}
                disabled={demoMode}
                placeholder={
                  config?.configured
                    ? "Enter Cloudflare API token to switch or rotate"
                    : "Enter your Cloudflare API token"
                }
                className="border-neutral-800 bg-neutral-900 text-white placeholder:text-neutral-600 focus-visible:ring-neutral-700"
              />
              <Button
                type="button"
                variant="secondary"
                onClick={handleTestToken}
                disabled={demoMode || !apiToken || testing}
              >
                {testing ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  "Test"
                )}
              </Button>
            </div>
            <button
              type="button"
              onClick={() => setShowInstructions(!showInstructions)}
              className="mt-1 flex items-center gap-1 text-xs text-blue-400 hover:text-blue-300"
            >
              {showInstructions ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
              How to create a Cloudflare token
            </button>

            {showInstructions && (
              <div className="mt-2 rounded-md bg-neutral-800/50 p-3 text-xs text-neutral-400">
                <ol className="list-inside list-decimal space-y-1">
                  <li>
                    Go to{" "}
                    <a
                      href="https://dash.cloudflare.com/profile/api-tokens"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-blue-400 hover:underline"
                    >
                      Cloudflare API Tokens
                    </a>
                  </li>
                  <li>
                    Click{" "}
                    <strong className="text-neutral-300">Create Token</strong>
                  </li>
                  <li>
                    Find{" "}
                    <strong className="text-neutral-300">Edit zone DNS</strong>{" "}
                    → Use template
                  </li>
                  <li>Zone Resources → select your domain</li>
                  <li>Create Token → copy it</li>
                </ol>
              </div>
            )}
          </div>

          {tokenValid !== null && (
            <StatusNotice
              tone={tokenValid ? "success" : "danger"}
              icon={
                tokenValid ? (
                  <CheckCircle2 className="h-4 w-4" />
                ) : (
                  <XCircle className="h-4 w-4" />
                )
              }
            >
              <span>
                {tokenValid
                  ? "API token is valid"
                  : "Invalid or inactive API token"}
              </span>
            </StatusNotice>
          )}

          {error && <p className="text-sm text-red-400">{error}</p>}
        </div>
      </SettingCard>
      <ConfirmDialog
        open={showRemoveDialog}
        onOpenChange={(open) => {
          if (!open && removeMutation.isPending) return;
          setShowRemoveDialog(open);
        }}
        title="Remove wildcard domain?"
        description={`This removes the wildcard configuration${
          config?.wildcardDomain ? ` for *.${config.wildcardDomain}` : ""
        }. Services will no longer get auto-generated subdomains.`}
        confirmLabel="Remove"
        variant="destructive"
        loading={removeMutation.isPending}
        onConfirm={handleRemove}
      />
    </>
  );
}
