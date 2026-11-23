import { acknowledge, queryMessages, readInbox, sendMessage } from "./chat.ts";
import { createRoom } from "./creation.ts";
import { Store } from "./database.ts";
import type { Revision, Task } from "./database.ts";
import { maintain, routineBackup } from "./maintenance.ts";
import { authorFor, joinRoom, requireMember, roomMembers } from "./members.ts";
import { readPresence } from "./presence.ts";
import type { DatabaseIdentity } from "./presence.ts";
import { canonical, choice, CollabError, commands, digest, flag, integer, newId, object, requireValue, text, uuid } from "./protocol.ts";
import type { Request } from "./protocol.ts";
import { resolveProject } from "./routing.ts";
import { notifyCommitted } from "./signals.ts";

export function requestFrom(value: unknown, command: string): Request {
  const input = object(value, "request");
  const name = choice(command, "command", [...commands, "connect", "inbox", "ack", "maintain"]);
  if (name === "maintain") return { ...input, command: name, client: "maintenance", session_id: "maintenance" };
  return { ...input, command: name, client: choice(input.client, "client", ["pi"]), session_id: text(input.session_id, "session_id", 256) };
}

function revision(store: Store, task: Task): Revision {
  return store.one<Revision>("SELECT * FROM revisions WHERE id=? AND task_id=?", task.current_revision, task.id)!;
}

function directoryIdentity(store: Store): DatabaseIdentity {
  const { database_id, generation } = store.gate();
  return { database_id, generation };
}

function joinedRooms(store: Store, sessionId: string): string[] {
  return store.all<{ task_id: string }>("SELECT task_id FROM member_sessions WHERE session_id=? AND joined=1", sessionId).map(row => row.task_id);
}

function roomDetails(store: Store, task: Task, identity: DatabaseIdentity, includeDetail: boolean) {
  const version = revision(store, task);
  const now = Date.now();
  const members = roomMembers(store, task).map(member => ({ ...member, ...readPresence(identity, member.session_id, now) }));
  return { task_id: task.id, title: version.title, members, ...(includeDetail ? { detail: version.body, revision: version.id } : {}) };
}

function listRooms(store: Store, request: Request, identity: DatabaseIdentity) {
  const topic = request.topic === undefined ? null : text(request.topic, "topic", 512);
  const offset = integer(request.offset, "offset", 0);
  const rows = store.all<{ task_id: string; title: string; project: string; exact: number }>(`SELECT t.id AS task_id,v.title,p.root AS project,
    coalesce(v.title=?,0) AS exact FROM tasks t JOIN revisions v ON v.id=t.current_revision JOIN projects p ON p.id=t.project_id
    WHERE (? IS NULL OR instr(lower(v.title),lower(?))>0) ORDER BY exact DESC,v.title,t.id LIMIT 21 OFFSET ?`, topic, topic, topic, offset);
  const now = Date.now();
  const rooms = rows.slice(0, 20).map(room => ({ ...room, exact: !!room.exact,
    online: roomMembers(store, store.task(room.task_id)).filter(member => readPresence(identity, member.session_id, now).status !== "offline").length }));
  return { rooms, next: rows.length > 20 ? { target: "room", offset: offset + 20, ...(topic ? { topic } : {}) } : null };
}

function updatePlan(store: Store, task: Task, request: Request) {
  choice(request.target, "target", ["room"]);
  const member = requireMember(store, task, request);
  const before = revision(store, task);
  requireValue(uuid(request.base_revision, "base_revision") === before.id, "VERSION_CONFLICT", "共享计划已经更新，请重新读取", { revision: before.id });
  const body = text(request.detail, "detail", 2 * 1024 * 1024, true);
  const id = newId();
  const author = authorFor(request, member);
  const event = store.event(task, "updated", id, before.title, author);
  store.run("INSERT INTO revisions VALUES(?,?,?,?,?,?,?,?,?,?)", id, task.id, before.version + 1, event.seq,
    before.title, before.summary, before.status, body, author, new Date().toISOString());
  store.run("UPDATE tasks SET current_revision=? WHERE id=?", id, task.id);
  return { revision: id };
}

function mutateRoom(store: Store, task: Task, request: Request) {
  const meta = store.guard(request, task, true);
  const id = uuid(request.request_id, "request_id");
  const { database_id: _database, generation: _generation, request_id: _id, ...operation } = request;
  const fingerprint = digest(canonical(operation));
  const keys = [task.id, meta.generation, request.client, request.session_id, id];
  const prior = store.one<{ fingerprint: string; result: string }>(
    "SELECT fingerprint,result FROM requests WHERE task_id=? AND generation=? AND client=? AND session_id=? AND request_id=?", ...keys);
  if (prior) {
    requireValue(prior.fingerprint === fingerprint, "REQUEST_CONFLICT", "request_id 已用于不同操作");
    if (request.command === "join") requireMember(store, task, request);
    return JSON.parse(prior.result) as Record<string, unknown>;
  }
  let result: Record<string, unknown>;
  switch (request.command) {
    case "join": result = { member: joinRoom(store, task, request), title: revision(store, task).title }; break;
    case "leave": {
      const member = requireMember(store, task, request);
      store.run("UPDATE member_sessions SET joined=0 WHERE member_id=?", member.id);
      result = { left: true };
      break;
    }
    case "send": result = sendMessage(store, task, request, requireMember(store, task, request)); break;
    case "update": result = updatePlan(store, task, request); break;
    default: throw new Error(`不支持的房间操作 ${request.command}`);
  }
  store.run("INSERT INTO requests VALUES(?,?,?,?,?,?,?)", ...keys, fingerprint, JSON.stringify(result));
  return result;
}

export async function execute(request: Request): Promise<Record<string, unknown>> {
  const command = request.command;
  let store: Store;
  try { store = new Store(command === "connect" && flag(request, "prepare_creation")); }
  catch (error) {
    if (command === "query" && request.target === "room" && request.task_id === undefined &&
      error instanceof CollabError && error.code === "NOT_INITIALIZED" && error.message.includes("尚未初始化")) return { ok: true, rooms: [], next: null };
    throw error;
  }
  try {
    if (command === "maintain") {
      const result = await maintain(store, request);
      const warnings = [...store.warnings, ...(["restore", "recover"].includes(String(request.action)) ? notifyCommitted(store.directory) : [])];
      return { ok: true, ...result, ...(warnings.length ? { warnings } : {}) };
    }
    const location = command === "create" ? resolveProject(store, request) : undefined;
    const mutation = command === "create" || command === "join" || command === "leave" || command === "send" || command === "update";
    const result = store.atomic(mutation || command === "ack", () => {
      const identity = directoryIdentity(store);
      if (command === "connect") return { ...identity, joined: joinedRooms(store, request.session_id) };
      if (command === "inbox" || command === "ack") {
        requireValue(request.database_id === identity.database_id && request.generation === identity.generation,
          "GENERATION_CHANGED", "数据库已变化，请重新连接后收件");
        if (command === "ack") {
          acknowledge(store, request);
          return identity;
        }
        return { ...identity, ...readInbox(store, request) };
      }
      if (command === "create") {
        const { task, created } = createRoom(store, request, location!);
        const member = created ? joinRoom(store, task, request) : requireMember(store, task, request);
        return { ...identity, task_id: task.id, title: revision(store, task).title, member };
      }
      if (command === "query") {
        const target = choice(request.target, "target", ["room", "message"]);
        if (target === "room" && request.task_id === undefined) return { ...identity, ...listRooms(store, request, identity) };
        const task = store.task(uuid(request.task_id, "task_id"));
        if (target === "room") return { ...identity, ...roomDetails(store, task, identity, flag(request, "include_detail")) };
        requireMember(store, task, request);
        return { ...identity, task_id: task.id, ...queryMessages(store, task, request) };
      }
      const task = store.task(uuid(request.task_id, "task_id"));
      return { ...identity, task_id: task.id, ...mutateRoom(store, task, request) };
    });
    const warnings = mutation ? [...notifyCommitted(store.directory), ...routineBackup(store)] : [];
    return { ok: true, ...result, ...(mutation ? { request_id: request.request_id } : {}), ...(warnings.length ? { warnings } : {}) };
  } finally { store.close(); }
}
