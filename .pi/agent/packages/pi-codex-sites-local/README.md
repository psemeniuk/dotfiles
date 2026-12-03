# ChatGPT Sites for Pi

This local Pi package registers **ChatGPT Sites** as a deferred MCP toolset. It
runs the installed Codex CLI's App Server over stdin/stdout and uses an
ephemeral thread without starting a model turn or reading OAuth files. All
Sites tool calls go through App Server.

- Enable the package in Pi settings (or disable it through `pi config`).
- Make sure `codex` is on Pi's PATH and `codex login status` reports a ChatGPT
  login, not an API key. Pi warns at session startup if this check fails.
  After fixing it, run `/reload`.
- Check the server in `/mcp`, or ask Pi to find the native Sites tools with
  `tool_search`. For example, “List my ChatGPT Sites without making changes.”
  Tools are also callable through codemode.

The bridge takes the current tool catalog, descriptions, schemas, and annotations
from `codex_apps` and forwards the native results. Pi prefixes the tool names
with `mcp__chatgpt_sites__`. A tool that is not marked read-only requires
interactive approval. Sites may return sensitive information or scoped
credentials, which can be recorded in the Pi session, so only approve those
calls when needed and do not share the resulting transcript.

For a local build, pass the absolute path of the deployment tar archive as
`archive` to `sites.save_site_version` or `sites.save_version_and_deploy_private`.
The confirmation shows the path. On approval, the bridge uses Codex’s ChatGPT
session in memory to stream the archive through the file-upload endpoint used
by Codex, then gives App Server the file reference. It does not send the
session token to the storage host or log the signed URLs. The archive must
match the pushed commit and the format required by the native schema. For a
separate deploy, pass the returned version ID to the appropriate deploy tool.
An upload failure stops the save; it never silently switches to remote build.

The App Server protocol and the Codex file-upload endpoint are version-sensitive
and this implementation targets Codex CLI 0.173.0.

Run `npm test` from this package directory. The automated tests do not require a
real Codex login and do not contact ChatGPT Sites.
