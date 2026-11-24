import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { createAdapter } from "./adapter.js";
import { roomCommand } from "./menu.js";
import { ProcessRunner, nodeExecutable } from "./processes.js";
import { CollabError, commands, newId, requireValue } from "./protocol.js";
import { registerReceiver } from "./receiver.js";
import { registerRendering, toolRenderers } from "./rendering.js";
import { agentDirectory } from "./signals.js";
export default function collabExtension(pi) {
    requireValue(typeof pi.registerEntryRenderer === "function", "HOST_VERSION", "pi-collab 需要 Pi 1.5.2 或更新版本");
    const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
    const runner = new ProcessRunner();
    const invoke = async (command, input, ctx, signal) => {
        const model = ctx.model?.name ? { name: ctx.model.name, provider: ctx.model.provider, id: ctx.model.id } : undefined;
        const output = await runner.run(nodeExecutable(), [cli, command], {
            cwd: ctx.cwd, env: { ...process.env, PI_CODING_AGENT_DIR: agentDirectory },
            input: JSON.stringify({ ...input, client: "pi", session_id: ctx.sessionManager.getSessionId(), model }),
            signal, timeout: 15_000, maxBytes: 16 * 1024 * 1024,
        });
        let result;
        try {
            result = JSON.parse(output.stdout);
        }
        catch {
            throw new CollabError("CLI", output.stderr || "协作板子进程返回了无效结果");
        }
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
        ...toolRenderers,
        name: "collab", label: "Collab",
        description: "本机 Pi 协作板。query 查房间和消息，create 建房并加入，join 加入指定房间，leave 退出当前房间，send 定向发消息，update 更新共享计划。",
        promptSnippet: "管理本机协作房间，发送定向消息和查阅共享计划。",
        promptGuidelines: ["collab 发消息时简短写明结果、必要引用和接下来要做的事。需要别人继续时，直接发给相关会话。"],
        exposure: "model-only",
        executionMode: "sequential",
        parameters: Type.Object({
            command: Type.Unsafe({ type: "string", enum: [...commands] }),
            input: Type.Optional(Type.Object({
                target: Type.Optional(Type.Unsafe({ type: "string", enum: ["room", "message"], description: "query 的查询对象。update 用 room。" })),
                task_id: Type.Optional(Type.String({ description: "房间 ID。普通 join 只传此字段。query 查房时省略则列出房间。" })),
                topic: Type.Optional(Type.String({ description: "query 查房间列表时的主题筛选。" })),
                include_detail: Type.Optional(Type.Boolean({ description: "query 查指定房间时，同时读取共享计划与 revision。" })),
                title: Type.Optional(Type.String({ description: "create 的房间名。" })),
                detail: Type.Optional(Type.String({ description: "create 或 update 的完整房间说明及共享计划。" })),
                base_revision: Type.Optional(Type.String({ description: "update 时传查询到的 revision。" })),
                to: Type.Optional(Type.Union([Type.Literal("all"), Type.Array(Type.String(), { minItems: 1 })], { description: "send 必填。房间全员或从 room 查询取得的完整会话 ID 列表。" })),
                text: Type.Optional(Type.String({ description: "send 的正文。" })),
                reply_to: Type.Optional(Type.String({ description: "send 所回复的消息 ID。" })),
                message_id: Type.Optional(Type.String({ description: "query 展开单条消息。" })),
                author: Type.Optional(Type.String({ description: "query 搜索消息时的作者会话 ID。" })),
                keyword: Type.Optional(Type.String({ description: "query 搜索消息的关键词。" })),
                before: Type.Optional(Type.Integer({ minimum: 0, description: "查询消息列表时按 next 的值往前翻页。" })),
                offset: Type.Optional(Type.Integer({ minimum: 0, description: "列表或消息正文的续页位置，沿用 next。" })),
                limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "消息历史每页条数。" })),
                request_id: Type.Optional(Type.String({ description: "仅重试结果不确定的写入时填写。与 database_id、generation 一起沿用原结果的值。" })),
                database_id: Type.Optional(Type.String({ description: "仅重试时填写原结果中的数据库 ID。" })),
                generation: Type.Optional(Type.String({ description: "仅重试时填写原结果中的数据库世代。" })),
            })),
        }),
        async execute(callId, params, signal, _onUpdate, ctx) { return run(callId, params, ctx, signal); },
    });
    pi.on("model_select", async (_event, ctx) => {
        const room = receiver.selected();
        if (room && ctx.model?.name)
            await run(newId(), { command: "join", input: { task_id: room.task_id } }, ctx);
    });
    pi.on("session_shutdown", () => { runner.stop(); });
}
