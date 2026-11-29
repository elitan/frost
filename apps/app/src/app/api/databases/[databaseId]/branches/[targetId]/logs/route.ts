import { streamDatabaseTargetLogs } from "@/lib/database-target-logs";
import { parseLogTailParam } from "@/lib/request-utils";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ databaseId: string; targetId: string }> },
) {
  const { databaseId, targetId } = await params;
  const url = new URL(request.url);
  const tail = parseLogTailParam(url.searchParams.get("tail"));

  return streamDatabaseTargetLogs({
    databaseId,
    targetId,
    tail,
    request,
    requireBranchAlias: true,
  });
}
