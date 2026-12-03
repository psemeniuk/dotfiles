# ChatGPT Sites for Pi

This local Pi package registers **ChatGPT Sites** as a deferred MCP toolset. It
runs the installed Codex CLI's App Server over stdin/stdout and uses an
ephemeral thread without starting a model turn. It does not read OAuth files
or call the Sites backend directly.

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

Direct App Server calls cannot upload local build archives in place of
`archive` paths. The two Sites save tools reject that argument with an actionable
message instead of attempting an upload or silently switching modes. Use the
native Codex Sites workflow for local archive uploads. The App Server protocol
is experimental and this package was verified against Codex CLI 0.173.0.

Run `npm test` from this package directory. The automated tests do not require a
real Codex login and do not contact ChatGPT Sites.
