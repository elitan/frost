import { db } from "@/lib/db";
import { streamContainerLogs } from "@/lib/docker";
import { parseLogTailParam } from "@/lib/request-utils";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const url = new URL(request.url);
  const tail = parseLogTailParam(url.searchParams.get("tail"));
  const replicaFilter = url.searchParams.get("replica");

  const deployment = await db
    .selectFrom("deployments")
    .select(["containerId", "status"])
    .where("id", "=", id)
    .executeTakeFirst();

  if (!deployment) {
    return new Response("Deployment not found", { status: 404 });
  }

  const replicas = await db
    .selectFrom("replicas")
    .select(["containerId", "replicaIndex"])
    .where("deploymentId", "=", id)
    .where("status", "=", "running")
    .where("containerId", "is not", null)
    .orderBy("replicaIndex", "asc")
    .execute();

  type ReplicaContainer = { containerId: string; index: number };
  let containers: ReplicaContainer[];

  if (replicas.length > 0) {
    containers = replicas
      .filter(
        (r): r is typeof r & { containerId: string } => r.containerId !== null,
      )
      .map((r) => ({ containerId: r.containerId, index: r.replicaIndex }));

    if (replicaFilter !== null) {
      if (!/^\d+$/.test(replicaFilter)) {
        return new Response("Invalid replica parameter", { status: 400 });
      }
      const filterIdx = Number.parseInt(replicaFilter, 10);
      containers = containers.filter((c) => c.index === filterIdx);
    }
  } else if (deployment.containerId) {
    containers = [{ containerId: deployment.containerId, index: 0 }];
  } else {
    return new Response("Container not found", { status: 404 });
  }

  if (containers.length === 0) {
    return new Response("Replica not found", { status: 404 });
  }

  const multiReplica = replicas.length > 1 && replicaFilter === null;
  const encoder = new TextEncoder();
  let stopped = false;
  const stopFns: (() => void)[] = [];

  const stream = new ReadableStream({
    start(controller) {
      if (request.signal.aborted) {
        stopped = true;
        try {
          controller.close();
        } catch {}
        return;
      }

      let openCount = containers.length;

      function closeAll(): void {
        if (stopped) return;
        stopped = true;
        for (const fn of stopFns) fn();
        try {
          controller.close();
        } catch {
          // already closed
        }
      }

      function safeEnqueue(payload: Uint8Array): void {
        if (stopped) return;
        try {
          controller.enqueue(payload);
        } catch {
          closeAll();
        }
      }

      for (const container of containers) {
        const { stop } = streamContainerLogs(container.containerId, {
          tail,
          timestamps: true,
          onData(line) {
            const prefixed = multiReplica
              ? `[replica-${container.index}] ${line}`
              : line;
            safeEnqueue(
              encoder.encode(`data: ${JSON.stringify(prefixed)}\n\n`),
            );
          },
          onError(err) {
            safeEnqueue(
              encoder.encode(
                `data: ${JSON.stringify({ error: err.message })}\n\n`,
              ),
            );
          },
          onClose() {
            if (stopped) return;
            openCount -= 1;
            if (openCount <= 0) {
              closeAll();
            }
          },
        });
        stopFns.push(stop);
      }

      request.signal.addEventListener("abort", closeAll, { once: true });
    },
    cancel() {
      stopped = true;
      for (const fn of stopFns) fn();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
