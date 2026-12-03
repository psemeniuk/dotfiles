import { createInterface } from "node:readline";
import { AppServer } from "./app-server.mjs";
import { archivePathForTool, uploadArchive } from "./upload.mjs";

const supportedVersions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toolError(text) {
  return { isError: true, content: [{ type: "text", text }] };
}

export function startMcp(input, output, { upload = uploadArchive } = {}) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  const requests = new Map();
  let app;
  let session;
  let closed = false;

  function getSession() {
    if (closed) throw new Error("ChatGPT Sites connection closed.");
    if (!app || app.closed) {
      const client = new AppServer();
      app = client;
      session = (async () => {
        const { threadId, model } = await client.start();
        const tools = await client.listTools(threadId);
        return { client, threadId, model, tools };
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
    if (method === "notifications/cancelled") {
      requests.get(params?.requestId)?.abort();
      return;
    }
    if (id === undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    requests.set(id, controller);
    try {
      let result;
      switch (method) {
        case "initialize":
          result = {
            protocolVersion: supportedVersions.includes(params?.protocolVersion)
              ? params.protocolVersion : supportedVersions[0],
            serverInfo: { name: "pi-codex-sites", version: "0.3.0" },
            capabilities: { tools: {} },
            instructions: "Use the native Sites tool schemas. For a local deployment build, pass the absolute tar archive path as archive on the save tool. The bridge uploads it before invoking Sites.",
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
          const { client, threadId, model, tools } = await getSession();
          const name = params?.name;
          const tool = tools.get(name);
          const args = params?.arguments ?? {};
          if (!tool || !object(args)) {
            write({ id, error: { code: -32602, message: "Expected a discovered Sites tool and an object of arguments." } });
            return;
          }
          let upstreamArgs = args;
          try {
            const path = archivePathForTool(tool, args);
            if (path !== undefined) {
              const archive = await upload({ path, client, tool, model, signal });
              upstreamArgs = { ...args, archive };
            }
          } catch (error) {
            result = toolError(error.message);
            break;
          }
          signal.throwIfAborted();
          result = await client.callTool(threadId, name, upstreamArgs, params?._meta);
          break;
        }
        default:
          write({ id, error: { code: -32601, message: "MCP method not supported." } });
          return;
      }
      if (!signal.aborted) write({ id, result });
    } catch (error) {
      if (!signal.aborted) write({ id, error: { code: -32603, message: error.message } });
    } finally {
      requests.delete(id);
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
    for (const controller of requests.values()) controller.abort();
    app?.close();
  }
  lines.once("close", close);
  return close;
}

if (import.meta.main) {
  const close = startMcp(process.stdin, process.stdout);
  process.once("SIGTERM", close);
  process.once("SIGINT", close);
  process.stdout.on("error", close);
}
