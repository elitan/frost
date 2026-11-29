import { subscribeBuildLogChunks } from "@/lib/build-log-stream";
import { db } from "@/lib/db";
import { isActiveDeploymentStatus } from "@/lib/deployment-statuses";

function encodeData(encoder: TextEncoder, value: string): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(value)}\n\n`);
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const deployment = await db
    .selectFrom("deployments")
    .select(["status", "buildLog"])
    .where("id", "=", id)
    .executeTakeFirst();

  if (!deployment) {
    return new Response("Deployment not found", { status: 404 });
  }

  const encoder = new TextEncoder();
  let cleanup = function cleanup() {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let stopped = false;
      let lineBuffer = "";
      let heartbeat: ReturnType<typeof setInterval> | null = null;

      function safeEnqueue(payload: Uint8Array): boolean {
        if (stopped) return false;
        try {
          controller.enqueue(payload);
          return true;
        } catch {
          stop(false);
          return false;
        }
      }

      function pushChunk(chunk: string): void {
        if (!chunk || stopped) return;
        lineBuffer += chunk;
        const lines = lineBuffer.split("\n");
        lineBuffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!safeEnqueue(encodeData(encoder, line))) return;
        }
      }

      function handleAbort(): void {
        stop(false);
      }

      const unsubscribe = subscribeBuildLogChunks(id, function onChunk(chunk) {
        if (stopped) return;
        pushChunk(chunk);
      });

      function stop(flushBuffer: boolean): void {
        if (stopped) return;
        stopped = true;
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        unsubscribe();
        request.signal.removeEventListener("abort", handleAbort);
        if (flushBuffer && lineBuffer) {
          try {
            controller.enqueue(encodeData(encoder, lineBuffer));
          } catch {}
          lineBuffer = "";
        }
        try {
          controller.close();
        } catch {}
      }

      if (request.signal.aborted) {
        stop(false);
        cleanup = () => stop(false);
        return;
      }

      pushChunk(deployment.buildLog ?? "");

      request.signal.addEventListener("abort", handleAbort, { once: true });

      if (isActiveDeploymentStatus(deployment.status)) {
        heartbeat = setInterval(function sendHeartbeat() {
          if (stopped) return;
          safeEnqueue(encoder.encode(": ping\n\n"));
        }, 15000);
      } else {
        stop(true);
      }

      cleanup = () => stop(false);
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
