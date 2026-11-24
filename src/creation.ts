import type { Store, Task } from "./database.ts";
import { canonical, digest, newId, requireValue, text, uuid } from "./protocol.ts";
import type { Request } from "./protocol.ts";
import { registerProject } from "./routing.ts";
import type { ProjectLocation } from "./routing.ts";
import { selectedModel } from "./members.ts";

export function createRoom(store: Store, request: Request, location: ProjectLocation): { task: Task; created: boolean } {
  const meta = store.gate();
  requireValue(request.database_id === meta.database_id && request.generation === meta.generation,
    "GENERATION_CHANGED", "数据库已变化，请核对原建房请求");
  const requestId = uuid(request.request_id, "request_id");
  const model = selectedModel(request);
  const title = text(request.title, "title", 512);
  const detail = request.detail === undefined ? "" : text(request.detail, "detail", 2 * 1024 * 1024, true);
  const fingerprint = digest(canonical({ location, title, detail, model }));
  const keys = [meta.generation, request.client, request.session_id, requestId];
  const prior = store.one<{ fingerprint: string; task_id: string }>(
    "SELECT fingerprint,task_id FROM creation_requests WHERE generation=? AND client=? AND session_id=? AND request_id=?", ...keys);
  if (prior) {
    requireValue(prior.fingerprint === fingerprint, "REQUEST_CONFLICT", "建房 request_id 已用于其他内容");
    return { task: store.task(prior.task_id), created: false };
  }
  const projectId = registerProject(store, location);
  const id = newId();
  const revision = newId();
  const author = JSON.stringify({ client: request.client, session_id: request.session_id, model });
  store.run("INSERT INTO tasks VALUES(?,?,?,0)", id, projectId, revision);
  const task = store.task(id);
  const event = store.event(task, "created", revision, title, author);
  store.run("INSERT INTO revisions VALUES(?,?,?,?,?,?,?,?,?,?)", revision, id, 1, event.seq, title, title, "in-progress", detail, author, new Date().toISOString());
  store.run(`INSERT INTO creation_requests(generation,client,session_id,request_id,fingerprint,task_id,created)
    VALUES(?,?,?,?,?,?,1)`, ...keys, fingerprint, id);
  return { task: store.task(id), created: true };
}
