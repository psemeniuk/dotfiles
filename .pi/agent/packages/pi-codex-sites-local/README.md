# ChatGPT Sites for Pi

This local Pi package registers **ChatGPT Sites** as a deferred MCP toolset. It
runs the installed Codex CLI's App Server over stdin/stdout and uses an
ephemeral thread without starting a model turn or reading OAuth files. All
Sites tool calls go through App Server.

- Enable the package in Pi settings (or disable it through `pi config`).
- Make sure `codex` is on Pi's PATH and `codex login status` reports a ChatGPT
  login, not an API key. If the check fails, Pi warns at session startup and
  loads neither the Sites tools nor the `chatgpt-sites` skill. After fixing it,
  run `/reload`.
- Check the server in `/mcp`, or ask Pi to find the native Sites tools with
  `tool_search`. For example, “List my ChatGPT Sites without making changes.”
  Tools are also callable through codemode.
- Pi loads the `chatgpt-sites` skill for matching tasks. Use
  `/skill:chatgpt-sites` to invoke it explicitly. It locates the latest complete
  stable Sites plugin in the local Codex cache and points to its workflow and
  references, with a public documentation fallback. The skill's source helper
  passes short-lived credentials directly from App Server to the installed
  Codex helper over stdin; do not paste them into Pi or shell commands.

The bridge takes the current tool catalog, descriptions, schemas, and annotations
from `codex_apps` and forwards the native results. Pi prefixes the tool names
with `mcp__chatgpt_sites__`. This extension does not add confirmation prompts;
native Sites authorization and other Pi policies still apply. Site operations
can publish changes or return sensitive information or scoped credentials. Do
not share session transcripts that contain credentials.

For a local build, pass the absolute path of the deployment tar archive as
`archive` to `sites.save_site_version` or `sites.save_version_and_deploy_private`.
The bridge uses Codex’s ChatGPT session in memory to stream the archive through
the file-upload endpoint used by Codex, then gives App Server the file reference.
It does not send the session token to the storage host or log signed URLs. The
archive must match the pushed commit and the native schema's format. For a
separate deploy, pass the returned version ID to the appropriate deploy tool.
An upload failure stops the save; it never silently switches to remote build.

The App Server protocol and the Codex file-upload endpoint are version-sensitive
and this implementation targets Codex CLI 0.173.0.

Run `npm test` from this package directory. The automated tests do not require a
real Codex login and do not contact ChatGPT Sites.
