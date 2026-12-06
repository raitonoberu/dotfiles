import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

const entryType = "turn-clock";
const localTime = new Intl.DateTimeFormat("en-GB", { timeStyle: "short" });

type TurnStats = { elapsedMs: number };

export default function (pi: ExtensionAPI) {
  let startedAt: number | undefined;

  pi.registerEntryRenderer<TurnStats>(entryType, (entry, _options, theme) => {
    const timestamp = Date.parse(entry.timestamp);
    if (!Number.isFinite(timestamp)) return;

    const elapsedMs = entry.data?.elapsedMs;
    const time = ` ${localTime.format(timestamp)}`;
    const label =
      elapsedMs === undefined ? time : `${time} • ${formatDuration(elapsedMs)}`;
    return {
      render: (width) => [theme.fg("dim", truncateToWidth(label, width))],
      invalidate() {},
    };
  });

  pi.on("agent_start", (_event, ctx) => {
    if (ctx.mode === "tui") startedAt ??= performance.now();
  });

  pi.on("agent_settled", (event, ctx) => {
    const start = startedAt;
    startedAt = undefined;
    if (ctx.mode !== "tui" || event.aborted) return;

    const stats =
      start === undefined
        ? undefined
        : { elapsedMs: performance.now() - start };
    pi.appendEntry(entryType, stats);
  });
}

function formatDuration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
