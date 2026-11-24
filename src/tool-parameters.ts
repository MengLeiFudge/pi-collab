import { Type } from "typebox";
import { commands } from "./protocol.ts";
import type { Command } from "./protocol.ts";
import type { TSchema } from "typebox";

const closed = { additionalProperties: false };
const task_id = Type.String({ description: "目标房间 ID。" });
const detail = Type.String({ description: "房间说明及共享计划。" });
const offset = Type.Integer({ minimum: 0, description: "续页位置，沿用查询结果中的 next。" });
const retry = Type.Optional(Type.Object({
  request_id: Type.String({ minLength: 1, description: "原调用结果的请求 ID。" }),
  database_id: Type.String({ minLength: 1, description: "原调用结果的数据库 ID。" }),
  generation: Type.String({ minLength: 1, description: "原调用结果的数据库世代。" }),
}, { ...closed, description: "仅在写入结果不确定、核对后仍需重试时填写。" }));

function operation(command: Command, input: TSchema) {
  return Type.Object({ command: Type.Literal(command), input, ...(command === "query" ? {} : { retry }) }, closed);
}

const operations = Type.Union([
  operation("create", Type.Object({ title: Type.String({ description: "房间名。" }), detail: Type.Optional(detail) }, closed)),
  operation("join", Type.Object({ task_id }, closed)),
  operation("leave", Type.Optional(Type.Object({ task_id: Type.Optional(task_id) }, closed))),
  operation("query", Type.Object({
    target: Type.Literal("room"), topic: Type.Optional(Type.String({ description: "按房间主题筛选。" })), offset: Type.Optional(offset),
  }, closed)),
  operation("query", Type.Object({
    target: Type.Literal("room"), task_id, include_detail: Type.Optional(Type.Boolean({ description: "同时读取共享计划和 revision。" })),
  }, closed)),
  operation("query", Type.Object({
    target: Type.Literal("message"), task_id: Type.Optional(task_id),
    author: Type.Optional(Type.String({ description: "作者的完整会话 ID。" })),
    keyword: Type.Optional(Type.String({ description: "消息关键词。" })),
    before: Type.Optional(Type.Integer({ minimum: 0, description: "查询更早的消息时沿用 next 中的 before。" })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "消息历史每页条数。" })),
  }, closed)),
  operation("query", Type.Object({
    target: Type.Literal("message"), task_id: Type.Optional(task_id),
    message_id: Type.String({ description: "展开单条消息的 ID。" }), offset: Type.Optional(offset),
  }, closed)),
  operation("send", Type.Object({
    task_id: Type.Optional(task_id),
    to: Type.Union([Type.Literal("all"), Type.Array(Type.String(), { minItems: 1 })], { description: "房间全员或收件人的完整会话 ID 列表。" }),
    text: Type.String({ description: "消息正文。" }), reply_to: Type.Optional(Type.String({ description: "所回复的消息 ID。" })),
  }, closed)),
  operation("update", Type.Object({
    target: Type.Literal("room"), task_id: Type.Optional(task_id), detail,
    base_revision: Type.String({ description: "查询到的 revision。" }),
  }, closed)),
]);

export const toolParameters = Type.Object({
  command: Type.Unsafe({ type: "string", enum: [...commands] }),
  input: Type.Optional(Type.Object({}, { description: "仅填写所选操作的参数。" })),
  retry,
}, { ...closed, anyOf: operations.anyOf });
