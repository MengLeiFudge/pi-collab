import type { ExtensionAPI, KeybindingHints, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Box, MouseRegion, Text, truncateToWidth } from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";
import { excerpt } from "./protocol.ts";

function expandHint(hints: KeybindingHints, theme: Theme): string {
  const key = hints.keyText("app.tools.expand");
  if (!key) return theme.fg("muted", "expand (no shortcut bound)");
  // 键名用强调色：默认的 dim 在深色消息底色上看不见。
  return `${theme.fg("accent", key)} ${theme.fg("muted", "to expand")}`;
}

/** 折叠态只显示摘要与真实渲染行数；Text 负责宽字符、换行和宽度缓存。 */
class FoldedText implements Component {
  private readonly text: Text;

  constructor(
    private readonly summary: string,
    body: string,
    private readonly expanded: () => boolean,
    private readonly theme: Theme,
    private readonly hints: KeybindingHints,
  ) {
    this.text = new Text(body, 0, 0);
  }

  render(width: number): string[] {
    const lines = this.text.render(width);
    if (this.expanded()) return lines;
    return [
      truncateToWidth(this.theme.fg("accent", this.summary), width),
      truncateToWidth(
        this.theme.fg("muted", `${lines.length} more line${lines.length === 1 ? "" : "s"}, `) + expandHint(this.hints, this.theme),
        width,
      ),
    ];
  }

  invalidate(): void { this.text.invalidate(); }
}

interface RawCall { id: string; arguments: string }
const rawCallEntry = "collab.raw-call";

/** 工具行的键盘与鼠标展开由 Pi 自带容器维护；不另设快捷键。 */
export function registerToolRendering(pi: ExtensionAPI): ToolRenderers {
  const captured = new Map<string, string>();
  pi.on("session_start", (_event, ctx) => {
    captured.clear();
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== "custom" || entry.customType !== rawCallEntry) continue;
      const call = entry.data as RawCall | undefined;
      if (typeof call?.id === "string" && typeof call.arguments === "string") captured.set(call.id, call.arguments);
    }
  });
  pi.on("provider_stream_event", event => {
    const data = event.data as {
      type?: string;
      item?: { type?: string; name?: string; call_id?: string; id?: string; arguments?: string };
    } | undefined;
    const item = data?.item;
    if (data?.type !== "response.output_item.done" || item?.type !== "function_call" || item.name !== "collab" ||
      typeof item.call_id !== "string" || typeof item.id !== "string" || typeof item.arguments !== "string") return;
    const id = `${item.call_id}|${item.id}`;
    if (captured.has(id)) return;
    captured.set(id, item.arguments);
    pi.appendEntry<RawCall>(rawCallEntry, { id, arguments: item.arguments });
  });

  return {
    renderCall(args, theme, context) {
      const command = (args as { command?: string } | undefined)?.command;
      const title = `Collab · ${typeof command === "string" ? command : "operation"}`;
      if (context.expanded) {
        const raw = captured.get(context.toolCallId);
        const source = raw === undefined ? "Pi 会话记录的工具参数" : "上游响应中的原始 arguments";
        const body = raw === undefined ? JSON.stringify(args, null, 2) : raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g,
          char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
        return new Text(`${title}\n${source}\n${body}`, 0, 0);
      }
      return { render: width => [truncateToWidth(theme.fg("toolTitle", title), width)], invalidate() {} };
    },
    renderResult(result, options, theme, context) {
      const body = result.content.filter(item => item.type === "text").map(item => item.text).join("\n");
      const details = result.details as { command?: string; result?: { error?: { message?: string } } } | undefined;
      const summary = details?.result?.error?.message ?? (details?.command ? `Collab · ${details.command}` : body.split("\n", 1)[0] || "Collab");
      return new FoldedText(summary, body, () => options.expanded, theme, context);
    },
  };
}

/** 自定义消息没有工具容器，鼠标状态由消息对象持有，原生展开状态变化时同步。 */
export function registerRendering(pi: ExtensionAPI): void {
  const states = new WeakMap<object, { native: boolean; expanded: boolean }>();
  pi.registerEntryRenderer("collab.view", entry => new Text(String(entry.data), 0, 0));
  pi.registerMessageRenderer<{ message_ids?: string[] }>("collab.message", (message, options, theme) => {
    let state = states.get(message);
    if (!state || state.native !== options.expanded) {
      state = { native: options.expanded, expanded: options.expanded };
      states.set(message, state);
    }
    const body = typeof message.content === "string" ? message.content : message.content.filter(item => item.type === "text").map(item => item.text).join("\n");
    const count = message.details?.message_ids?.length ?? 1;
    const summary = `Collab · ${count} 条消息 · ${excerpt(body.split("\n", 1)[0], 120)}`;
    const text = new FoldedText(summary, body, () => state.expanded, theme, options);
    const box = new Box(1, 1, line => theme.bg("customMessageBg", line));
    box.addChild(text);
    return new MouseRegion(box, event => {
      if (event.type !== "click" || event.button !== "left") return undefined;
      state.expanded = !state.expanded;
      box.invalidate();
      return { handled: true, render: true };
    });
  });
}
