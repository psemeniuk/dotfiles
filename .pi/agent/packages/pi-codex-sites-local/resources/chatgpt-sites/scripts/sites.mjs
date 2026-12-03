import { execFile } from "node:child_process";
import { readFile, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { AppServer } from "../../../src/app-server.mjs";

const docs = "https://learn.chatgpt.com/docs/sites";
const credentialTool = "sites.create_source_repository_write_credential";

// The cache can contain several historical versions. Do not bind the Pi skill
// to one version, execute a project-local replacement, or resolve through exec.
async function findPlugin() {
  const cache = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "plugins", "cache", "openai-curated-remote", "sites");
  let canonical, versions;
  try {
    canonical = await realpath(cache);
    versions = (await readdir(canonical))
      .filter((name) => /^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(name))
      .sort((a, b) => {
        const x = a.split(".").map(Number), y = b.split(".").map(Number);
        return (y[0] - x[0]) || (y[1] - x[1]) || (y[2] - x[2]);
      });
  } catch {
    return undefined;
  }
  for (const version of versions) {
    try {
      const root = await realpath(join(canonical, version));
      if (relative(canonical, root) !== version) continue;
      const manifest = JSON.parse(await readFile(join(root, ".codex-plugin", "plugin.json"), "utf8"));
      if (manifest.name !== "sites") continue;
      const workflow = await realpath(join(root, "scripts", "site-workflow.mjs"));
      const skill = await realpath(join(root, "skills", "sites", "SKILL.md"));
      if (![workflow, skill].every((path) => path.startsWith(root + sep))) continue;
      return { root, version, skill, workflow };
    } catch {
      // Ignore incomplete cache entries.
    }
  }
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function sourceInput() {
  // The skill supplies only non-secret options through stdin; credentials
  // requested by the helper never enter a shell command or Pi transcript.
  process.stdin.setEncoding("utf8");
  let data = "";
  for await (const chunk of process.stdin) {
    data += chunk;
    if (Buffer.byteLength(data) > 16 * 1024) throw new Error("Sites source options exceed 16 KiB.");
  }
  let value;
  try {
    value = JSON.parse(data);
  } catch {
    throw new Error("Provide Sites source options as one JSON object on stdin.");
  }
  if (!object(value)
      || typeof value.project_id !== "string" || !/^[\w-]{1,128}$/.test(value.project_id)
      || Object.keys(value).some((key) => !["project_id", "source", "archivePath", "commands"].includes(key))) {
    throw new Error("Use an exact project_id and only source, archivePath, or commands as optional settings.");
  }
  if (value.archivePath !== undefined && (typeof value.archivePath !== "string" || !isAbsolute(value.archivePath))) {
    throw new Error("archivePath must be an absolute path.");
  }
  if (value.commands !== undefined && (!value.archivePath || !Array.isArray(value.commands)
      || !value.commands.every((command) => Array.isArray(command) && command.length > 0
        && command.every((arg) => typeof arg === "string" && !arg.includes("\0"))))) {
    throw new Error("Provide build commands as argument arrays only when preparing an archive.");
  }
  if (value.source !== undefined && (!object(value.source)
      || value.source.project_id !== value.project_id
      || typeof value.source.checkout_path !== "string" || !isAbsolute(value.source.checkout_path)
      || await realpath(value.source.checkout_path) !== await realpath(process.cwd()))) {
    throw new Error("Use the opening result for this project and run from its checkout.");
  }
  if (value.archivePath) {
    let manifest;
    try {
      manifest = JSON.parse(await readFile(".openai/hosting.json", "utf8"));
    } catch {
      throw new Error("Prepare an archive from a Sites checkout with .openai/hosting.json.");
    }
    if (manifest.project_id !== value.project_id) throw new Error("The checkout is bound to another Site.");
  }
  return value;
}

async function repoAccess(projectId) {
  const app = new AppServer();
  try {
    const { threadId } = await app.start();
    const tools = await app.listTools(threadId);
    if (!tools.has(credentialTool)) throw new Error("The local Codex App Server does not offer Sites source access.");
    const reply = await app.callTool(threadId, credentialTool, { project_id: projectId });
    let payload = reply?.structuredContent;
    if (!reply?.isError && !payload && reply?.content?.length === 1 && reply.content[0]?.type === "text") {
      try { payload = JSON.parse(reply.content[0].text); } catch { /* Invalid native response. */ }
    }
    const credential = payload?.source_repository_credential ?? payload;
    if (reply?.isError || !object(credential) || typeof credential.remote_url !== "string"
        || typeof credential.branch !== "string"
        || !(credential.auth_mode === "work_proxy" || (credential.auth_mode === "http_extra_header"
           && typeof credential.token === "string" && credential.token.length > 0))) {
      throw new Error("Codex did not return usable source access for this Site.");
    }
    return credential;
  } finally {
    app.close();
  }
}

async function runSource(plugin) {
  const { project_id, ...input } = await sourceInput();
  const credential = await repoAccess(project_id);
  const stdout = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [plugin.workflow, "--project-id", project_id], {
      windowsHide: true, maxBuffer: 64 * 1024,
    }, (error, output) => {
      if (error) reject(new Error("The installed Sites source helper failed. Check the checkout, Git access and the native troubleshooting guide."));
      else resolve(output);
    });
    // Do not put the credential in argv or shell history.
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify({ ...input, credential }) + "\n");
  });
  const result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  const validCommit = typeof result?.commit_sha === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result.commit_sha);
  if (!object(result) || result.project_id !== project_id || typeof result.checkout_path !== "string"
      || !isAbsolute(result.checkout_path) || (result.commit_sha != null && !validCommit)) {
    throw new Error("The source helper did not return matching checkout or commit metadata.");
  }
  const metadata = { project_id, checkout_path: result.checkout_path, commit_sha: result.commit_sha ?? null };
  if (input.archivePath) {
    if (!validCommit || typeof result.archive !== "string" || !isAbsolute(result.archive)
        || await realpath(result.archive).catch(() => undefined) !== await realpath(input.archivePath)) {
      throw new Error("The source helper did not return a matching archive.");
    }
    metadata.archive = result.archive;
  }
  return metadata;
}

async function main() {
  const [action, ...extra] = process.argv.slice(2);
  if (extra.length || !["docs", "source"].includes(action)) throw new Error("Expected docs or source.");
  const plugin = await findPlugin();
  if (action === "docs") {
    const data = plugin ? {
      codex_plugin_version: plugin.version, workflow: plugin.skill,
      remix: join(plugin.root, "skills", "sites-remix", "SKILL.md"),
      references: join(plugin.root, "skills", "sites", "references"),
    } : { local_references_available: false };
    console.log(JSON.stringify({ ...data, public_docs: docs }));
  } else {
    if (!plugin) throw new Error("Install the official Sites plugin in Codex to use its source helper.");
    console.log(JSON.stringify(await runSource(plugin)));
  }
}

main().catch((error) => {
  // Neither credential responses nor the native helper's streams are echoed.
  process.stderr.write(`ChatGPT Sites: ${error instanceof SyntaxError ? "The source helper returned unreadable metadata." : error.message}\n`);
  process.exitCode = 1;
});
