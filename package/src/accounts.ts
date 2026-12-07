import { spawn } from "node:child_process"
import type { ChildProcessByStdio } from "node:child_process"
import { readFile } from "node:fs/promises"
import { createInterface } from "node:readline"
import type { Readable } from "node:stream"
import { join, dirname } from "node:path"
import { homedir } from "node:os"
import { fileURLToPath } from "node:url"
import type { Account } from "./config.js"

// The guided login: the PLUGIN launches the SHIPPED headless OIDC driver
// (src/oidc_login.py) instead of the `vibe --setup` Rust TUI, which cannot run
// without an interactive terminal (it exits instantly, the browser never
// opens, and the launcher would blind-poll for 10 minutes - a never-mask
// violation). The driver drives vibe's own headless OIDC service with the
// environment the Windows OIDC keyring bug demands (mistralai/mistral-vibe#841:
// the default Windows Credential Manager rejects the ~2KB OIDC token blob,
// CredWrite WinError 1783 - a bare setup ALWAYS fails on Windows), and
// VIBE_FILE_KEYRING_PATH points the login DIRECTLY at the account's own
// store. The tokens land in the account's own file; the original store is
// never in the flow - no backup, no restore, never destructive by
// construction. All launch/time/filesystem operations are injectable, so
// the flow is testable offline and deterministically.

/** The original (default) Vibe credential store - the main account's login. */
export const originalStorePath = () => join(homedir(), ".vibe", "file_keyring.json")

/** The file-keyring backend SHIPS WITH THE PLUGIN (src/vibe_file_keyring.py - the #841 fix). */
const backendDir = () => dirname(fileURLToPath(import.meta.url))

/** The headless OIDC sign-in driver SHIPS WITH THE PLUGIN (src/oidc_login.py, next to this module). */
export const oidcLoginDriver = () => join(dirname(fileURLToPath(import.meta.url)), "oidc_login.py")

export interface LoginResult {
  /** The store poll's verdict: the credential landed, or the deadline passed. */
  status: "completed" | "timeout"
  /** The driver's AUTH_URL relay, when it reported one (for the browser-less case). */
  authUrl?: string
}

export interface LoginDeps {
  /** Epoch clock for the wait deadline. Default: Date.now. */
  now?: () => number
  /** Poll interval in ms. Default: 2000. */
  pollMs?: number
  /** How long to wait for the login. Default: 10 minutes. */
  timeoutMs?: number
  /** The argv to launch: the interpreter + the shipped driver (injected for tests). */
  loginArgv?: () => Promise<readonly string[]> | readonly string[]
  /**
   * Launch the driver with the given env (injected for tests). onAuthUrl fires
   * the moment the driver reports its authorization URL; the promise settles
   * at the driver's exit and REJECTS on failure with the real captured output.
   */
  launch?: (
    argv: readonly string[],
    env: Record<string, string | undefined>,
    onAuthUrl?: (url: string) => void,
  ) => Promise<void>
  /** The driver's AUTH_URL relay, fired as soon as it is reported. */
  onAuthUrl?: (url: string) => void
  /** Read a store's content, or undefined when absent (injected for tests). */
  read?: (path: string) => Promise<string | undefined>
}

const readOptional = async (path: string) =>
  await readFile(path, "utf8").then(
    (content) => content,
    () => undefined,
  )

const sleepDefault = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// --- the production launch: the interpreter + the shipped driver -------------

/** The driver child's shape (stdin ignored, stdout/stderr piped - never ignored). */
type DriverChild = ChildProcessByStdio<null, Readable, Readable>

interface DriverSpawnOptions {
  env: Record<string, string | undefined>
  stdio: ["ignore", "pipe", "pipe"]
  windowsHide: boolean
  detached: boolean
}

type DriverSpawn = (command: string, args: readonly string[], options: DriverSpawnOptions) => DriverChild

const spawnDriver: DriverSpawn = (command, args, options) => spawn(command, args, options)

// Test seam: substitute the child-process spawn so launchDefault's driver
// piping is testable offline (no test ever spawns a real process).
let driverSpawn: DriverSpawn = spawnDriver
export function _setSpawn(fn: DriverSpawn | undefined) {
  driverSpawn = fn ?? spawnDriver
}

const AUTH_URL_PREFIX = "AUTH_URL:"
const STATUS_PREFIX = "STATUS:"
// Bounded tails: a runaway driver must not flood the failure message, but the
// END of the output (where the real cause sits) must survive.
const TAIL_LIMIT = 4000

const keepTail = (tail: string, chunk: string) => (tail + chunk).slice(-TAIL_LIMIT)

const failureWithTail = (cause: string, stderrTail: string, stdoutTail: string) => {
  const real = [stderrTail.trim(), stdoutTail.trim()].filter(Boolean).join("\n")
  return real ? `${cause}\n${real}` : cause
}

/**
 * Launch the shipped driver and observe it for its whole life: the AUTH_URL
 * line is relayed the moment it appears (the user can click it when no
 * browser opens), both streams are captured to bounded tails, and the child's
 * exit is the verdict - a non-zero exit, or an early close with error output
 * but no verdict, REJECTS IMMEDIATELY with the REAL captured stderr/stdout
 * tail (the never-mask fail-fast: no more silent 10-minute polls after an
 * instant TUI death). A clean exit-0 with the driver's verdict resolves; the
 * caller's store poll remains the ground truth for "completed".
 */
const launchDefault = (
  argv: readonly string[],
  env: Record<string, string | undefined>,
  onAuthUrl?: (url: string) => void,
) =>
  new Promise<void>((resolve, reject) => {
    let child: DriverChild
    try {
      child = driverSpawn(argv[0]!, argv.slice(1), {
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: false,
      })
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    let authUrl: string | undefined
    let stdoutTail = ""
    let stderrTail = ""
    let verdict = false
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => (stdoutTail = keepTail(stdoutTail, chunk)))
    // Line-by-line: the AUTH_URL relay fires the moment the URL is complete,
    // whatever chunk boundary it straddles.
    createInterface({ input: child.stdout }).on("line", (line) => {
      const text = line.trim()
      if (text.startsWith(AUTH_URL_PREFIX)) {
        const url = text.slice(AUTH_URL_PREFIX.length).trim()
        if (url && authUrl === undefined) {
          authUrl = url
          onAuthUrl?.(url)
        }
      } else if (text.startsWith(STATUS_PREFIX)) verdict = true
    })
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk: string) => (stderrTail = keepTail(stderrTail, chunk)))
    child.once("error", (error) =>
      reject(
        new Error(
          `The sign-in driver could not be started. (${error instanceof Error ? error.message : String(error)})`,
        ),
      ),
    )
    child.once("close", (code) => {
      if (code !== 0) {
        reject(new Error(failureWithTail(`The sign-in driver exited with code ${code}.`, stderrTail, stdoutTail)))
      } else if (!verdict && (stderrTail.trim() || stdoutTail.trim())) {
        reject(new Error(failureWithTail("The sign-in driver closed without its verdict:", stderrTail, stdoutTail)))
      } else {
        resolve()
      }
    })
  })

/** The launch argv: the resolved interpreter + the shipped driver (never the vibe TUI binary). */
const loginArgvDefault = async (): Promise<readonly string[]> => {
  const { python } = await import("./process.js")
  return [await python(), oidcLoginDriver()]
}

/**
 * Run the guided login for an account (or the main account when undefined):
 * launch the shipped headless OIDC driver with the file-keyring environment
 * (the Windows bug #841 fix) plus VIBE_FILE_KEYRING_PATH for named accounts -
 * the login writes DIRECTLY into the account's own store - and wait for the
 * store to receive the new credential. The driver's exit is the sign-in's
 * verdict: a failure REJECTS immediately with the real captured output; a
 * clean exit resolves and the store poll confirms the credential landed.
 * Resolves { status: "completed", authUrl } once the store changed,
 * { status: "timeout" } after timeoutMs. The original store is never in the
 * flow for named accounts.
 */
export async function onboardLogin(account: Account | undefined, deps: LoginDeps = {}): Promise<LoginResult> {
  // The module test seam (_setLoginDeps) overrides per key when set (launch,
  // read, time - whatever it provides); keys the caller passed and the seam
  // does not set (confirmLogin's onAuthUrl relay) survive. `undefined`
  // restores production entirely.
  const effective: LoginDeps = { ...deps, ...overrideDeps }
  const storePath = account?.credentials ?? originalStorePath()
  const now = effective.now ?? Date.now
  const pollMs = effective.pollMs ?? 2000
  const deadline = now() + (effective.timeoutMs ?? 600_000)
  const sleep = sleepDefault
  const read = effective.read ?? readOptional
  const launch = effective.launch ?? launchDefault
  const resolveArgv = effective.loginArgv ?? loginArgvDefault

  const before = await read(storePath)

  // The Windows keyring fix (#841): the file backend must be selected and
  // importable, or the OIDC save dies with WinError 1783. The bridge's own
  // environment() builds the same trio; the login flow needs it too. The
  // UTF-8 IO pair matches the bridge's environment: the driver's output is
  // PIPED and read as UTF-8 - a real error tail must never garble through a
  // legacy Windows codepage.
  const env: Record<string, string | undefined> = {
    VIBE_CLI_OIDC_ENABLED: "1",
    PYTHON_KEYRING_BACKEND: "vibe_file_keyring.FileKeyring",
    PYTHONPATH: [backendDir(), process.env.PYTHONPATH].filter(Boolean).join(";"),
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
  }
  if (account?.credentials !== undefined) env.VIBE_FILE_KEYRING_PATH = account.credentials

  const argv = await resolveArgv()
  let reportedUrl: string | undefined
  let launchDone = false
  const launched = (async () => {
    try {
      await launch(argv, env, (url) => {
        reportedUrl = url
        effective.onAuthUrl?.(url)
      })
    } finally {
      launchDone = true
    }
  })()
  // The store poll runs CONCURRENTLY with the launch: the credential can land
  // slightly before the driver's own exit, and the deadline (10 minutes)
  // bounds a wedged child (the driver self-bounds at ~320s, well inside it).
  // The poll stops once the driver has exited - its exit is the verdict, so
  // there is nothing left to wait for; only a launch rejection propagates,
  // IMMEDIATELY: the fail-fast.
  const storePoll = (async () => {
    while (now() < deadline) {
      await sleep(pollMs)
      const current = await read(storePath)
      if (current !== undefined && current !== before) return "completed"
      if (launchDone) return "timeout"
    }
    return "timeout"
  })()
  await Promise.race([launched, storePoll])
  return { status: await storePoll, authUrl: reportedUrl }
}

// Test seam (the _set* pattern): substitute the login's launch/read/time so
// the guided command flow is testable offline. `undefined` restores production.
let overrideDeps: LoginDeps | undefined
export function _setLoginDeps(deps: LoginDeps | undefined) {
  overrideDeps = deps
}
