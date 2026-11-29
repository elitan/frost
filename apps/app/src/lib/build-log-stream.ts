import { EventEmitter } from "node:events";

const globalBuildLogState = globalThis as typeof globalThis & {
  __frostBuildLogEmitter?: EventEmitter;
};

if (!globalBuildLogState.__frostBuildLogEmitter) {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  globalBuildLogState.__frostBuildLogEmitter = emitter;
}

const buildLogEmitter = globalBuildLogState.__frostBuildLogEmitter;

function getEventName(deploymentId: string): string {
  return `build-log:${deploymentId}`;
}

export function emitBuildLogChunk(deploymentId: string, chunk: string): void {
  if (!chunk) return;
  buildLogEmitter.emit(getEventName(deploymentId), chunk);
}

export function subscribeBuildLogChunks(
  deploymentId: string,
  listener: (chunk: string) => void,
): () => void {
  const eventName = getEventName(deploymentId);
  buildLogEmitter.on(eventName, listener);
  return function unsubscribe(): void {
    buildLogEmitter.off(eventName, listener);
  };
}
