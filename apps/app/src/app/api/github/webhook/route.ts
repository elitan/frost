import { NextResponse } from "next/server";
import { getSetting } from "@/lib/auth";
import { db } from "@/lib/db";
import { isDemoMode } from "@/lib/demo-mode";
import { deployService } from "@/lib/deployer";
import {
  createPRComment,
  getGitHubAppCredentials,
  updatePRComment,
} from "@/lib/github";
import { slugify } from "@/lib/slugify";
import {
  buildPRCommentBody,
  cloneServiceToEnvironment,
  createPreviewEnvironment,
  deletePreviewEnvironmentsForRepo,
  findMatchingServices,
  findPreviewEnabledProductionServicesForRepo,
  findPreviewEnvironment,
  getEnvironmentServiceStatuses,
  groupServicesByProject,
  hasExistingDeployment,
  isSameRepoPullRequest,
  previewEnvironmentName,
  type ServiceDeployStatus,
  updateEnvironmentPRCommentId,
  updatePreviewEnvironmentName,
  verifyWebhookSignature,
} from "@/lib/webhook";

interface GitHubSender {
  login: string;
  avatar_url: string;
}

interface PushPayload {
  ref: string;
  after: string;
  deleted?: boolean;
  repository: {
    default_branch: string;
    clone_url: string;
    html_url: string;
  };
  head_commit: {
    message: string;
  } | null;
  sender: GitHubSender;
}

interface PullRequestPayload {
  action: string;
  number: number;
  pull_request: {
    title: string;
    head: {
      ref: string;
      sha: string;
      repo: {
        full_name: string;
      } | null;
    };
  };
  repository: {
    clone_url: string;
    full_name?: string;
  };
  sender: GitHubSender;
}

export async function POST(request: Request) {
  if (isDemoMode()) {
    return NextResponse.json(
      { message: "github webhooks are disabled in demo mode" },
      { status: 202 },
    );
  }

  const creds = await getGitHubAppCredentials();
  if (!creds) {
    return NextResponse.json(
      { error: "GitHub App not configured" },
      { status: 503 },
    );
  }

  const signature = request.headers.get("X-Hub-Signature-256");
  if (!signature) {
    return NextResponse.json({ error: "Missing signature" }, { status: 401 });
  }

  const event = request.headers.get("X-GitHub-Event");
  if (!event) {
    return NextResponse.json({ error: "Missing event type" }, { status: 400 });
  }

  const rawBody = await request.text();

  if (!verifyWebhookSignature(rawBody, signature, creds.webhookSecret)) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  if (event === "ping") {
    return NextResponse.json({ message: "pong" });
  }

  if (event === "pull_request") {
    return handlePullRequest(rawBody);
  }

  if (event !== "push") {
    return NextResponse.json({ message: `Ignored event: ${event}` });
  }

  return handlePush(rawBody);
}

async function handlePush(rawBody: string) {
  const payload: PushPayload = JSON.parse(rawBody);
  const { ref, after: commitSha, repository, head_commit, sender } = payload;

  if (!ref.startsWith("refs/heads/")) {
    return NextResponse.json({ message: `Ignored non-branch ref: ${ref}` });
  }

  if (payload.deleted || /^0+$/.test(commitSha)) {
    return NextResponse.json({ message: "Ignored branch deletion" });
  }

  const branch = ref.slice("refs/heads/".length);

  const matchedServices = await findMatchingServices({
    repoUrl: repository.clone_url,
    branch,
    defaultBranch: repository.default_branch,
  });

  if (matchedServices.length === 0) {
    return NextResponse.json({
      message:
        branch === repository.default_branch
          ? "No matching services found"
          : `No services track branch ${branch}; branch pushes do not create previews, open a PR instead`,
    });
  }

  const commitMessage = head_commit?.message || null;
  const deploymentIds: string[] = [];

  for (const service of matchedServices) {
    if (await hasExistingDeployment(service.id, commitSha)) {
      console.log(
        `Skipping deployment for service ${service.id}: existing deployment with same commit`,
      );
      continue;
    }

    try {
      const deploymentId = await deployService(service.id, {
        commitSha,
        commitMessage: commitMessage || undefined,
        trigger: "git",
        triggeredBy: sender
          ? { username: sender.login, avatarUrl: sender.avatar_url }
          : undefined,
      });
      deploymentIds.push(deploymentId);
    } catch (err) {
      console.error(`Failed to deploy service ${service.id}:`, err);
    }
  }

  return NextResponse.json({
    message: `Triggered ${deploymentIds.length} deployment(s)`,
    deployments: deploymentIds,
  });
}

type ProductionService = Awaited<
  ReturnType<typeof findPreviewEnabledProductionServicesForRepo>
>[number];

async function handlePullRequest(rawBody: string) {
  const payload: PullRequestPayload = JSON.parse(rawBody);
  const { action, number: prNumber, pull_request, repository } = payload;

  if (action !== "opened" && action !== "synchronize" && action !== "closed") {
    return NextResponse.json({
      message: `Ignored pull_request action: ${action}`,
    });
  }

  if (action === "closed") {
    const deleted = await deletePreviewEnvironmentsForRepo(
      repository.clone_url,
      prNumber,
    );
    return NextResponse.json({
      message:
        deleted > 0
          ? `Deleted preview environment(s) for PR #${prNumber} (${deleted})`
          : `No preview environment found for PR #${prNumber}`,
    });
  }

  if (
    !isSameRepoPullRequest(
      pull_request.head.repo?.full_name,
      repository.full_name,
    )
  ) {
    return NextResponse.json({
      message: "Ignored pull request from a fork",
    });
  }

  const productionServices = await findPreviewEnabledProductionServicesForRepo(
    repository.clone_url,
  );

  if (productionServices.length === 0) {
    return NextResponse.json({
      message: "No matching production services found",
    });
  }

  const environmentIds: string[] = [];
  const deploymentIds: string[] = [];

  for (const [projectId, services] of groupServicesByProject(
    productionServices,
  )) {
    try {
      const result = await deployPreviewForProject(
        payload,
        projectId,
        services,
      );
      environmentIds.push(result.environmentId);
      deploymentIds.push(...result.deploymentIds);
    } catch (err) {
      console.error(
        `Failed to deploy preview for project ${projectId} PR #${prNumber}:`,
        err,
      );
    }
  }

  return NextResponse.json({
    message:
      action === "opened"
        ? `Created preview environment for PR #${prNumber}`
        : `Updated preview environment for PR #${prNumber}`,
    environmentId: environmentIds[0] ?? null,
    environmentIds,
    deployments: deploymentIds,
  });
}

async function deployPreviewForProject(
  payload: PullRequestPayload,
  projectId: string,
  productionServices: ProductionService[],
): Promise<{ environmentId: string; deploymentIds: string[] }> {
  const {
    action,
    number: prNumber,
    pull_request,
    repository,
    sender,
  } = payload;
  const projectHostname =
    productionServices[0].projectHostname ?? slugify(projectId);
  const branch = pull_request.head.ref;
  const prTitle = pull_request.title;
  const commitSha = pull_request.head.sha;

  if (action === "synchronize") {
    await updatePreviewEnvironmentName(projectId, prNumber, prTitle);
  }

  const environmentId = await createPreviewEnvironment(
    projectId,
    prNumber,
    branch,
    prTitle,
  );
  const envName = previewEnvironmentName(prNumber, prTitle);
  const project = await db
    .selectFrom("projects")
    .select("previewInheritEnvVars")
    .where("id", "=", projectId)
    .executeTakeFirst();
  const inheritProductionEnvVars = Boolean(project?.previewInheritEnvVars);

  const deploymentIds: string[] = [];
  const serviceStatuses: ServiceDeployStatus[] = [];

  for (const service of productionServices) {
    const clonedServiceId = await cloneServiceToEnvironment(service, {
      environmentId,
      projectHostname,
      envName,
      targetBranch: branch,
      inheritProductionEnvVars,
    });

    if (await hasExistingDeployment(clonedServiceId, commitSha)) {
      console.log(
        `Skipping deployment for service ${clonedServiceId}: existing deployment with same commit`,
      );
      const existingStatuses =
        await getEnvironmentServiceStatuses(environmentId);
      const existing = existingStatuses.find((s) => s.name === service.name);
      if (existing) {
        serviceStatuses.push(existing);
      }
      continue;
    }

    const hostname = service.hostname ?? slugify(service.name);
    try {
      const deploymentId = await deployService(clonedServiceId, {
        commitSha,
        commitMessage: `PR #${prNumber}: ${prTitle}`,
        trigger: "git",
        triggeredBy: sender
          ? { username: sender.login, avatarUrl: sender.avatar_url }
          : undefined,
      });
      deploymentIds.push(deploymentId);
      serviceStatuses.push({
        id: clonedServiceId,
        name: service.name,
        hostname,
        status: "deploying",
        url: null,
      });
    } catch (err) {
      console.error(`Failed to deploy service ${clonedServiceId}:`, err);
      serviceStatuses.push({
        id: clonedServiceId,
        name: service.name,
        hostname,
        status: "failed",
        url: null,
      });
    }
  }

  const [env, frostDomain] = await Promise.all([
    findPreviewEnvironment(projectId, prNumber),
    getSetting("domain"),
  ]);
  const body = buildPRCommentBody({
    services: serviceStatuses,
    projectId,
    environmentId,
    frostDomain,
  });

  try {
    if (env?.prCommentId) {
      await updatePRComment(repository.clone_url, env.prCommentId, body);
    } else {
      const commentId = await createPRComment(
        repository.clone_url,
        prNumber,
        body,
      );
      await updateEnvironmentPRCommentId(environmentId, commentId);
    }
  } catch (err) {
    console.error("Failed to create/update PR comment:", err);
  }

  return { environmentId, deploymentIds };
}
