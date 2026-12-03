import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import { checkCodexLogin } from "./src/auth.mjs";

const serverName = "chatgpt_sites";
const bridgePath = fileURLToPath(new URL("./src/mcp.mjs", import.meta.url));

export default function codexSites(pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    const warning = await checkCodexLogin();
    if (warning) {
      if (ctx.hasUI) ctx.ui.notify(warning, "warning");
      else process.stderr.write(`${warning}\n`);
      return;
    }

    pi.registerMcpServer(serverName, {
      command: process.execPath,
      args: [bridgePath],
      cwd: ctx.cwd,
      timeout: 540,
      exposure: "deferred",
      description: "Manage ChatGPT Sites through the local Codex App Server. See the chatgpt-sites skill for the workflow.",
    });
  });
}
