import { createInterface } from "node:readline";
import { AppServer } from "./app-server.mjs";

const supportedVersions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const saveTools = new Set(["sites.save_site_version", "sites.save_version_and_deploy_private"]);

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toolError(text) {
  return { isError: true, content: [{ type: "text", text }] };
}

export function startMcp(input, output) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  let app;
  let session;
  let closed = false;

  function getSession() {
    if (closed) throw new Error("ChatGPT Sites connection closed.");
    if (!app || app.closed) {
      const client = new AppServer();
      app = client;
      session = (async () => {
        const threadId = await client.start();
        const tools = await client.listTools(threadId);
        return { client, threadId, tools };
      })().catch((error) => {
        client.close();
        throw error;
      });
    }
    return session;
  }

  const write = (value) => {
    if (!closed) output.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
  };

  async function handle({ id, method, params }) {
    if (id === undefined) return;
    try {
      let result;
      switch (method) {
        case "initialize":
          result = {
            protocolVersion: supportedVersions.includes(params?.protocolVersion)
              ? params.protocolVersion : supportedVersions[0],
            serverInfo: { name: "pi-codex-sites", version: "0.1.0" },
            capabilities: { tools: {} },
            instructions: "Use the native Sites tool schemas. Uploading local archive paths is not supported by the direct Codex RPC.",
          };
          break;
        case "ping":
          result = {};
          break;
        case "tools/list": {
          const { tools } = await getSession();
          result = { tools: [...tools.values()] };
          break;
        }
        case "tools/call": {
          const { client, threadId, tools } = await getSession();
          const name = params?.name;
          const args = params?.arguments ?? {};
          if (!tools.has(name) || !object(args)) {
            write({ id, error: { code: -32602, message: "Expected a discovered Sites tool and an object of arguments." } });
            return;
          }
          if (saveTools.has(name) && Object.hasOwn(args, "archive")) {
            result = toolError("Direct Codex App Server calls cannot upload a local archive path. Use the Codex Sites workflow for archive uploads; only omit archive when the native tool permits remote build.");
          } else {
            result = await client.callTool(threadId, name, args, params?._meta);
          }
          break;
        }
        default:
          write({ id, error: { code: -32601, message: "MCP method not supported." } });
          return;
      }
      write({ id, result });
    } catch (error) {
      write({ id, error: { code: -32603, message: error.message } });
    }
  }

  lines.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      write({ id: null, error: { code: -32700, message: "Invalid JSON." } });
      return;
    }
    if (!object(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      write({ id: message?.id ?? null, error: { code: -32600, message: "Invalid MCP request." } });
      return;
    }
    void handle(message);
  });

  function close() {
    if (closed) return;
    closed = true;
    lines.close();
    input.pause();
    app?.close();
  }
  lines.once("close", close);
  return close;
}

const close = startMcp(process.stdin, process.stdout);
process.once("SIGTERM", close);
process.once("SIGINT", close);
process.stdout.on("error", close);
