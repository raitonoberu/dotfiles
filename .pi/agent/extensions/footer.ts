import type {
  ContextUsage,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { basename } from "node:path";

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;

    const getStats = cacheBranchStats(ctx);
    const directory = (basename(ctx.cwd) || ctx.cwd).replace(/\p{Cc}/gu, " ");
    ctx.ui.setFooter((tui, theme, footerData) => ({
      dispose: footerData.onBranchChange(() => tui.requestRender()),
      invalidate() {},
      render(width) {
        const { model, input, output, context } = getStats();

        const inputText = theme.fg("success", `↑${formatTokens(input)}`);
        const outputText = theme.fg("accent", `↓${formatTokens(output)}`);
        let stats = `${inputText} ${outputText}`;

        if (context?.percent != null) {
          const { percent, contextWindow } = context;
          const color =
            percent >= 90 ? "error" : percent >= 70 ? "warning" : "muted";
          stats += theme.fg("dim", " │ ");
          stats += theme.fg(color, `${percent.toFixed(1)}%`);
          stats += theme.fg("dim", `/${formatTokens(contextWindow)}`);
        }

        const branch = footerData.getGitBranch();
        const details = [theme.fg("accent", model?.id ?? "no model")];
        if (model?.reasoning)
          details.push(theme.fg("muted", pi.getThinkingLevel()));
        if (branch) details.push(theme.fg("muted", ` ${branch}`));

        const location = theme.fg("muted", directory);
        const left = stats + theme.fg("dim", " | ") + location;
        const right = details.join(theme.fg("dim", " • "));
        const gap = width - visibleWidth(left) - visibleWidth(right);

        const lines =
          gap >= 2 ? [left + " ".repeat(gap) + right] : [left, right];
        const statuses = [...footerData.getExtensionStatuses().values()];
        if (statuses.length)
          lines.push(statuses.join("  ").replace(/[\r\n\t]/g, " "));

        return lines.map((line) => truncateToWidth(line, width));
      },
    }));
  });
}

function cacheBranchStats(ctx: ExtensionContext) {
  const session = ctx.sessionManager;
  let cached:
    | {
        leaf: string | null;
        model: ExtensionContext["model"];
        input: number;
        output: number;
        context: ContextUsage | undefined;
      }
    | undefined;

  return () => {
    const leaf = session.getLeafId();
    const model = ctx.model;
    if (cached && cached.leaf === leaf && cached.model === model) return cached;

    let input = 0;
    let output = 0;
    for (const entry of session.getBranch()) {
      const usage = getEntryUsage(entry);
      if (!usage) continue;
      input += usage.input;
      output += usage.output;
    }

    cached = { leaf, model, input, output, context: ctx.getContextUsage() };
    return cached;
  };
}

function getEntryUsage(entry: SessionEntry) {
  switch (entry.type) {
    case "usage":
    case "compaction":
    case "branch_summary":
      return entry.usage;
    case "message": {
      const { message } = entry;
      if (message.role === "assistant" || message.role === "toolResult")
        return message.usage;
      break;
    }
  }
  return undefined;
}

function formatTokens(count: number) {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
}
