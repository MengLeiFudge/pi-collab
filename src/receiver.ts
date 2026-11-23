import { existsSync, watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DeliveryMessage } from "./chat.ts";
import { heartbeatMs, openPresence } from "./presence.ts";
import type { DatabaseIdentity } from "./presence.ts";
import { CollabError, newId, requireValue } from "./protocol.ts";
import { changeSignal, dataDirectory } from "./signals.ts";

export interface Selection extends DatabaseIdentity { task_id: string; title: string }
export type Invoke = (command: string, input: Record<string, unknown>, ctx: ExtensionContext, signal?: AbortSignal) => Promise<Record<string, unknown>>;

interface Receipt extends DatabaseIdentity { id: string; session_id: string; message_ids: string[] }
interface Connection extends DatabaseIdentity { joined: string[] }
interface Pending { receipt: Receipt; queuedAt: number }

function sameDatabase(a?: DatabaseIdentity, b?: DatabaseIdentity): boolean {
  return !!a && !!b && a.database_id === b.database_id && a.generation === b.generation;
}

function selectionFrom(ctx: ExtensionContext): Selection | undefined {
  const id = ctx.sessionManager.getSessionId();
  const entries = ctx.sessionManager.getEntries();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    let raw: unknown;
    if (entry.type === "custom" && ["collab.selection", "collab.state"].includes(entry.customType)) raw = entry.data;
    else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "collab") raw = entry.message.details;
    const details = raw as { session_id?: string; clear_selection?: boolean; selection?: Selection } | undefined;
    if (details?.session_id !== id) continue;
    if (details.clear_selection) return undefined;
    if (details.selection?.task_id) return details.selection;
  }
  return undefined;
}

export function registerReceiver(pi: ExtensionAPI, invoke: Invoke) {
  let ctx: ExtensionContext | undefined;
  let selected: Selection | undefined;
  let connection: Connection | undefined;
  let presence: ReturnType<typeof openPresence> | undefined;
  let workingSince: number | null = null;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let watcher: FSWatcher | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let pending: Pending | undefined;
  let saved: Receipt[] | undefined;
  let dirty = false;
  let epoch = 0;
  let retryMs = 200;
  let lastError: string | undefined;
  let needsConnect = true;

  function report(current: ExtensionContext, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (current.hasUI && message !== lastError) current.ui.notify(`协作板：${message}`, "warning");
    lastError = message;
  }

  function status(current: ExtensionContext): void {
    if (current.hasUI) current.ui.setStatus("collab", selected ? `collab · ${selected.title}` : undefined);
  }

  function stopPresence(): void {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = undefined;
    const previous = presence;
    presence = undefined;
    previous?.close();
  }

  function writeBeat(): void {
    try { presence?.write(workingSince); }
    catch (error) { if (ctx) report(ctx, error); }
  }

  function watchRoom(): void {
    if (watcher || !connection?.joined.length) return;
    const current = watch(dataDirectory(), { persistent: false }, (_event, filename) => {
      if (filename === null || filename.toString() === changeSignal) schedule();
    });
    watcher = current;
    current.on("error", error => {
      if (watcher !== current) return;
      current.close();
      watcher = undefined;
      if (ctx) report(ctx, error);
      schedule(1_000);
    });
  }

  function select(current: ExtensionContext, value?: Selection): void {
    selected = value;
    pi.appendEntry("collab.selection", { session_id: current.sessionManager.getSessionId(), selection: value, clear_selection: !value });
    status(current);
  }

  function setConnection(current: ExtensionContext, value: Connection): void {
    if (!sameDatabase(connection, value)) {
      stopPresence();
      saved = undefined;
      pending = undefined;
    }
    connection = value;
    if (selected && (selected.database_id !== value.database_id || !value.joined.includes(selected.task_id))) select(current);
    else if (selected && selected.generation !== value.generation) select(current, { ...selected, generation: value.generation });
    if (!value.joined.length) {
      stopPresence();
      watcher?.close(); watcher = undefined;
      return;
    }
    if (!presence) {
      presence = openPresence(value, current.sessionManager.getSessionId());
      writeBeat();
      heartbeat = setInterval(writeBeat, heartbeatMs);
      heartbeat.unref();
    }
    watchRoom();
  }

  function savedReceipts(current: ExtensionContext, identity: DatabaseIdentity): Receipt[] {
    const receipts: Receipt[] = [];
    const acknowledged = new Set<string>();
    for (const entry of current.sessionManager.getEntries()) {
      if (entry.type === "custom" && entry.customType === "collab.ack" && typeof entry.data === "string") acknowledged.add(entry.data);
      if (entry.type !== "custom_message" || entry.customType !== "collab.message") continue;
      const receipt = entry.details as Receipt | undefined;
      if (receipt && sameDatabase(receipt, identity) && receipt.session_id === current.sessionManager.getSessionId() &&
        typeof receipt.id === "string" && Array.isArray(receipt.message_ids)) receipts.push(receipt);
    }
    return receipts.filter(receipt => !acknowledged.has(receipt.id));
  }

  async function acknowledge(current: ExtensionContext, receipt: Receipt, scope: number): Promise<void> {
    for (let offset = 0; offset < receipt.message_ids.length && scope === epoch; offset += 128) {
      await invoke("ack", { database_id: receipt.database_id, generation: receipt.generation,
        message_ids: receipt.message_ids.slice(offset, offset + 128) }, current);
    }
    if (scope === epoch) pi.appendEntry("collab.ack", receipt.id);
  }

  async function synchronize(current: ExtensionContext): Promise<void> {
    const scope = epoch;
    if (!existsSync(dataDirectory()) && !selected) return;
    if (needsConnect || !connection) {
      const result = await invoke("connect", {}, current) as unknown as Connection;
      if (scope !== epoch) return;
      setConnection(current, result);
      needsConnect = false;
    }
    const identity = connection!;
    if (!identity.joined.length) return;
    watchRoom();
    saved ??= savedReceipts(current, identity);
    if (pending) {
      const receipt = pending.receipt;
      const recorded = current.sessionManager.getEntries().some(entry => entry.type === "custom_message" &&
        entry.customType === "collab.message" && (entry.details as Receipt | undefined)?.id === receipt.id);
      if (recorded) {
        saved.push(receipt);
        pending = undefined;
      } else if (current.isIdle() && !current.hasPendingMessages() && Date.now() - pending.queuedAt > 1_000) pending = undefined;
      else return;
    }
    while (saved.length && scope === epoch) {
      await acknowledge(current, saved[0], scope);
      if (scope !== epoch) return;
      saved.shift();
    }
    if (scope !== epoch) return;
    const messages: DeliveryMessage[] = [];
    let after = 0;
    let upper: number | undefined;
    for (;;) {
      const page = await invoke("inbox", { database_id: identity.database_id, generation: identity.generation, after_row: after, upper }, current) as unknown as
        { messages: DeliveryMessage[]; next: number | null; upper: number };
      if (scope !== epoch) return;
      messages.push(...page.messages);
      if (page.next === null) break;
      after = page.next;
      upper = page.upper;
    }
    if (!messages.length) return;
    const receipt: Receipt = { database_id: identity.database_id, generation: identity.generation, id: newId(),
      session_id: current.sessionManager.getSessionId(), message_ids: messages.map(message => message.id) };
    const body = messages.map(message => `[${message.title}] ${message.author} · ${message.id}${message.reply_to ? `（回复 ${message.reply_to}）` : ""}\n${message.body}`).join("\n\n");
    pending = { receipt, queuedAt: Date.now() };
    pi.sendMessage({ customType: "collab.message", content: body, display: true, details: receipt }, { deliverAs: "steer", triggerTurn: true });
  }

  function schedule(delay = 25): void {
    dirty = true;
    if (!ctx || timer || running) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!ctx) return;
      const current = ctx;
      const scope = epoch;
      dirty = false;
      running = synchronize(current).then(() => { retryMs = 200; lastError = undefined; }).catch(error => {
        if (scope !== epoch) return;
        if (error instanceof CollabError && error.code === "NOT_INITIALIZED") return;
        if (error instanceof CollabError && error.code === "GENERATION_CHANGED") needsConnect = true;
        report(current, error);
        if (!(error instanceof CollabError) || ["GENERATION_CHANGED", "MAINTENANCE", "BUSY", "TIMEOUT", "PROCESS"].includes(error.code)) {
          retryMs = Math.min(retryMs * 2, 10_000);
          dirty = true;
        }
      }).finally(() => {
        running = undefined;
        if (dirty) schedule(retryMs === 200 ? 25 : retryMs);
      });
    }, delay);
    timer.unref();
  }

  pi.on("session_start", (_event, current) => {
    epoch++;
    ctx = current;
    selected = selectionFrom(current);
    status(current);
    schedule();
  });
  pi.on("agent_start", () => { workingSince ??= Date.now(); writeBeat(); });
  pi.on("agent_settled", () => {
    workingSince = null;
    writeBeat();
    if (pending || dirty) schedule(pending ? 1_050 : 25);
  });
  const legacyDeliveries = new Set(["collab.batch", "collab.error", "collab.room", "collab.delivery", "collab.reminder"]);
  pi.on("context", event => ({ messages: event.messages.filter(message => message.role !== "custom" || !legacyDeliveries.has(message.customType)) }));
  pi.on("message_end", event => {
    if (event.message.role === "custom" && event.message.customType === "collab.message") schedule();
  });
  pi.on("session_shutdown", (_event, current) => {
    epoch++;
    ctx = undefined;
    if (timer) clearTimeout(timer);
    timer = undefined;
    watcher?.close(); watcher = undefined;
    try { stopPresence(); } catch (error) { report(current, error); }
    workingSince = null;
    connection = undefined;
    pending = undefined;
    saved = undefined;
    needsConnect = true;
    dirty = false;
  });

  return {
    selected: () => selected,
    connected: () => connection,
    select,
    joined(current: ExtensionContext, result: Selection) {
      epoch++;
      select(current, result);
      const rooms = sameDatabase(connection, result) ? connection!.joined : [];
      setConnection(current, { database_id: result.database_id, generation: result.generation, joined: [...new Set([...rooms, result.task_id])] });
      needsConnect = true;
      schedule();
    },
    left(current: ExtensionContext, taskId: string) {
      epoch++;
      if (selected?.task_id === taskId) select(current);
      if (connection) setConnection(current, { ...connection, joined: connection.joined.filter(id => id !== taskId) });
      needsConnect = true;
      schedule();
    },
    refresh() { needsConnect = true; schedule(); },
    contextValid(current: ExtensionContext, id: string) {
      requireValue(ctx === current || ctx?.sessionManager === current.sessionManager, "CONTEXT_CHANGED", "请求期间 Pi 会话已切换");
      requireValue(current.sessionManager.getSessionId() === id, "CONTEXT_CHANGED", "请求期间 Pi 会话已切换");
    },
  };
}
