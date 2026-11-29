"use client";

import { toast } from "sonner";
import { SettingCard } from "@/components/setting-card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useProject, useUpdateProject } from "@/hooks/use-projects";

interface PreviewEnvironmentsCardProps {
  projectId: string;
}

export function PreviewEnvironmentsCard({
  projectId,
}: PreviewEnvironmentsCardProps) {
  const { data: project } = useProject(projectId);
  const updateMutation = useUpdateProject(projectId);

  if (!project) return null;

  const enabled = Boolean(project.previewsEnabled);

  async function handleToggle(checked: boolean) {
    try {
      await updateMutation.mutateAsync({ previewsEnabled: checked });
      toast.success(
        checked
          ? "Preview environments enabled"
          : "Preview environments disabled",
        {
          description: checked
            ? "New and updated pull requests will get a preview"
            : "Existing previews are removed when their pull request closes",
        },
      );
    } catch {
      toast.error("Failed to update");
    }
  }

  return (
    <SettingCard
      title="Preview Environments"
      description="Create an isolated environment for every pull request against this project's repos."
      learnMoreUrl="/docs/guides/github-integration"
      learnMoreText="Learn more about preview environments"
    >
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <Label
            htmlFor="previews-enabled"
            className="text-sm text-neutral-200"
          >
            Enable pull request previews
          </Label>
          <p id="previews-enabled-hint" className="text-xs text-neutral-500">
            When off, opening or updating a pull request does not create or
            deploy a preview for this project.
          </p>
        </div>
        <Switch
          id="previews-enabled"
          checked={enabled}
          disabled={updateMutation.isPending}
          onCheckedChange={handleToggle}
          aria-describedby="previews-enabled-hint"
          className="mt-0.5 shrink-0"
        />
      </div>
    </SettingCard>
  );
}
