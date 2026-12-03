import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const loginWarning = "ChatGPT Sites: Codex CLI is not signed in with ChatGPT. Run codex login, then /reload in Pi.";

// Check the official CLI, not its credential store. API-key login is not Sites access.
export async function checkCodexLogin() {
  try {
    const { stdout, stderr } = await exec("codex", ["login", "status"], {
      timeout: 3000,
      maxBuffer: 16 * 1024,
      windowsHide: true,
    });
    return /^Logged in using ChatGPT(?:\s|$)/m.test(`${stdout}\n${stderr}`)
      ? undefined
      : loginWarning;
  } catch (error) {
    if (error.code === "ENOENT") {
      return "ChatGPT Sites: Codex CLI was not found on PATH. Install Codex CLI, run codex login, then /reload in Pi.";
    }
    if (error.code === 1) return loginWarning;
    return "ChatGPT Sites: Could not check Codex CLI login. Run codex login status, then /reload in Pi.";
  }
}
