import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const extensionUrl = new URL("../index.ts", import.meta.url).href;
const bridgeUrl = new URL("../src/mcp.mjs", import.meta.url);
const bridgePath = fileURLToPath(bridgeUrl);
const uploadUrl = new URL("../src/upload.mjs", import.meta.url).href;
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
  _meta: {
    "openai/fileParams": ["archive"],
    connector_id: "test-sites-connector",
    _codex_apps: { resource_uri: "mcp://sites/save_site_version" },
  },
};
const privateTool = {
  ...saveTool,
  name: "sites.save_version_and_deploy_private",
  _meta: { ...saveTool._meta, _codex_apps: { resource_uri: "mcp://sites/save_version_and_deploy_private" } },
};
const deployTool = { name: "sites.deploy_site_version", inputSchema: { type: "object" } };
const callResult = {
  content: [{ type: "text", text: "Native result" }],
  structuredContent: { sites: [] },
  isError: false,
  _meta: { native: true },
};

const uploadClaim = Buffer.from(JSON.stringify({
  "https://api.openai.com/auth": { chatgpt_account_id: "test-account" },
  exp: Math.floor(Date.now() / 1000) + 3600,
})).toString("base64url");
const testToken = `fake-header.${uploadClaim}.test-signature`;
const refreshedToken = `fake-header.${uploadClaim}.refreshed-signature`;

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
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    const tools = ${JSON.stringify({
      [listTool.name]: listTool,
      [saveTool.name]: saveTool,
      [privateTool.name]: privateTool,
      [deployTool.name]: deployTool,
      "other.list": { name: "other.list", inputSchema: { type: "object" } },
    })};
    const result = {
      initialize: {},
      "thread/start": { thread: { id: "ephemeral-test-thread" }, model: "test-model" },
      "mcpServerStatus/list": { data: [{ name: "codex_apps", tools }] },
      getAuthStatus: { authMethod: "chatgpt", authToken: params?.refreshToken
        ? ${JSON.stringify(refreshedToken)} : ${JSON.stringify(testToken)} },
      "mcpServer/tool/call": params?.tool === "sites.list_sites"
        ? ${JSON.stringify(callResult)}
        : { content: [], isError: false, structuredContent: params?.tool === "sites.save_site_version"
          ? { id: "saved-version" }
          : { id: "deployment-1", version_id: params?.arguments?.version_id ?? "saved-version", status: "succeeded" } },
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
  const archive = "/tmp/site build.tar.gz";
  assert.equal(await handlers.tool_call({ ...event, input: { ...input, archive } }, {
    hasUI: true,
    ui: { confirm: async (_title, message) => {
      assert.ok(message.includes(archive));
      assert.match(message, /to ChatGPT/);
      return true;
    } },
  }), undefined);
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
  assert.deepEqual(listed.result.tools, [listTool, saveTool, privateTool, deployTool]);
  const result = await request("tools/call", {
    name: listTool.name, arguments: { limit: 1 }, _meta: { request: "test" },
  });
  assert.deepEqual(result.result, callResult);
  assert.equal((await request("tools/call", { name: "other.list" })).error.code, -32602);
  const archive = await request("tools/call", { name: saveTool.name, arguments: { archive: "relative.tar.gz" } });
  assert.equal(archive.result.isError, true);
  assert.match(archive.result.content[0].text, /absolute path/);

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

test("rejects unsafe archive inputs before requesting auth or opening an upload", async (t) => {
  const { uploadArchive } = await import(uploadUrl);
  const dir = await mkdtemp(join(tmpdir(), "pi-sites-invalid-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const plain = join(dir, "plain.tar");
  const link = join(dir, "link.tar");
  const large = join(dir, "oversize.tar");
  await writeFile(plain, "not an archive");
  await symlink(plain, link);
  await writeFile(large, "");
  await truncate(large, 512 * 1024 * 1024 + 1);
  const neverCalled = async () => assert.fail("Invalid archive reached the auth or upload service");
  for (const [path, message] of [
    [dir, /regular file/], [plain, /not a tar/], [link, /regular file/], [large, /512 MiB/],
  ]) {
    await assert.rejects(uploadArchive({ path, client: { request: neverCalled } }, { fetchImpl: neverCalled }), message);
  }
});

test("uploads a local tar, then saves and deploys through Codex without a model turn", { timeout: 15_000 }, async (t) => {
  const { env, log } = await fakeCodex(t, "chatgpt");
  const dir = await mkdtemp(join(tmpdir(), "pi-sites-archive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, ".openai"));
  await mkdir(join(dir, "dist"));
  await writeFile(join(dir, ".openai", "hosting.json"), '{"static":{"directory":"dist"}}');
  await writeFile(join(dir, "dist", "index.html"), "<!doctype html><title>Sites mock smoke test</title>");
  const archivePath = join(dir, "site build.tar.gz");
  await exec("tar", ["-czf", archivePath, ".openai", "dist"], { cwd: dir });
  const archiveBytes = await readFile(archivePath);

  const requests = [];
  let phase = "main";
  let createCount = 0;
  let finalizeCount = 0;
  let transferStarted;
  let transferClosed;
  const transferSeen = new Promise((resolve) => { transferStarted = resolve; });
  const transferAborted = new Promise((resolve) => { transferClosed = resolve; });
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const item = { phase, method: req.method, url: req.url, headers: req.headers, bytes: Buffer.concat(chunks) };
    requests.push(item);
    const json = (value, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.url === "/backend-api/files") {
      createCount++;
      if (createCount === 1) return json({}, 401);
      return json({
        file_id: "file-fixture",
        upload_url: "https://blob.example.com/upload?sig=example-signed-url",
        upload_headers: { "x-ms-version": "2023-11-03" },
      });
    }
    if (req.url === "/upload?sig=example-signed-url") {
      if (phase === "cancel") {
        res.once("close", transferClosed);
        return transferStarted();
      }
      if (phase === "fail") return json({}, 403);
      res.writeHead(201);
      return res.end();
    }
    if (req.url === "/backend-api/files/file-fixture/uploaded") {
      if (++finalizeCount === 1) return json({ status: "retry" });
      return json({ status: "success", download_url: "https://blob.example.com/download?sig=example-download" });
    }
    return json({}, 404);
  });
  server.listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");

  // Inject only the fetch transport: actual Node HTTP requests go to a local
  // fake of the file service, with the original authenticated headers and byte stream.
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { startMcp } from ${JSON.stringify(bridgeUrl.href)};
    import { uploadArchive } from ${JSON.stringify(uploadUrl)};
    const fetchImpl = (url, opts) => {
      const target = new URL(url);
      return fetch(${JSON.stringify(`http://127.0.0.1:${server.address().port}`)} + target.pathname + target.search, opts);
    };
    startMcp(process.stdin, process.stdout, {
      upload: (payload) => uploadArchive(payload, { fetchImpl }),
    });
  `], { env, stdio: ["pipe", "pipe", "inherit"] });
  const exited = once(child, "exit");
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  let id = 0;
  const send = (payload) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
  async function request(method, params) {
    const reply = once(lines, "line");
    send({ id: ++id, method, params });
    const [line] = await reply;
    const response = JSON.parse(line);
    assert.equal(response.id, id);
    return response;
  }
  await request("initialize", { protocolVersion: "2025-11-25" });
  assert.deepEqual((await request("tools/list")).result.tools, [listTool, saveTool, privateTool, deployTool]);

  const args = { project_id: "site-fixture", commit_sha: "fixture-sha", archive: archivePath };
  const saved = await request("tools/call", { name: saveTool.name, arguments: args });
  assert.equal(saved.result.structuredContent.id, "saved-version");
  const deployed = await request("tools/call", {
    name: deployTool.name,
    arguments: { project_id: args.project_id, version_id: saved.result.structuredContent.id },
  });
  assert.equal(deployed.result.structuredContent.status, "succeeded");
  assert.deepEqual(requests.slice(0, 5).map((r) => r.method), ["POST", "POST", "PUT", "POST", "POST"]);
  assert.deepEqual(JSON.parse(requests[0].bytes), {
    file_name: "site build.tar.gz", file_size: archiveBytes.length, use_case: "codex",
    codex_connector_id: "test-sites-connector", codex_action_name: "save_site_version", codex_model: "test-model",
  });
  assert.equal(requests[0].headers.authorization, `Bearer ${testToken}`);
  assert.equal(requests[1].headers.authorization, `Bearer ${refreshedToken}`);
  assert.equal(requests[3].headers.authorization, `Bearer ${refreshedToken}`);
  assert.equal(requests[1].headers["chatgpt-account-id"], "test-account");
  assert.deepEqual(requests[2].bytes, archiveBytes);
  assert.equal(requests[2].headers["content-length"], String(archiveBytes.length));
  assert.equal(requests[2].headers["x-ms-blob-type"], "BlockBlob");
  assert.equal(requests[2].headers["x-ms-version"], "2023-11-03");
  assert.equal(requests[2].headers.authorization, undefined);
  assert.equal(requests[2].headers["chatgpt-account-id"], undefined);

  phase = "private";
  const privateResult = await request("tools/call", { name: privateTool.name, arguments: args });
  assert.equal(privateResult.result.structuredContent.status, "succeeded");
  assert.equal(JSON.parse(requests.find((r) => r.phase === "private").bytes).codex_action_name, "save_version_and_deploy_private");
  phase = "fail";
  const failure = await request("tools/call", { name: saveTool.name, arguments: args });
  assert.equal(failure.result.isError, true);
  assert.match(failure.result.content[0].text, /HTTP 403/);
  assert.doesNotMatch(JSON.stringify(failure), /example-signed-url|test-signature/);
  assert.deepEqual(requests.filter((r) => r.phase === "fail").map((r) => r.method), ["POST", "PUT"]);

  phase = "cancel";
  const cancelledId = ++id;
  send({ id: cancelledId, method: "tools/call", params: { name: privateTool.name, arguments: args } });
  await transferSeen;
  send({ method: "notifications/cancelled", params: { requestId: cancelledId } });
  assert.ok((await request("ping")).result);
  await transferAborted;
  child.stdin.end();
  assert.deepEqual(await exited, [0, null]);
  assert.deepEqual(requests.filter((r) => r.phase === "cancel").map((r) => r.method), ["POST", "PUT"]);

  const rpc = (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse);
  const calls = rpc.filter((entry) => entry.method === "mcpServer/tool/call");
  assert.deepEqual(calls.map(({ params }) => params.tool), [saveTool.name, deployTool.name, privateTool.name]);
  const uploadedRef = { file_id: "file-fixture", download_url: "https://blob.example.com/download?sig=example-download" };
  assert.deepEqual(calls[0].params.arguments, { ...args, archive: uploadedRef });
  assert.deepEqual(calls[2].params.arguments, { ...args, archive: uploadedRef });
  assert.ok(!rpc.some(({ method }) => method === "turn/start"));
});
