import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.on("agent_settled", (event, ctx) => {
    if (ctx.mode !== "tui" || event.aborted) return;
    process.stdout.write("\x07");
  });
}
