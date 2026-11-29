import { fileURLToPath } from "node:url";
import { toolParameters } from "./tool-parameters.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAdapter } from "./adapter.ts";
import type { AdapterRequest } from "./adapter.ts";
import { roomCommand } from "./menu.ts";
import { ProcessRunner, nodeExecutable } from "./processes.ts";
import { CollabError, newId, requireValue } from "./protocol.ts";
import { registerReceiver } from "./receiver.ts";
import type { Invoke } from "./receiver.ts";
import { registerRendering, registerToolRendering } from "./rendering.ts";
import { agentDirectory } from "./signals.ts";

export default function collabExtension(pi: ExtensionAPI): void {
  const disabled = (process.env.PI_COLLAB_DISABLE ?? "").trim().toLowerCase();
  if (disabled === "1" || disabled === "true" || disabled === "yes") return;
  requireValue(typeof pi.registerEntryRenderer === "function", "HOST_VERSION", "pi-collab 需要 Pi 1.5.2 或更新版本");
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  const runner = new ProcessRunner();
  const invoke: Invoke = async (command, input, ctx, signal) => {
    const model = ctx.model?.name ? { name: ctx.model.name, provider: ctx.model.provider, id: ctx.model.id } : undefined;
    const output = await runner.run(nodeExecutable(), [cli, command], {
      cwd: ctx.cwd, env: { ...process.env, PI_CODING_AGENT_DIR: agentDirectory },
      input: JSON.stringify({ ...input, client: "pi", session_id: ctx.sessionManager.getSessionId(), model }),
      signal, timeout: 15_000, maxBytes: 16 * 1024 * 1024,
    });
    let result;
    try { result = JSON.parse(output.stdout); }
    catch { throw new CollabError("CLI", output.stderr || "协作板子进程返回了无效结果"); }
    if (result?.ok === false) {
      const { code, message, ...info } = result.error;
      throw new CollabError(code, message, info);
    }
    requireValue(output.code === 0 && result?.ok === true, "CLI", output.stderr || "协作板子进程执行失败");
    return result;
  };

  registerRendering(pi);
  const receiver = registerReceiver(pi, invoke);
  const run = createAdapter(invoke, receiver);
  pi.registerCommand("collab", { description: "查看协作房间列表或当前房间成员", handler: roomCommand(pi, invoke, receiver.selected) });
  pi.registerTool({
    ...registerToolRendering(pi),
    name: "collab", label: "Collab",
    description: "本机 Pi 协作板。query 查房间和消息，create 建房并加入，join 加入指定房间，leave 退出当前房间，send 定向发消息，update 更新共享计划。",
    promptSnippet: "管理本机协作房间，发送定向消息和查阅共享计划。",
    promptGuidelines: ["collab 发消息时简短写明结果、必要引用和接下来要做的事。需要别人继续时，直接发给相关会话。"],
    exposure: "model-only",
    executionMode: "sequential",
    parameters: toolParameters,
    async execute(callId, params, signal, _onUpdate, ctx) { return run(callId, params as AdapterRequest, ctx, signal); },
  });
  pi.on("model_select", async (_event, ctx) => {
    const room = receiver.selected();
    if (room && ctx.model?.name) await run(newId(), { command: "join", input: { task_id: room.task_id } }, ctx);
  });
  pi.on("session_shutdown", () => { runner.stop(); });
}
