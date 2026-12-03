import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("../resources/chatgpt-sites/scripts/sites.mjs", import.meta.url));
const fakeToken = "fake-source-access-for-test-only";
const commit = "1".repeat(40);

async function run(action, { cwd, env, input } = {}) {
  const child = spawn(process.execPath, [runner, action], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (value) => { stdout += value; });
  child.stderr.setEncoding("utf8").on("data", (value) => { stderr += value; });
  child.stdin.end(input === undefined ? undefined : JSON.stringify(input) + "\n");
  const [status] = await once(child, "close");
  return { status, stderr, output: stdout ? JSON.parse(stdout) : undefined };
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-sites-workflow-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cache = join(dir, "plugins", "cache", "openai-curated-remote", "sites");
  const bin = join(dir, "bin");
  await mkdir(bin);
  return { dir, cache, bin, env: { ...process.env, CODEX_HOME: dir, PATH: bin } };
}

async function install(cache, version, helper = "") {
  const root = join(cache, version);
  await mkdir(join(root, ".codex-plugin"), { recursive: true });
  await mkdir(join(root, "skills", "sites"), { recursive: true });
  await mkdir(join(root, "scripts"), { recursive: true });
  await writeFile(join(root, ".codex-plugin", "plugin.json"), '{"name":"sites"}');
  await writeFile(join(root, "skills", "sites", "SKILL.md"), "# Native Sites documentation\n");
  await writeFile(join(root, "scripts", "site-workflow.mjs"), helper);
  return root;
}

test("resolves the latest complete stable native docs without running Codex", async (t) => {
  const { dir, cache, env } = await fixture(t);
  const empty = await run("docs", { cwd: dir, env });
  assert.equal(empty.status, 0);
  assert.deepEqual(empty.output, { local_references_available: false, public_docs: "https://learn.chatgpt.com/docs/sites" });
  await install(cache, "1.9.2");
  await install(cache, "1.10.3-preview");
  await mkdir(join(cache, "2.0.0"), { recursive: true });
  const latest = await install(cache, "1.10.2");
  const found = await run("docs", { cwd: dir, env });
  assert.equal(found.status, 0);
  assert.equal(found.output.codex_plugin_version, "1.10.2");
  assert.equal(found.output.workflow, await realpath(join(latest, "skills", "sites", "SKILL.md")));
});

test("passes a fresh Sites credential to the native source helper only over stdin", { timeout: 10_000 }, async (t) => {
  const { dir, cache, bin, env } = await fixture(t);
  const log = join(dir, "rpc.jsonl");
  const cwd = join(dir, "checkout");
  const archive = join(dir, "site.tar.gz");
  await mkdir(join(cwd, ".openai"), { recursive: true });
  await writeFile(join(cwd, ".openai", "hosting.json"), '{"project_id":"site-fixture"}');
  await install(cache, "1.10.2", `
    import assert from 'node:assert/strict';
    import { writeFile } from 'node:fs/promises';
    const token = ${JSON.stringify(fakeToken)};
    assert.ok(!process.argv.join(' ').includes(token));
    assert.ok(!Object.values(process.env).includes(token));
    assert.deepEqual(process.argv.slice(2), ['--project-id', 'site-fixture']);
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    const options = JSON.parse(raw);
    assert.equal(options.credential.token, token);
    assert.deepEqual(options.commands, [['node','build.mjs']]);
    await writeFile(options.archivePath, 'mock archive file');
    console.error(token);
    console.log(JSON.stringify({ project_id: 'site-fixture', checkout_path: process.cwd(),
      commit_sha: ${JSON.stringify(commit)}, archive: options.archivePath, unrelated_field: token }));
  `);
  await writeFile(join(bin, "codex"), `#!${process.execPath}
    const { appendFileSync } = require('node:fs');
    const { createInterface } = require('node:readline');
    const tool = 'sites.create_source_repository_write_credential';
    createInterface({input:process.stdin}).on('line', line => {
      const message = JSON.parse(line);
      appendFileSync(${JSON.stringify(log)}, line+'\\n');
      if (message.id === undefined) return;
      const replies = {
        initialize: {},
        'thread/start': {thread:{id:'local-thread'}},
        'mcpServerStatus/list': {data:[{name:'codex_apps',tools:{[tool]:{name:tool,inputSchema:{type:'object'}}}}]},
        'mcpServer/tool/call': {structuredContent:{auth_mode:'http_extra_header',
          remote_url:'https://example.invalid/git',branch:'fixture',token:${JSON.stringify(fakeToken)}}}
      };
      console.log(JSON.stringify({id:message.id,result:replies[message.method]}));
    });
  `, { mode: 0o755 });
  const invalid = await run("source", { cwd, env, input: { project_id: "different-site", archivePath: archive } });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /bound to another Site/);
  await assert.rejects(readFile(log), { code: "ENOENT" });
  const saved = await run("source", { cwd, env, input: {
    project_id: "site-fixture", archivePath: archive, commands: [["node", "build.mjs"]],
  } });
  assert.equal(saved.status, 0, saved.stderr);
  assert.deepEqual(saved.output, { project_id: "site-fixture", checkout_path: await realpath(cwd), commit_sha: commit, archive });
  assert.equal(saved.stderr, "");
  assert.ok(!JSON.stringify(saved).includes(fakeToken));
  const rpc = (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(rpc.filter(({ method }) => method === "mcpServer/tool/call").map(({ params }) => params), [{
    threadId: "local-thread", server: "codex_apps", tool: "sites.create_source_repository_write_credential",
    arguments: { project_id: "site-fixture" },
  }]);
  assert.ok(!rpc.some(({ method }) => method === "turn/start"));
});
