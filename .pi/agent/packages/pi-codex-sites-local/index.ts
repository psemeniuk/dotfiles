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
      description: "Manage ChatGPT Sites with the native Sites tools from the local Codex App Server.",
    });
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!event.toolName.startsWith(`mcp__${serverName}__`)) return;
    const tool = pi.getAllTools().find(({ name }) => name === event.toolName);
    const archive = typeof event.input.archive === "string" ? event.input.archive : undefined;
    if (tool?.annotations?.readOnlyHint === true && !archive) return;
    if (!ctx.hasUI) {
      return { block: true, reason: "This ChatGPT Sites action requires interactive approval." };
    }

    const action = event.toolName.slice(`mcp__${serverName}__`.length);
    const id = typeof event.input.project_id === "string" && /^[\w-]{1,128}$/.test(event.input.project_id)
      ? ` on project ${event.input.project_id}`
      : "";
    const upload = archive === undefined ? "" : ` Upload ${JSON.stringify(archive.replace(/[\u202a-\u202e\u2066-\u2069]/g, "�"))} to ChatGPT.`;
    const approved = await ctx.ui.confirm(
      "Allow ChatGPT Sites action?",
      `Run ${action}${id}?${upload} It may change a live Site or expose a credential.`,
    );
    if (!approved) return { block: true, reason: "ChatGPT Sites action was not approved." };
  });
}
