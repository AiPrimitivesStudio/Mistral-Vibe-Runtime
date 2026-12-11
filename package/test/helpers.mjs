import { spawn } from "node:child_process"
import { existsSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

export const packageDir = fileURLToPath(new URL("..", import.meta.url))

/** The Vibe tool's Python interpreter: explicit override, else the uv tool layout per platform. */
export function vibePython() {
  if (process.env.OPENCODE_VIBE_PYTHON) return process.env.OPENCODE_VIBE_PYTHON
  const candidates =
    process.platform === "win32"
      ? [join(process.env.APPDATA ?? "", "uv", "tools", "mistral-vibe", "Scripts", "python.exe")]
      : [join(homedir(), ".local", "share", "uv", "tools", "mistral-vibe", "bin", "python")]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(
    "The mistral-vibe Python interpreter was not found in the uv tool directory. " +
      "Set OPENCODE_VIBE_PYTHON to the tool's python executable to run the Python-spawning tests.",
  )
}

export const bridgePath = join(packageDir, "src", "bridge.py")

/**
 * Run the bridge directly over its stdin/stdout protocol, with exactly the
 * environment the host packages would inject (imported from the real
 * process.ts). Resolves with every event emitted, rejects when the child
 * fails.
 */
export async function runBridge(request, { env, timeoutMs = 60_000 } = {}) {
  const child = spawn(vibePython(), ["-u", bridgePath], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: { ...env, PYTHONUNBUFFERED: "1" },
  })
  const events = []
  let stderr = ""
  let stdout = ""
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      reject(new Error(`bridge timed out after ${timeoutMs}ms. stderr: ${stderr.slice(0, 2000)}`))
    }, timeoutMs)
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.stdout.on("data", (chunk) => {
      stdout += chunk
      let index
      while ((index = stdout.indexOf("\n")) >= 0) {
        const line = stdout.slice(0, index).trim()
        stdout = stdout.slice(index + 1)
        if (!line) continue
        try {
          events.push(JSON.parse(line))
        } catch {
          reject(new Error(`bridge emitted invalid JSON: ${line.slice(0, 200)}`))
          child.kill("SIGKILL")
          return
        }
      }
    })
    child.stderr.on("data", (chunk) => (stderr += chunk))
    child.on("close", (code) => {
      clearTimeout(timer)
      const terminal = events.at(-1)
      if (code !== 0 || !terminal || !["catalog", "result", "error", "budget"].includes(terminal.type)) {
        reject(
          new Error(
            `bridge exited unexpectedly (code=${code}, last=${terminal?.type}). stderr: ${stderr.slice(0, 2000)}`,
          ),
        )
        return
      }
      resolve({ events, code })
    })
  })
  child.stdin.write(JSON.stringify(request) + "\n")
  child.stdin.end()
  return done
}

/** Poll a predicate until it returns a truthy value. */
export async function poll(fn, { timeoutMs = 90_000, intervalMs = 2000, label = "condition" } = {}) {
  const start = Date.now()
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// The Windows teardown locks: a killed child releases its file handles
// asynchronously after child.kill() returns (TerminateProcess is not
// instantaneous), and Defender/AV briefly holds scan handles on freshly
// written files. An rmSync racing either fails with these codes on
// windows-latest while passing on a dev machine, so the cleanup paths that
// follow a spawn/kill must retry them, bounded.
const TRANSIENT_RM_CODES = ["EBUSY", "EPERM", "ENOTEMPTY"]

/**
 * Remove a file or directory tree, retrying Windows' transient teardown locks
 * (EBUSY/EPERM/ENOTEMPTY) with a capped backoff until the bound is reached.
 * Any other error propagates immediately; a persistent lock rethrows the last
 * error once the bound expires.
 */
export async function rmTree(path, { timeoutMs = 10_000, firstDelayMs = 25, maxDelayMs = 250, rm = rmSync } = {}) {
  const deadline = Date.now() + timeoutMs
  let delay = firstDelayMs
  for (;;) {
    try {
      rm(path, { recursive: true, force: true })
      return
    } catch (error) {
      if (!TRANSIENT_RM_CODES.includes(error?.code)) throw error
      if (Date.now() >= deadline) throw error
      await sleep(delay)
      delay = Math.min(delay * 2, maxDelayMs)
    }
  }
}
