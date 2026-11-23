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

/** 工具行的键盘与鼠标展开由 Pi 自带容器维护；不另设快捷键。 */
export const toolRenderers: ToolRenderers = {
  renderCall(args, theme, context) {
    const command = (args as { command?: string } | undefined)?.command;
    const title = `Collab · ${typeof command === "string" ? command : "operation"}`;
    if (context.expanded) return new Text(`${title}\n${JSON.stringify(args, null, 2)}`, 0, 0);
    return { render: width => [truncateToWidth(theme.fg("toolTitle", title), width)], invalidate() {} };
  },
  renderResult(result, options, theme, context) {
    const body = result.content.filter(item => item.type === "text").map(item => item.text).join("\n");
    const details = result.details as { command?: string; result?: { error?: { message?: string } } } | undefined;
    const summary = details?.result?.error?.message ?? `Collab · ${details?.command ?? "operation"}`;
    return new FoldedText(summary, body, () => options.expanded, theme, context);
  },
};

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
