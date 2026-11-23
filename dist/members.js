import { bindSession, findSession, sessionName } from "./identity.js";
import { newId, object, requireValue, text } from "./protocol.js";
export function selectedModel(request) {
    const value = object(request.model, "model");
    return { name: text(value.name, "model.name", 512), provider: text(value.provider, "model.provider", 256), id: text(value.id, "model.id", 256) };
}
export function roomMembers(store, task) {
    return store.all(`SELECT m.id,m.name,s.short_id,s.session_id FROM member_sessions s
    JOIN members m ON m.id=s.member_id WHERE s.task_id=? AND s.joined=1 ORDER BY m.name,m.id`, task.id);
}
export function requireMember(store, task, request) {
    const member = store.one(`SELECT m.id,m.name,s.short_id,s.session_id FROM member_sessions s
    JOIN members m ON m.id=s.member_id WHERE s.task_id=? AND s.session_id=? AND s.joined=1`, task.id, request.session_id);
    requireValue(member, "JOIN_REQUIRED", "请先加入房间");
    return member;
}
export function joinRoom(store, task, request) {
    const model = selectedModel(request);
    const now = new Date().toISOString();
    let bound = findSession(store.db, task.id, request.session_id);
    if (!bound) {
        const id = newId();
        store.run("INSERT INTO members(id,task_id,name,model,joined_at,updated_at) VALUES(?,?,?,?,?,?)", id, task.id, id, JSON.stringify(model), now, now);
        bound = bindSession(store.db, task.id, request.session_id, id);
    }
    const name = sessionName(model.name, bound.short_id);
    store.run("UPDATE member_sessions SET joined=1 WHERE member_id=?", bound.member_id);
    const rooms = store.all("SELECT member_id,short_id FROM member_sessions WHERE session_id=? AND joined=1", request.session_id);
    for (const room of rooms) {
        store.run("UPDATE members SET name=?,model=?,updated_at=? WHERE id=?", sessionName(model.name, room.short_id), JSON.stringify(model), now, room.member_id);
    }
    return { id: bound.member_id, name, short_id: bound.short_id, session_id: bound.session_id };
}
export function authorFor(request, member) {
    const model = selectedModel(request);
    return JSON.stringify({ client: request.client, session_id: request.session_id, member_id: member.id, model,
        name: sessionName(model.name, member.short_id) });
}
export function publicAuthor(raw) {
    const author = JSON.parse(raw);
    return { ...author, name: author.kind === "external" ? author.name : author.name ?? sessionName(author.model?.name ?? "未知模型", author.session_id.slice(-8)) };
}
