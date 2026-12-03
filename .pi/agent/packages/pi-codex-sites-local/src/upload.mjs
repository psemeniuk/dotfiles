import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isIP } from "node:net";
import { basename, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Codex 0.173.0's codex-api/src/files.rs and core/src/mcp_openai_file.rs.
// This is the file transfer API, not the Sites MCP API. Only the latter goes
// through mcpServer/tool/call; it expects an uploaded file reference.
const filesUrl = "https://chatgpt.com/backend-api/files";
const maxBytes = 512 * 1024 * 1024;
const reservedBlobHeaders = new Set([
  "authorization", "chatgpt-account-id", "content-length", "cookie", "host",
  "proxy-authorization", "transfer-encoding",
]);

export function archivePathForTool(tool, args) {
  if (!Object.hasOwn(args, "archive")) return undefined;
  const fileParams = tool?._meta?.["openai/fileParams"];
  if (!Array.isArray(fileParams) || !fileParams.includes("archive")) {
    throw new Error("This Codex Sites tool did not advertise an archive file parameter.");
  }
  const path = args.archive;
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) {
    throw new Error("The Sites archive must be an absolute path to a local deployment tar archive.");
  }
  return path;
}

function decodeAuth(response) {
  const token = response?.authToken;
  if (response?.authMethod !== "chatgpt" || typeof token !== "string"
      || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
    throw new Error("Codex did not provide a ChatGPT session for the Sites archive upload. Check codex login status.");
  }
  let claims;
  try {
    claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  } catch {
    throw new Error("Codex returned an unreadable ChatGPT session for the archive upload.");
  }
  const account = claims?.["https://api.openai.com/auth"]?.chatgpt_account_id;
  if (typeof account !== "string" || !/^[\w-]{1,128}$/.test(account)) {
    throw new Error("Codex did not provide a ChatGPT account ID for the archive upload.");
  }
  return { token, account, expiresAt: claims.exp };
}

async function getAuth(client, signal, refresh = false) {
  signal?.throwIfAborted();
  const response = await client.request("getAuthStatus", { includeToken: true, refreshToken: refresh });
  signal?.throwIfAborted();
  const auth = decodeAuth(response);
  if (!refresh && Number.isFinite(auth.expiresAt) && auth.expiresAt * 1000 < Date.now() + 60_000) {
    return getAuth(client, signal, true);
  }
  return auth;
}

async function fetchForStage(fetchImpl, url, init, stage, signal) {
  try {
    return await fetchImpl(url, { ...init, redirect: "error", signal });
  } catch {
    signal?.throwIfAborted();
    // Never log signed URLs, credentials, or raw HTTP bodies.
    throw new Error(`Could not complete the Sites archive ${stage}.`);
  }
}

async function fileApi(fetchImpl, url, body, auth, stage, signal) {
  const deadline = AbortSignal.timeout(30_000);
  const response = await fetchForStage(fetchImpl, url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${auth.token}`,
      "chatgpt-account-id": auth.account,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  }, stage, signal ? AbortSignal.any([signal, deadline]) : deadline);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const error = new Error(`Sites archive ${stage} failed (HTTP ${response.status}).`);
    error.status = response.status;
    throw error;
  }
  try {
    return await response.json();
  } catch {
    throw new Error(`Sites archive ${stage} returned an invalid response.`);
  }
}

function httpsStorageUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("The Sites archive upload did not return a valid storage URL.");
  }
  const host = url.hostname.replace(/\.$/, "");
  if (url.protocol !== "https:" || url.username || url.password || url.hash
      || (url.port && url.port !== "443") || !host.includes(".")
      || isIP(host.replace(/^\[|\]$/g, "")) || /\.(localhost|local|internal)$/.test(host)) {
    throw new Error("The Sites archive upload returned an invalid HTTPS storage destination.");
  }
  return url.href;
}

async function* fileChunks(file, size, signal) {
  for (let offset = 0; offset < size;) {
    signal.throwIfAborted();
    const chunk = Buffer.allocUnsafe(Math.min(256 * 1024, size - offset));
    const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
    if (!bytesRead) throw new Error("The Sites archive changed during upload.");
    offset += bytesRead;
    yield chunk.subarray(0, bytesRead);
  }
}

async function putBlob(fetchImpl, record, file, size, signal) {
  const url = httpsStorageUrl(record.upload_url);
  const deadline = AbortSignal.timeout(300_000);
  signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  for (let attempt = 0; attempt < 5; attempt++) {
    const headers = new Headers({
      "content-length": String(size),
      "x-ms-blob-type": "BlockBlob",
      "x-ms-client-request-id": randomUUID(),
    });
    for (const [name, value] of Object.entries(record.upload_headers ?? {})) {
      if (typeof value !== "string" || reservedBlobHeaders.has(name.toLowerCase())) {
        throw new Error("The Sites archive upload returned invalid storage headers.");
      }
      try {
        headers.set(name, value);
      } catch {
        throw new Error("The Sites archive upload returned invalid storage headers.");
      }
    }
    let error;
    try {
      const response = await fetchForStage(fetchImpl, url, {
        method: "PUT", headers, body: fileChunks(file, size, signal), duplex: "half",
      }, "transfer", signal);
      await response.body?.cancel().catch(() => {});
      if (response.ok) return;
      error = new Error(`Sites archive transfer failed (HTTP ${response.status}).`);
      if (![502, 503, 504].includes(response.status)) throw error;
    } catch (failure) {
      if (error || signal.aborted) throw failure;
      error = failure;
    }
    if (attempt === 4) throw error;
    await delay(125 * (2 ** attempt), undefined, { signal });
  }
}

function uploadContext(tool, model) {
  const meta = tool._meta;
  const uri = meta?._codex_apps?.resource_uri;
  const action = typeof uri === "string" ? uri.split("/").filter(Boolean).at(-1) : undefined;
  const connectorId = meta?.connector_id;
  return action && typeof connectorId === "string" && typeof model === "string"
    ? { codex_connector_id: connectorId, codex_action_name: action, codex_model: model }
    : {};
}

export async function uploadArchive({ path, client, tool, model, signal }, { fetchImpl = fetch } = {}) {
  signal?.throwIfAborted();
  let file;
  try {
    // Refuse direct symlinks, and do not hang on a named pipe before checking the type.
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new Error("Cannot open the local Sites archive as a regular file. Check the path and permissions.");
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size) throw new Error("The Sites archive must be a non-empty regular file.");
    if (stat.size > maxBytes) throw new Error("The Sites archive exceeds Codex's 512 MiB upload limit.");
    const header = Buffer.alloc(512);
    await file.read(header, 0, header.length, 0);
    if (!(header[0] === 0x1f && header[1] === 0x8b && header[2] === 0x08)
        && header.toString("ascii", 257, 262) !== "ustar") {
      throw new Error("The Sites archive is not a tar or gzip-compressed tar file.");
    }

    const create = { file_name: basename(path), file_size: stat.size, use_case: "codex", ...uploadContext(tool, model) };
    let auth = await getAuth(client, signal);
    let record;
    try {
      record = await fileApi(fetchImpl, filesUrl, create, auth, "creation", signal);
    } catch (error) {
      if (error.status !== 401) throw error;
      auth = await getAuth(client, signal, true);
      record = await fileApi(fetchImpl, filesUrl, create, auth, "creation", signal);
    }
    if (typeof record?.file_id !== "string" || !/^[\w-]{1,256}$/.test(record.file_id)) {
      throw new Error("The Sites archive upload did not return a valid file ID.");
    }
    await putBlob(fetchImpl, record, file, stat.size, signal);
    const after = await file.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
      throw new Error("The Sites archive changed during upload; the tool call was not sent.");
    }

    const deadline = AbortSignal.timeout(30_000);
    const finalizeSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const url = `${filesUrl}/${record.file_id}/uploaded`;
    while (true) {
      const finalized = await fileApi(fetchImpl, url, {}, auth, "finalization", finalizeSignal);
      if (finalized?.status === "success") {
        return { download_url: httpsStorageUrl(finalized.download_url), file_id: record.file_id };
      }
      if (finalized?.status !== "retry") throw new Error("ChatGPT could not finalize the Sites archive upload.");
      await delay(250, undefined, { signal: finalizeSignal });
    }
  } finally {
    await file.close();
  }
}
