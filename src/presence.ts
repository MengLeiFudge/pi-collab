import { mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { canonical, digest, newId } from "./protocol.ts";
import { atomicFile } from "./routing.ts";
import { dataDirectory } from "./signals.ts";

export const heartbeatMs = 3_000;
const offlineAfterMs = 10_000;

export interface DatabaseIdentity { database_id: string; generation: string }
interface Heartbeat { at: number; working_since: number | null }
export interface Presence { status: "offline" | "idle" | "working"; working_ms?: number }

function directory(identity: DatabaseIdentity, sessionId: string): string {
  return join(dataDirectory(), "presence", digest(canonical([identity.database_id, identity.generation, sessionId])));
}

function beats(path: string): { file: string; beat: Heartbeat }[] {
  let names: string[];
  try { names = readdirSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return names.filter(name => /^[a-f0-9-]{36}\.json$/.test(name)).flatMap(name => {
    const file = join(path, name);
    try {
      const beat = JSON.parse(readFileSync(file, "utf8")) as Heartbeat;
      return Number.isFinite(beat?.at) && (beat.working_since === null || Number.isFinite(beat.working_since)) ? [{ file, beat }] : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return [];
      throw error;
    }
  });
}

export function readPresence(identity: DatabaseIdentity, sessionId: string, now: number): Presence {
  const live = beats(directory(identity, sessionId)).filter(({ beat }) => now - beat.at < offlineAfterMs);
  const working = live.flatMap(({ beat }) => beat.working_since === null ? [] : [beat.working_since]);
  if (working.length) return { status: "working", working_ms: Math.max(0, now - Math.min(...working)) };
  return { status: live.length ? "idle" : "offline" };
}

function remove(file: string): void {
  try { unlinkSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

/** 每个运行实例独占自己的心跳文件，关窗时只移除自己的记录。 */
export function openPresence(identity: DatabaseIdentity, sessionId: string): { write(workingSince: number | null): void; close(): void } {
  const path = directory(identity, sessionId);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const now = Date.now();
  for (const { file, beat } of beats(path)) if (now - beat.at > offlineAfterMs * 6) remove(file);
  const file = join(path, `${newId()}.json`);
  return {
    write(workingSince) { atomicFile(file, JSON.stringify({ at: Date.now(), working_since: workingSince })); },
    close() { remove(file); },
  };
}
