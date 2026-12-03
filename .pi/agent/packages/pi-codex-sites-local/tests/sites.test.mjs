import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const extensionUrl = new URL("../index.ts", import.meta.url).href;
const bridgePath = fileURLToPath(new URL("../src/mcp.mjs", import.meta.url));
const listTool = {
  name: "sites.list_sites",
  title: "Native title",
  description: "Original Codex tool description",
  inputSchema: { type: "object", properties: { limit: { type: "integer" } } },
  outputSchema: { type: "object", properties: { sites: { type: "array" } } },
  annotations: { readOnlyHint: true },
  _meta: { native: true },
};
const saveTool = {
  name: "sites.save_site_version",
  inputSchema: { type: "object", properties: { archive: { type: "string" } } },
  _meta: { "openai/fileParams": ["archive"] },
};
const callResult = {
  content: [{ type: "text", text: "Native result" }],
  structuredContent: { sites: [] },
  isError: false,
  _meta: { native: true },
};

async function fakeCodex(t, status) {
  const dir = await mkdtemp(join(tmpdir(), "pi-sites-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "calls.jsonl");
  if (status !== "missing") {
    await writeFile(join(dir, "codex"), `#!${process.execPath}
const readline = require("node:readline");
const fs = require("node:fs");
if (process.argv[2] === "login") {
  const status = process.env.FAKE_LOGIN;
  if (status === "signed-out") {
    console.error("Not logged in");
    process.exitCode = 1;
  } else {
    console.error(status === "chatgpt" ? "Logged in using ChatGPT" : "Logged in using an API key");
  }
} else {
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    fs.appendFileSync(process.env.FAKE_LOG, line + "\\n");
    const { id, method } = JSON.parse(line);
    if (id === undefined) return;
    const tools = ${JSON.stringify({
      [listTool.name]: listTool,
      [saveTool.name]: saveTool,
      "other.list": { name: "other.list", inputSchema: { type: "object" } },
    })};
    const result = {
      initialize: {},
      "thread/start": { thread: { id: "ephemeral-test-thread" } },
      "mcpServerStatus/list": { data: [{ name: "codex_apps", tools }] },
      "mcpServer/tool/call": ${JSON.stringify(callResult)},
    }[method];
    console.log(JSON.stringify({ id, result }));
  });
}
`, { mode: 0o755 });
  }
  return {
    env: { ...process.env, PATH: dir, FAKE_LOGIN: status, FAKE_LOG: log },
    log,
  };
}

test("warns only when enabled and Codex is missing or not signed in with ChatGPT", async (t) => {
  for (const [status, message] of [
    ["missing", /not found on PATH/],
    ["signed-out", /not signed in with ChatGPT/],
    ["api-key", /not signed in with ChatGPT/],
    ["chatgpt", null],
  ]) {
    await t.test(status, async (t) => {
      const { env } = await fakeCodex(t, status);
      const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", `
        import extension from ${JSON.stringify(extensionUrl)};
        const handlers = {};
        const events = [];
        extension({
          on: (name, handler) => { handlers[name] = handler; },
          registerMcpServer: (...args) => events.push(args),
        });
        await handlers.session_start({}, {
          cwd: process.cwd(), hasUI: true,
          ui: { notify: (...args) => events.push(args) },
        });
        console.log(JSON.stringify(events));
      `], { env, timeout: 5000 });
      const events = JSON.parse(stdout);
      assert.equal(events.length, 1);
      if (message) {
        assert.match(events[0][0], message);
        assert.equal(events[0][1], "warning");
      } else {
        const [name, config] = events[0];
        assert.equal(name, "chatgpt_sites");
        assert.equal(config.exposure, "deferred");
        assert.deepEqual(config.args, [bridgePath]);
      }
    });
  }
});

test("Sites actions require approval without changing a tool's input schema", async () => {
  const { default: extension } = await import(extensionUrl);
  const handlers = {};
  const name = "mcp__chatgpt_sites__sites_deploy_site_version";
  let readOnlyHint = true;
  extension({
    on: (key, handler) => { handlers[key] = handler; },
    getAllTools: () => [{ name, annotations: { readOnlyHint } }],
  });
  const input = { project_id: "site-123", version_id: "version-1" };
  const event = { toolName: name, input };
  assert.equal(await handlers.tool_call(event, { hasUI: false }), undefined);

  readOnlyHint = false;
  assert.equal((await handlers.tool_call(event, { hasUI: false })).block, true);
  assert.equal((await handlers.tool_call(event, {
    hasUI: true,
    ui: { confirm: async () => false },
  })).block, true);
  assert.equal(await handlers.tool_call(event, {
    hasUI: true,
    ui: { confirm: async (_title, message) => {
      assert.match(message, /site-123/);
      return true;
    } },
  }), undefined);
  assert.deepEqual(event.input, { project_id: "site-123", version_id: "version-1" });
});

test("bridges native Sites definitions and results without starting a model turn", { timeout: 10_000 }, async (t) => {
  const { env, log } = await fakeCodex(t, "chatgpt");
  const child = spawn(process.execPath, [bridgePath], { env, stdio: ["pipe", "pipe", "inherit"] });
  const exited = once(child, "exit");
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  let id = 0;
  async function request(method, params) {
    const next = once(lines, "line");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const [line] = await next;
    const response = JSON.parse(line);
    assert.equal(response.id, id);
    return response;
  }

  const initialized = await request("initialize", { protocolVersion: "2025-11-25" });
  assert.equal(initialized.result.protocolVersion, "2025-11-25");
  const listed = await request("tools/list");
  assert.deepEqual(listed.result.tools, [listTool, saveTool]);
  const result = await request("tools/call", {
    name: listTool.name, arguments: { limit: 1 }, _meta: { request: "test" },
  });
  assert.deepEqual(result.result, callResult);
  assert.equal((await request("tools/call", { name: "other.list" })).error.code, -32602);
  const archive = await request("tools/call", { name: saveTool.name, arguments: { archive: "/tmp/example.tar.gz" } });
  assert.equal(archive.result.isError, true);
  assert.match(archive.result.content[0].text, /cannot upload/);

  child.stdin.end();
  assert.deepEqual(await exited, [0, null]);
  const requests = (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(requests.map(({ method }) => method), [
    "initialize", "initialized", "thread/start", "mcpServerStatus/list", "mcpServer/tool/call",
  ]);
  assert.equal(requests[2].params.ephemeral, true);
  assert.deepEqual(requests[4].params, {
    threadId: "ephemeral-test-thread", server: "codex_apps", tool: listTool.name,
    arguments: { limit: 1 }, _meta: { request: "test" },
  });
});
