---
name: chatgpt-sites
description: "Use when working with ChatGPT Sites: open, create, edit, remix, build, save, deploy, or manage a Site. Covers native Sites tool discovery, installed Codex references, source sync, and local archive publishing in Pi."
---

# ChatGPT Sites

Use the native Sites toolset and the current Codex documentation for work on ChatGPT Sites. Do not select this host for unrelated website tasks. Respect local-only and save-only requests. Preserve an existing Site's audience unless the user asks to change it. New Sites start private. Do not add a separate confirmation step.

## Find the right documentation and tools

Run `node <skill-dir>/scripts/sites.mjs docs`. It locates the newest complete stable Sites plugin in the local Codex cache and prints the native workflow, remix guide, and reference directory. Read the workflow when changing or publishing source. Read only the relevant reference for storage, identity, connected apps, preview, or troubleshooting. The native guide's Codex-specific tool and shell names are not Pi instructions; use the adaptations below. If local references are missing, use the [public Sites docs](https://learn.chatgpt.com/docs/sites) and report that the installed source helper is unavailable rather than guessing its contract.

Use `tool_search` to discover the exact `mcp__chatgpt_sites__` tool and its live schema. If the session exposes Sites only through codemode, use its `searchTools` or `describeTool`. Do not hardcode a sanitized or hashed Pi tool alias. Treat tool descriptions and input schemas as the authority for arguments and returned IDs.

## Open or create source

- **Existing Site:** resolve its exact `project_id` from the tracked manifest or tool response and check its access settings. For source changes, use an existing matching checkout or open into an empty directory with the source helper below. For hosting-only changes, use the relevant native tool; no checkout is required.
- **New hosted Site:** use `create_site` once. Persist the returned ID in `.openai/hosting.json`, preserving other fields. Use codemode to keep the raw response from the model and transcript: output only needed fields such as the ID and expected URL, not source credentials. Do not request publish-on-push; use the explicit save/deploy flow below. Build and verify in the selected directory.
- **Remix:** read the installed remix guide or public Sites guide first. Once the native tool returns the new ID, open that new Site's checkout; do not overwrite the source Site.

A static Site needs a manifest such as `{"project_id":"<id>","static":{"directory":"dist"}}` and an `index.html` in the declared directory. Check the current guide for server-backed builds and storage bindings. Keep credentials and runtime secrets out of source and packaging.

## Sync source and prepare the local archive

Run the bundled helper with Pi's shell tool from the relevant project directory. Pass only **non-secret** JSON on stdin. The helper fetches a short-lived access credential from the local Codex App Server, passes it directly to the installed Codex source helper on stdin, and returns only checkout/build metadata. Do not mint or print that credential in the conversation.

To open source, use an empty directory or a checkout already bound to this Site:

```bash
node "<skill-dir>/scripts/sites.mjs" source <<'JSON'
{"project_id":"<exact ID>"}
JSON
```

For a deployment bundle, run from the selected checkout. Pass the original opening result as `source` if available. Include any remaining checks/build commands as arrays of arguments; use `[]` when already built from unchanged source. This step commits and pushes source, then returns the matching archive and commit ID. It does not publish.

```bash
node "<skill-dir>/scripts/sites.mjs" source <<'JSON'
{"project_id":"<exact ID>","archivePath":"<absolute output archive path>","commands":[]}
JSON
```

## Save and publish

- Pass the exact returned `project_id`, `commit_sha`, and absolute `archive` to the native Sites save tool. Pi uploads the archive automatically. Do not omit a prepared archive or silently switch to a remote build.
- For save-only work, use `save_site_version` and stop after verifying the saved version. For a known owner-only Site, use `save_version_and_deploy_private` when available. Otherwise follow the current guide for saving and deploying the returned version to the existing audience. Do not try a different audience on an access error.
- If a partial failure returns a saved version ID, keep it and reconcile before retrying. Do not re-create the Site or rebuild/re-upload automatically. Poll only a known non-terminal deployment; report the confirmed production URL or the saved version, not a predicted URL.
