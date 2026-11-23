import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CollabError, failure, requireValue } from "./protocol.ts";
import type { Command } from "./protocol.ts";
import type { DatabaseIdentity } from "./presence.ts";
import type { Invoke, Selection, registerReceiver } from "./receiver.ts";

export interface AdapterRequest { command: Command; input?: Record<string, unknown> }

function requestId(sessionId: string, callId: string): string {
  const bytes = createHash("sha256").update(`${sessionId}\0${callId}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 0x80;
  bytes[8] = (bytes[8] & 63) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createAdapter(invoke: Invoke, receiver: ReturnType<typeof registerReceiver>) {
  return async (callId: string, request: AdapterRequest, ctx: ExtensionContext, signal?: AbortSignal) => {
    const sessionId = ctx.sessionManager.getSessionId();
    const command = request.command;
    const input = { ...request.input };
    const selected = receiver.selected();
    const roomRequired = command === "leave" || command === "send" || command === "update" || command === "query" && input.target === "message";
    if (roomRequired) input.task_id ??= selected?.task_id;
    const explicitRetry = input.request_id !== undefined;
    if (command !== "query") input.request_id ??= requestId(sessionId, callId);
    try {
      requireValue(!roomRequired || input.task_id, "JOIN_REQUIRED", "请先加入房间或传入房间 ID");
      if (command !== "query") {
        if (explicitRetry) requireValue(input.database_id && input.generation, "INPUT", "重试时传回原请求的 database_id 和 generation");
        else {
          let identity: DatabaseIdentity | undefined = receiver.connected();
          if (!identity) identity = await invoke("connect", command === "create" ? { prepare_creation: true } : {}, ctx, signal) as unknown as DatabaseIdentity;
          input.database_id = identity.database_id;
          input.generation = identity.generation;
        }
      }
      if (command === "create") {
        input.project_root = ctx.cwd;
        input.detail ??= "";
      }
      const result = await invoke(command, input, ctx, signal);
      receiver.contextValid(ctx, sessionId);
      if (command === "create" || command === "join") receiver.joined(ctx, result as unknown as Selection);
      if (command === "leave") receiver.left(ctx, String(input.task_id));
      if (command === "send") receiver.refresh();
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: { command, result } };
    } catch (error) {
      if (error instanceof CollabError && error.code === "GENERATION_CHANGED") receiver.refresh();
      const result = { ...failure(error), ...(input.request_id && input.database_id && input.generation ? {
        request_id: input.request_id, database_id: input.database_id, generation: input.generation,
      } : {}) };
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: { command, result }, isError: true };
    }
  };
}
