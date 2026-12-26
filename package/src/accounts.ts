import { spawn } from "node:child_process"
import type { ChildProcessByStdio } from "node:child_process"
import { randomBytes } from "node:crypto"
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { createInterface } from "node:readline"
import type { Readable } from "node:stream"
import { basename, dirname, join } from "node:path"
import { homedir } from "node:os"
import { fileURLToPath } from "node:url"
import { accountHome, type Account } from "./config.js"

// The guided login: the PLUGIN launches the SHIPPED headless OIDC driver
// (src/oidc_login.py) instead of the `vibe --setup` Rust TUI, which cannot run
// without an interactive terminal (it exits instantly, the browser never
// opens, and the launcher would blind-poll for 10 minutes - a never-mask
// violation). The driver drives vibe's own headless OIDC service with the
// file-keyring environment (the JSON-file backend stores the OIDC session and
// is selected through PYTHON_KEYRING_BACKEND/PYTHONPATH), and
// VIBE_FILE_KEYRING_PATH points the login DIRECTLY at the account's own
// store, and VIBE_HOME (route D) lands the fresh OIDC session slot under
// the account's own home ~/.vibe/accounts/<slug>, so each account's
// session, store and seal key are isolated together. The tokens land in
// the account's own file; the original store is
// never in the flow - no backup, no restore, never destructive by
// construction. All launch/time/filesystem operations are injectable, so
// the flow is testable offline and deterministically.

/** The vibe CLI's own original credential store: never a plugin account's target - the copy helper's default SOURCE. */
export const originalStorePath = () => join(homedir(), ".vibe", "file_keyring.json")

/** The JSON-file keyring backend SHIPS WITH THE PLUGIN (src/vibe_file_keyring.py, a plain-file store). */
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
 * Run the guided login for the REQUIRED account: launch the shipped headless
 * OIDC driver with the file-keyring environment (the JSON-file backend)
 * and VIBE_FILE_KEYRING_PATH at the account's OWN store - the login writes
 * DIRECTLY into it, the original store is never in the flow - and VIBE_HOME
 * at the account's own home, so the fresh session slot
 * (oidc_tokens.sealed.json) lands under ~/.vibe/accounts/<slug> and the
 * login is self-contained per account (the store carries the seal key, the
 * home carries the session; the crash dump stays at the CLI's hardcoded
 * ~/.vibe root, unaffected). Wait for
 * the store to receive the new credential. The driver's exit is the sign-in's
 * verdict: a failure REJECTS immediately with the real captured output; a
 * clean exit resolves and the store poll confirms the credential landed.
 * Resolves { status: "completed", authUrl } once the store changed,
 * { status: "timeout" } after timeoutMs.
 */
export async function onboardLogin(account: Account, deps: LoginDeps = {}): Promise<LoginResult> {
  // The module test seam (_setLoginDeps) overrides per key when set (launch,
  // read, time - whatever it provides); keys the caller passed and the seam
  // does not set (confirmLogin's onAuthUrl relay) survive. `undefined`
  // restores production entirely.
  const effective: LoginDeps = { ...deps, ...overrideDeps }
  const storePath = account.credentials
  const now = effective.now ?? Date.now
  const pollMs = effective.pollMs ?? 2000
  const deadline = now() + (effective.timeoutMs ?? 600_000)
  const sleep = sleepDefault
  const read = effective.read ?? readOptional
  const launch = effective.launch ?? launchDefault
  const resolveArgv = effective.loginArgv ?? loginArgvDefault

  const before = await read(storePath)

  // The file-keyring backend must be selected and importable, or the OIDC
  // save cannot write the account's own store. The bridge's own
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
  // The account's own store is ALWAYS the target: there is no default
  // account, so the VIBE_FILE_KEYRING_PATH override is unconditional.
  env.VIBE_FILE_KEYRING_PATH = account.credentials
  // Route D - the per-account Vibe home: the login's OIDC SESSION slot
  // (~/.vibe/accounts/<slug>/oidc_tokens.sealed.json) follows VIBE_HOME, so
  // a fresh login lands its session inside the account's own home - together
  // with the store's seal key (the split-store repair) the login is
  // self-contained per account. The store stays under the absolute
  // VIBE_FILE_KEYRING_PATH (FileKeyring never reads VIBE_HOME). Forced over
  // any inherited VIBE_HOME - isolation is never ambient.
  env.VIBE_HOME = accountHome(account.namespace)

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
  const verdict = await storePoll
  // A completed sign-in must leave a WHOLE store: the sealing key and the
  // sealed tokens in the one file the bridge reads. A split store (key only
  // in the CLI's original store) unseals nothing and silently collapses the
  // model list, so heal it here with the same read/exists dependencies.
  if (verdict === "completed") {
    try {
      await ensureSealingKey(storePath, { read })
    } catch (error) {
      console.error(
        "Mistral Vibe: the sealing key could not be added to the account store",
        error instanceof Error ? error.message : String(error),
      )
    }
  }
  return { status: verdict, authUrl: reportedUrl }
}

// --- the optional copy (design section 4): the one-time original-store copy --

/**
 * The verdict of the one-time original-store copy: the bytes were copied to
 * the target, the target already existed (never overwritten - "already
 * claimed by another account" resolves here), or the source was absent (the
 * flow continues into the guided sign-in, which starts fresh).
 */
export type CopyResult =
  { status: "copied" } | { status: "skipped-target-exists" } | { status: "skipped-source-absent" }

/**
 * The one-time copy's injectable filesystem (the LoginDeps pattern): every
 * operation defaults to the real fs and can be substituted offline. The
 * SOURCE is only ever READ - no dep writes, moves, or deletes it.
 */
export interface CopyDeps {
  /** The source path to copy FROM. Default: originalStorePath(). */
  sourcePath?: () => string
  /** Whether a path exists. Default: a stat probe (ENOENT = absent, any other error throws). */
  exists?: (path: string) => Promise<boolean>
  /** Read the source's raw bytes. Default: fs.readFile. */
  read?: (path: string) => Promise<Buffer>
  /** Write the temp file's bytes. Default: fs.writeFile. */
  write?: (path: string, bytes: Buffer) => Promise<void>
  /** Atomically rename the temp file onto the target. Default: fs.rename. */
  rename?: (from: string, to: string) => Promise<void>
  /** Remove the temp file after a failed copy (best-effort). Default: fs.rm with force. */
  remove?: (path: string) => Promise<void>
}

const existsDefault = async (path: string): Promise<boolean> => {
  try {
    await stat(path)
    return true
  } catch (error) {
    // Only ENOENT means "absent"; every other failure (permissions, ...) is
    // REAL and must surface - masking it as a skip would lie to the caller.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

const readBytesDefault = (path: string) => readFile(path)
const writeFileDefault = (path: string, bytes: Buffer) => writeFile(path, bytes)
const renameDefault = (from: string, to: string) => rename(from, to)
const removeDefault = (path: string) => rm(path, { force: true })

/** The temp file lives IN the target's directory (same volume - the rename stays atomic). */
const tempTargetPath = (target: string) =>
  join(dirname(target), `.${basename(target)}.copy-${randomBytes(6).toString("hex")}.tmp`)

/** The keyring service and entry Vibe seals OIDC tokens with. */
const OIDC_SERVICE = "ai.mistral.vibe.oidc"
const OIDC_KEY_ENTRY = "cli-oidc:v1:key"

/** What the sealing-key migration found (or did) for one account store. */
export type SealingKeyResult = { status: "present" | "copied" | "no-store" | "no-source-key" }

export interface SealingKeyDeps {
  /** The store to copy the key FROM. Default: originalStorePath(). */
  sourcePath?: () => string
  exists?: (path: string) => Promise<boolean>
  /** Read a store's content (text or bytes - both flow in from the login deps). */
  read?: (path: string) => Promise<string | Buffer | undefined>
  write?: (path: string, bytes: Buffer) => Promise<void>
  rename?: (from: string, to: string) => Promise<void>
  remove?: (path: string) => Promise<void>
}

/**
 * THE SPLIT-STORE REPAIR: an account store that carries sealed OIDC tokens
 * must also carry the KEY that sealed them - Vibe reads both entries from the
 * one keyring store the plugin points `VIBE_FILE_KEYRING_PATH` at. The field
 * failure: the key lived only in the vibe CLI's own `~/.vibe/file_keyring.json`
 * while `file_keyring.<slug>.json` held `cli-oidc:v1:tokens`, so unsealing
 * answered None, the probe fell back to `source: local` (one model,
 * authenticated: false) and the model list silently collapsed.
 *
 * The migration copies ONLY the missing key entry into the account store:
 * the source is opened READ-ONLY (it stays the CLI's own estate, never
 * written), the write is ATOMIC (temp file in the target's directory, then
 * rename), the sealed tokens are preserved, and a store that is already whole
 * is left untouched. An unreadable store or source throws with the REAL parse
 * cause - never a silent rewrite.
 */
export async function ensureSealingKey(target: string, deps: SealingKeyDeps = {}): Promise<SealingKeyResult> {
  const effective: SealingKeyDeps = { ...deps, ...sealingKeyOverride }
  const source = effective.sourcePath?.() ?? originalStorePath()
  const exists = effective.exists ?? existsDefault
  const read = effective.read ?? readBytesDefault
  const write = effective.write ?? writeFileDefault
  const renameTo = effective.rename ?? renameDefault
  const remove = effective.remove ?? removeDefault
  const text = (value: string | Buffer | undefined, path: string) => {
    if (value === undefined) throw new Error(`The keyring store could not be read: ${path}`)
    return typeof value === "string" ? value : value.toString("utf8")
  }
  if (!(await exists(target))) return { status: "no-store" }
  const store = JSON.parse(text(await read(target), target)) as Record<string, Record<string, string>>
  if (typeof store[OIDC_SERVICE]?.[OIDC_KEY_ENTRY] === "string") return { status: "present" }
  if (!(await exists(source))) return { status: "no-source-key" }
  const origin = JSON.parse(text(await read(source), source)) as Record<string, Record<string, string>>
  const key = origin[OIDC_SERVICE]?.[OIDC_KEY_ENTRY]
  if (typeof key !== "string" || key.length === 0) return { status: "no-source-key" }
  const merged = {
    ...store,
    [OIDC_SERVICE]: { ...(store[OIDC_SERVICE] ?? {}), [OIDC_KEY_ENTRY]: key },
  }
  const temp = tempTargetPath(target)
  try {
    await write(temp, Buffer.from(JSON.stringify(merged), "utf8"))
    await renameTo(temp, target)
  } catch (error) {
    await remove(temp).catch(() => {})
    throw error
  }
  return { status: "copied" }
}

/**
 * The one-time copy of the vibe CLI's ORIGINAL store into a new account's
 * own store (the plugin's `--copy-login` convenience): the source is opened
 * READ-ONLY - it is never written, moved, or deleted, and it stays the vibe
 * CLI's own estate - and the target is written ATOMICALLY: the bytes land in
 * a temp file inside the target's directory and are renamed onto the target,
 * so a failure leaves no partial target and no leftover temp file. An
 * existing target is never overwritten (idempotent by construction: the skip
 * happens before the source is even read), and an absent source skips the
 * copy so the sign-in starts fresh. Any fs failure throws with the REAL
 * cause after the cleanup. No caller is wired yet: the plugin's `--copy-login`
 * flag branch is the intended production call site.
 */
export async function copyOriginalStoreOnce(target: string, deps: CopyDeps = {}): Promise<CopyResult> {
  // The module test seam (_setCopyDeps) overrides per key when set;
  // `undefined` restores production entirely (the _setLoginDeps pattern).
  const effective: CopyDeps = { ...deps, ...copyOverrideDeps }
  const source = effective.sourcePath?.() ?? originalStorePath()
  const exists = effective.exists ?? existsDefault
  const read = effective.read ?? readBytesDefault
  const write = effective.write ?? writeFileDefault
  const renameTo = effective.rename ?? renameDefault
  const remove = effective.remove ?? removeDefault
  // An existing target is claimed: skip BEFORE the source is even read.
  if (await exists(target)) return { status: "skipped-target-exists" }
  if (!(await exists(source))) return { status: "skipped-source-absent" }
  const bytes = await read(source)
  const temp = tempTargetPath(target)
  try {
    await write(temp, bytes)
    await renameTo(temp, target)
  } catch (error) {
    // The atomicity cleanup: no partial temp file survives a failed copy.
    // Best-effort - the REAL cause is the failure thrown below.
    await remove(temp).catch(() => {})
    throw error
  }
  return { status: "copied" }
}

// Test seam (the _set* pattern): substitute the login's launch/read/time so
// the guided command flow is testable offline. `undefined` restores production.
let overrideDeps: LoginDeps | undefined
export function _setLoginDeps(deps: LoginDeps | undefined) {
  overrideDeps = deps
}

// Test seam (the _set* pattern): substitute the sealing-key migration's
// filesystem deps so it is testable offline - no test ever reads the user's
// real ~/.vibe store. `undefined` restores production.
let sealingKeyOverride: SealingKeyDeps | undefined
export function _setSealingKeyDeps(deps: SealingKeyDeps | undefined) {
  sealingKeyOverride = deps
}

// Test seam (the _set* pattern): substitute the copy's filesystem deps so the
// one-time copy is testable offline - no test ever reads the real ~/.vibe
// store. `undefined` restores production.
let copyOverrideDeps: CopyDeps | undefined
export function _setCopyDeps(deps: CopyDeps | undefined) {
  copyOverrideDeps = deps
}
