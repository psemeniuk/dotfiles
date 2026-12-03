import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const serverName = "codex_apps";

export class AppServer {
  #child;
  #pending = new Map();
  #nextId = 0;
  #closed = false;

  constructor() {
    this.#child = spawn("codex", ["app-server", "--listen", "stdio://"], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    this.#child.once("error", () => this.close("Could not start Codex App Server."));
    this.#child.once("exit", () => this.close("Codex App Server exited."));
    this.#child.stdin.on("error", () => this.close("Lost connection to Codex App Server."));
    const lines = createInterface({ input: this.#child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => this.#receive(line));
    lines.once("close", () => this.close("Codex App Server closed its output."));
  }

  get closed() {
    return this.#closed;
  }

  async start() {
    await this.request("initialize", {
      clientInfo: { name: "pi-codex-sites", version: "0.2.1" },
      capabilities: { experimentalApi: true },
    });
    this.#write({ method: "initialized" });
    const result = await this.request("thread/start", {
      cwd: process.cwd(),
      ephemeral: true,
      sandbox: "read-only",
      approvalPolicy: "never",
    });
    const id = result?.thread?.id;
    if (typeof id !== "string" || !id) throw new Error("Codex did not open an ephemeral thread.");
    return { threadId: id, model: result.model };
  }

  async listTools(threadId) {
    const result = await this.request("mcpServerStatus/list", {
      threadId,
      serverName,
      detail: "toolsAndAuthOnly",
    });
    const server = result?.data?.find((entry) => entry.name === serverName);
    const tools = Object.values(server?.tools ?? {}).filter(
      (tool) => typeof tool?.name === "string" && tool.name.startsWith("sites.") && tool.inputSchema,
    );
    if (!tools.length) {
      throw new Error("Codex did not expose Sites tools. Check that Sites is installed and available to the signed-in ChatGPT account.");
    }
    return new Map(tools.map((tool) => [tool.name, tool]));
  }

  callTool(threadId, tool, args, meta) {
    return this.request("mcpServer/tool/call", {
      threadId,
      server: serverName,
      tool,
      arguments: args,
      _meta: meta,
    }, 75_000);
  }

  request(method, params, timeout = 20_000) {
    if (this.#closed) return Promise.reject(new Error("Codex App Server is closed."));
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        const suffix = method === "mcpServer/tool/call" ? " The action may have completed; check its status before retrying." : "";
        reject(new Error(`Timed out waiting for Codex App Server (${method}).${suffix}`));
      }, timeout);
      this.#pending.set(id, { resolve, reject, timer, method });
      this.#write({ id, method, params });
    });
  }

  #write(message) {
    if (!this.#closed) this.#child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #receive(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        this.#write({
          id: message.id,
          error: { code: -32601, message: "Client-side requests are not supported by Pi ChatGPT Sites." },
        });
      }
      return;
    }
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      // Do not surface arbitrary RPC payloads, which may contain secrets.
      const code = Number.isInteger(message.error.code) ? ` (code ${message.error.code})` : "";
      pending.reject(new Error(`Codex App Server failed to complete ${pending.method}${code}.`));
    } else {
      pending.resolve(message.result);
    }
  }

  close(reason = "Codex App Server connection closed.") {
    if (this.#closed) return;
    this.#closed = true;
    for (const { reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(new Error(reason));
    }
    this.#pending.clear();
    this.#child.stdin.destroy();
    if (this.#child.pid && this.#child.exitCode === null && this.#child.signalCode === null) {
      const timer = setTimeout(() => this.#child.kill("SIGKILL"), 1000);
      timer.unref();
      this.#child.once("exit", () => clearTimeout(timer));
      this.#child.kill("SIGTERM");
    }
  }
}
