import { NextResponse } from "next/server";
import { getSetting } from "@/lib/auth";
import { getDemoModeBlockedMessage, isDemoMode } from "@/lib/demo-mode";
import { createInstallState, getGitHubAppCredentials } from "@/lib/github";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const domain = await getSetting("domain");
  const baseUrl = domain ? `https://${domain}` : url.origin;

  if (isDemoMode()) {
    return NextResponse.redirect(
      new URL(
        `/settings/github?error=${encodeURIComponent(getDemoModeBlockedMessage("github setup"))}`,
        baseUrl,
      ),
    );
  }

  const creds = await getGitHubAppCredentials();
  if (!creds) {
    return NextResponse.redirect(
      new URL("/settings/github?error=github_app_not_configured", baseUrl),
    );
  }

  const installState = await createInstallState();
  const installUrl = `https://github.com/apps/${encodeURIComponent(creds.slug)}/installations/new?state=${encodeURIComponent(installState)}`;
  return NextResponse.redirect(installUrl);
}
