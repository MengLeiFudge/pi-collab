import type { Store, Task } from "./database.ts";
import type { Member } from "./members.ts";
import { authorFor, publicAuthor, roomMembers } from "./members.ts";
import { bodyPage, excerpt, integer, newId, requireValue, text, uuid } from "./protocol.ts";
import type { Request } from "./protocol.ts";

interface Message { id: string; chat_no: number; body: string; author: string; member_id: string; reply_to: string | null; reply_revision: string | null; audience: string; created_at: string }
export interface DeliveryMessage { id: string; title: string; body: string; author: string; reply_to: string | null }

function messageView(row: Message) {
  const { body, author, audience, ...message } = row;
  return { ...message, text: body, author: publicAuthor(author), to: JSON.parse(audience) as unknown };
}

export function sendMessage(store: Store, task: Task, request: Request, sender: Member) {
  const body = text(request.text, "text", 512 * 1024);
  const members = roomMembers(store, task);
  const target = request.to;
  let recipients = members;
  if (target !== "all") {
    requireValue(Array.isArray(target) && target.length > 0, "INPUT", "to 必须是非空会话 ID 列表或 all");
    const ids = [...new Set(target.map(value => text(value, "to", 256)))];
    const bySession = new Map(members.map(member => [member.session_id, member]));
    recipients = ids.map(id => {
      const member = bySession.get(id);
      requireValue(member, "NOT_FOUND", "收件会话不在当前房间", { session_id: id });
      return member;
    });
  }
  const reply = request.reply_to === undefined ? null : uuid(request.reply_to, "reply_to");
  requireValue(!reply || store.one("SELECT id FROM messages WHERE id=? AND task_id=?", reply, task.id), "NOT_FOUND", "原消息不在当前房间");
  const id = newId();
  const author = authorFor(request, sender);
  const summary = excerpt(body);
  const event = store.event(task, "posted", id, summary, author);
  const number = store.one<{ no: number }>("SELECT coalesce(max(chat_no),0)+1 AS no FROM messages WHERE task_id=?", task.id)!.no;
  requireValue(Number.isSafeInteger(number), "SEQUENCE_LIMIT", "消息序号超出上限");
  store.run(`INSERT INTO messages(id,task_id,kind,body,summary,author,reply_to,evidence,event_seq,created_at,chat_no,member_id,audience)
    VALUES(?,?,'message',?,?,?,?,'[]',?,?,?,?,?)`, id, task.id, body, summary, author, reply,
    event.seq, new Date().toISOString(), number, sender.id, JSON.stringify(target === "all" ? "all" : recipients.map(member => member.session_id)));
  for (const member of recipients) {
    // 发件会话已通过工具结果得到自己的消息。
    store.run("INSERT INTO message_recipients VALUES(?,?,?)", id, member.id, member.id === sender.id ? 1 : 0);
  }
  return { message_id: id, chat_no: number, recipients: recipients.map(member => member.session_id) };
}

export function queryMessages(store: Store, task: Task, request: Request) {
  const columns = "id,chat_no,body,author,member_id,reply_to,reply_revision,audience,created_at";
  if (request.message_id !== undefined) {
    const id = uuid(request.message_id, "message_id");
    const row = store.one<Message>(`SELECT ${columns} FROM messages WHERE task_id=? AND id=?`, task.id, id);
    requireValue(row, "NOT_FOUND", "消息不存在", { message_id: id });
    const { text: body, ...message } = messageView(row);
    const page = bodyPage(body, { ...request, limit: 8_192 }, message, 64 * 1024);
    const { body: content, next_offset: next, ...metadata } = page;
    return { message: { ...metadata, text: content }, next: next === null ? null : { target: "message", task_id: task.id, message_id: id, offset: next } };
  }
  const limit = integer(request.limit, "limit", 10, 10);
  requireValue(limit > 0, "INPUT", "limit 至少为 1");
  const latest = store.one<{ no: number }>("SELECT coalesce(max(chat_no),0) AS no FROM messages WHERE task_id=?", task.id)!.no;
  const before = integer(request.before, "before", latest + 1);
  const author = request.author === undefined ? null : text(request.author, "author", 256);
  const keyword = request.keyword === undefined ? null : text(request.keyword, "keyword", 1024);
  const rows = store.all<Message>(`SELECT ${columns} FROM messages WHERE task_id=? AND chat_no<?
    AND (? IS NULL OR json_extract(author,'$.session_id')=?) AND (? IS NULL OR instr(body,?)>0 OR instr(summary,?)>0)
    ORDER BY chat_no DESC LIMIT ?`, task.id, before, author, author, keyword, keyword, keyword, limit + 1);
  const page = rows.slice(0, limit);
  const next = rows.length > limit ? { target: "message", task_id: task.id, before: page.at(-1)!.chat_no, limit,
    ...(author ? { author } : {}), ...(keyword ? { keyword } : {}) } : null;
  return { messages: page.map(row => ({ ...messageView(row), text: row.body.slice(0, 1_500), truncated: row.body.length > 1_500 })).reverse(), next };
}

export function readInbox(store: Store, request: Request): { messages: DeliveryMessage[]; next: number | null; upper: number } {
  const after = integer(request.after_row, "after_row", 0);
  const upper = integer(request.upper, "upper", store.one<{ row: number }>("SELECT coalesce(max(rowid),0) AS row FROM messages")!.row);
  const rows = store.all<DeliveryMessage & { row: number }>(`SELECT m.rowid AS row,m.id,v.title,m.body,m.author,m.reply_to
    FROM member_sessions s JOIN message_recipients d ON d.member_id=s.member_id AND d.delivered=0
    JOIN messages m ON m.id=d.message_id JOIN tasks t ON t.id=m.task_id JOIN revisions v ON v.id=t.current_revision
    WHERE s.session_id=? AND s.joined=1 AND m.rowid>? AND m.rowid<=? ORDER BY m.rowid LIMIT 4`, request.session_id, after, upper);
  return { messages: rows.map(({ row: _row, ...message }) => ({ ...message, author: publicAuthor(message.author).name ?? "未知作者" })),
    next: rows.length === 4 ? rows.at(-1)!.row : null, upper };
}

export function acknowledge(store: Store, request: Request): void {
  requireValue(Array.isArray(request.message_ids) && request.message_ids.length <= 128, "INPUT", "message_ids 最多 128 项");
  const ids = request.message_ids.map(value => uuid(value, "message_ids"));
  store.run(`UPDATE message_recipients SET delivered=1 WHERE delivered=0
    AND member_id IN (SELECT member_id FROM member_sessions WHERE session_id=?)
    AND message_id IN (SELECT value FROM json_each(?))`, request.session_id, JSON.stringify(ids));
}
