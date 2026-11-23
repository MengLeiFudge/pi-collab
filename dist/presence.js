import { mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { canonical, digest, newId } from "./protocol.js";
import { atomicFile } from "./routing.js";
import { dataDirectory } from "./signals.js";
export const heartbeatMs = 3_000;
const offlineAfterMs = 10_000;
function directory(identity, sessionId) {
    return join(dataDirectory(), "presence", digest(canonical([identity.database_id, identity.generation, sessionId])));
}
function beats(path) {
    let names;
    try {
        names = readdirSync(path);
    }
    catch (error) {
        if (error.code === "ENOENT")
            return [];
        throw error;
    }
    return names.filter(name => /^[a-f0-9-]{36}\.json$/.test(name)).flatMap(name => {
        const file = join(path, name);
        try {
            const beat = JSON.parse(readFileSync(file, "utf8"));
            return Number.isFinite(beat?.at) && (beat.working_since === null || Number.isFinite(beat.working_since)) ? [{ file, beat }] : [];
        }
        catch (error) {
            if (error.code === "ENOENT" || error instanceof SyntaxError)
                return [];
            throw error;
        }
    });
}
export function readPresence(identity, sessionId, now) {
    const live = beats(directory(identity, sessionId)).filter(({ beat }) => now - beat.at < offlineAfterMs);
    const working = live.flatMap(({ beat }) => beat.working_since === null ? [] : [beat.working_since]);
    if (working.length)
        return { status: "working", working_ms: Math.max(0, now - Math.min(...working)) };
    return { status: live.length ? "idle" : "offline" };
}
function remove(file) {
    try {
        unlinkSync(file);
    }
    catch (error) {
        if (error.code !== "ENOENT")
            throw error;
    }
}
/** 每个运行实例独占自己的心跳文件，关窗时只移除自己的记录。 */
export function openPresence(identity, sessionId) {
    const path = directory(identity, sessionId);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const now = Date.now();
    for (const { file, beat } of beats(path))
        if (now - beat.at > offlineAfterMs * 6)
            remove(file);
    const file = join(path, `${newId()}.json`);
    return {
        write(workingSince) { atomicFile(file, JSON.stringify({ at: Date.now(), working_since: workingSince })); },
        close() { remove(file); },
    };
}
