import { CollabError } from "./protocol.ts";
import type { Presence } from "./presence.ts";
import type { Invoke, Selection } from "./receiver.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

interface RoomRow { title: string; project: string; online: number }
interface Member extends Presence { name: string }

function memberStatus(member: Member): string {
  if (member.status === "offline") return "离线";
  if (member.status === "idle") return "空闲";
  const seconds = Math.floor((member.working_ms ?? 0) / 1000);
  return seconds < 60 ? `工作中 · ${seconds} 秒` : `工作中 · ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

export function roomCommand(pi: ExtensionAPI, invoke: Invoke, currentRoom: () => Selection | undefined) {
  return async (args: string, ctx: ExtensionContext): Promise<void> => {
    if (args.trim()) {
      ctx.ui.notify("用 /collab 查看房间。建房、加入和退房可直接告诉 AI。", "info");
      return;
    }
    try {
      const selected = currentRoom();
      if (selected) {
        const info = await invoke("query", { target: "room", task_id: selected.task_id }, ctx) as unknown as { title: string; members: Member[] };
        pi.appendEntry("collab.view", [info.title, ...info.members.map(member => `${member.name} · ${memberStatus(member)}`)].join("\n"));
        return;
      }
      const lines: string[] = [];
      let next: Record<string, unknown> | null = { target: "room" };
      do {
        const page = await invoke("query", next, ctx) as unknown as { rooms: RoomRow[]; next: Record<string, unknown> | null };
        for (const room of page.rooms) lines.push(`${room.title} · ${room.project} · ${room.online} 人在线`);
        next = page.next;
      } while (next);
      pi.appendEntry("collab.view", lines.length ? lines.join("\n") : "暂无协作房间");
    } catch (error) {
      if (error instanceof CollabError && error.code === "NOT_INITIALIZED") pi.appendEntry("collab.view", "暂无协作房间");
      else ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
    }
  };
}
