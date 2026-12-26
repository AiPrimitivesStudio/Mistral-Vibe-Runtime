import { spawn, type ChildProcessByStdio } from "node:child_process"
import type { Readable, Writable } from "node:stream"
import { access, readFile, realpath } from "node:fs/promises"
import { constants } from "node:fs"
import { delimiter, dirname, join } from "node:path"
import { homedir } from "node:os"
import { fileURLToPath } from "node:url"
import { StringDecoder } from "node:string_decoder"
import { APICallError } from "@ai-sdk/provider"
import { observeCacheHit } from "./cache.js"
import { clearUsageLimited, noteRateLimit, noteUsageLimited } from "./auto.js"
import { resolveConfig, accountHome, type Account, type ResolvedConfig } from "./config.js"
import { Event } from "./protocol.js"
import {
  installRuntime,
  managedRuntime,
  probeVersion,
  REQUIRED_VIBE_VERSION,
  resolveRuntimePython,
  runtimeBase,
} from "./runtime.js"

export interface ProcessSettings {
  /** Plugin options resolved from opencode.json (setup(context.options)). */
  config: ResolvedConfig
  /** The bridge script every spawn runs; the test suite substitutes a scripted one. */
  bridge: string
}

const settings: ProcessSettings = {
  config: resolveConfig(undefined),
  bridge: fileURLToPath(new URL("./bridge.py", import.meta.url)),
}

/** Apply configuration from setup(context.options); tests inject seams here. */
export function configure(update: Partial<ProcessSettings>) {
  Object.assign(settings, update)
}

export async function python() {
  const { config } = settings
  if (config.python) return config.python
  const paths = config.vibePath
    ? [config.vibePath]
    : [
        // The PATH scan must use the platform's launcher spelling: the
        // Windows launcher is vibe.exe, so an extensionless candidate can
        // never match it and every Windows user without the 'python' option
        // failed discovery (the same ternary the sibling interpreter uses
        // below).
        ...(process.env.PATH ?? "")
          .split(delimiter)
          .map((path) => join(path, process.platform === "win32" ? "vibe.exe" : "vibe")),
        join(homedir(), ".local/bin/vibe"),
      ]
  for (const path of paths) {
    if (
      !(await access(path, constants.X_OK).then(
        () => true,
        () => false,
      ))
    )
      continue
    const target = await realpath(path)
    const sibling = join(dirname(target), process.platform === "win32" ? "python.exe" : "python")
    if (
      await access(sibling, constants.X_OK).then(
        () => true,
        () => false,
      )
    )
      return sibling
    // CRLF launchers leave a trailing "\r" that would corrupt the interpreter
    // path (spawn then fails ENOENT); trim it. Argument-bearing shebangs
    // (#!/usr/bin/env python) cannot be exec'd directly, so they are left to
    // the sibling-interpreter and PATH resolution paths above.
    const line = (await readFile(target, "utf8")).split("\n", 1)[0]?.trimEnd()
    if (line?.startsWith("#!/") && !line.includes(" ")) return line.slice(2)
  }
  throw new Error(
    `Mistral Vibe's Python environment was not found. Install with uv tool install mistral-vibe==${REQUIRED_VIBE_VERSION}, or set the 'python' option in your opencode.json plugin options.`,
  )
}

// A prewarmed worker keeps the environment it was started with; set the
// 'prewarm' option to false to go back to one cold Python process per request.
const WARM_IDLE_MS = 10 * 60 * 1000

// THE REQUEST IDLE BOUND: a live-but-silent bridge worker settles no promise
// on its own (no stdout data, no close, no abort), so OpenCode's session
// spinner would hang forever. The bound resets on EVERY protocol event - a
// healthy stream, however slow, is never touched - and total silence for this
// long kills the worker and rejects with the real cause, so a retry starts
// fresh instead of waiting on a wedge.
const REQUEST_IDLE_TIMEOUT_MS = 300_000
let requestIdleTimeoutMs = REQUEST_IDLE_TIMEOUT_MS

/**
 * The 429's human hint: when the response carries a usable retry-after
 * (retry-after-ms preferred, then retry-after seconds - the same precedence
 * as auto.ts noteRateLimit), say WHEN the account should be safe to use
 * again in LOCAL wall-clock time plus the raw delay. Informational only:
 * OpenCode's own retry schedule reads the responseHeaders and already
 * honors the delay, and a missing or unusable header adds NOTHING (never
 * guess a time the provider never gave).
 */
const retryAfterHint = (headers: Record<string, string> | undefined): string => {
  const msHeader = Number(headers?.["retry-after-ms"])
  const secondsHeader = Number(headers?.["retry-after"])
  const ms =
    headers?.["retry-after-ms"] !== undefined && Number.isFinite(msHeader)
      ? msHeader
      : headers?.["retry-after"] !== undefined && Number.isFinite(secondsHeader)
        ? secondsHeader * 1000
        : undefined
  if (ms === undefined || ms <= 0) return ""
  const at = new Date(Date.now() + ms)
  const clock = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`
  const human = ms >= 60_000 ? `${Math.round(ms / 60_000)}min` : `${Math.round(ms / 1000)}s`
  return ` - this account should be safe to use again around ${clock} (retry-after ${human})`
}

/** Test seam: substitute the idle bound (undefined restores the default). */
export function _setRequestIdleTimeoutMs(ms: number | undefined) {
  requestIdleTimeoutMs = ms === undefined ? REQUEST_IDLE_TIMEOUT_MS : ms
}

// Protocol guard: a single NDJSON line larger than this is not a real bridge
// event (runaway output, memory corruption) and must fail loudly, not be read.
const MAX_PROTOCOL_LINE_BYTES = 32 * 1024 * 1024

// A stage breadcrumb (bridge.py's phase()): the only thing a silent worker
// can say about where it stopped. Written to stderr, never to the NDJSON
// stdout, so it can never be mistaken for a protocol event.
const PHASE_LINE = /^phase:([a-z][a-z-]*)$/

// One idle worker PER ACCOUNT with Vibe already imported. A request takes
// its account's worker, runs once and exits exactly like a cold process; a
// fresh standby is started for that same account. Accounts never share
// workers: the pool is keyed by account, and the env-identity comparison
// guards reuse within an account.
type Worker = ChildProcessByStdio<Writable, Readable, Readable>
type WarmWorker = { child: Worker; executable: string; env: string; timer: ReturnType<typeof setTimeout> }
const warm = new Map<string, WarmWorker>()
const accountKey = (account: Account) => account.id

// A warm worker keeps the environment it was started with, so it is only reused while that is unchanged.
// UTF-8 is forced for Python children: without this, Windows relays env/stdin through the
// console codepage and non-ASCII text in requests becomes lone surrogates, which later crash
// the bridge with UnicodeEncodeError and surface to users as "Mistral Vibe bridge failed (SDKError)".
export const environment = (account: Account) => {
  // OIDC plan billing: the bridge must resolve MISTRAL_API_KEY to the Vibe OIDC
  // credential, not a raw API key. These vars point Python at the file-based
  // keyring that stores the OIDC session in the account's own store file.
  // Injecting them here makes the bridge independent of how the opencode
  // server itself was launched - a server env carrying VIBE_CLI_OIDC_ENABLED=0
  // must not silently switch children to raw API billing, so the flag is
  // forced, not inherited.
  // The keyring backend SHIPS WITH THE PLUGIN: PYTHONPATH points at this
  // module's own directory (src/vibe_file_keyring.py), never at a
  // hand-provisioned ~/.vibe/pylibs - fresh installs need zero setup.
  const backendDir = dirname(fileURLToPath(import.meta.url))
  const env: Record<string, string | undefined> = {
    ...process.env,
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    PYTHONLEGACYWINDOWSSTDIO: "0",
    VIBE_CLI_OIDC_ENABLED: "1",
    PYTHON_KEYRING_BACKEND: process.env.PYTHON_KEYRING_BACKEND ?? "vibe_file_keyring.FileKeyring",
    PYTHONPATH: [backendDir, process.env.PYTHONPATH].filter(Boolean).join(delimiter),
  }
  // Multi-account (uniform, all-named): EVERY account runs against its own
  // credential store (VIBE_FILE_KEYRING_PATH - the FileKeyring backend's
  // switch); there is no default account, so the override is unconditional.
  env.VIBE_FILE_KEYRING_PATH = account.credentials
  // Route D - the per-account Vibe home: the account's OIDC SESSION slot
  // (~/.vibe/accounts/<slug>/oidc_tokens.sealed.json) follows VIBE_HOME, so
  // every bridge child resolves its session inside the account's own home.
  // The store stays under the absolute VIBE_FILE_KEYRING_PATH (FileKeyring
  // never reads VIBE_HOME) and the crash dump stays at the CLI's hardcoded
  // ~/.vibe root, so the home isolates exactly the session slot. Forced over
  // any inherited VIBE_HOME - isolation is never ambient.
  env.VIBE_HOME = accountHome(account.namespace)
  return JSON.stringify(env)
}

const killWorker = (entry: WarmWorker) => {
  clearTimeout(entry.timer)
  entry.child.kill("SIGKILL")
}

function discard(key?: string) {
  if (key === undefined) {
    for (const entry of warm.values()) killWorker(entry)
    warm.clear()
    return
  }
  const entry = warm.get(key)
  if (!entry) return
  killWorker(entry)
  warm.delete(key)
}

function prewarm(executable: string, account: Account) {
  const key = accountKey(account)
  if (!settings.config.prewarm || warm.has(key)) return
  try {
    const child = spawn(executable, ["-u", settings.bridge, "--warm"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: JSON.parse(environment(account)),
    })
    const entry = { child, executable, env: environment(account), timer: setTimeout(() => discard(key), WARM_IDLE_MS) }
    entry.timer.unref?.()
    child.unref()
    child.on("error", () => {})
    child.stdin.on("error", () => {})
    child.stdout.on("data", () => {}) // Nothing is expected before a request; drop it.
    child.stderr.on("data", () => {}) // Stage breadcrumbs: only the request that owns the worker reads them.
    child.once("close", () => {
      clearTimeout(entry.timer)
      if (warm.get(key) === entry) warm.delete(key)
    })
    warm.set(key, entry)
  } catch {
    warm.delete(key)
  }
}

// Only model requests are worth a standby worker; a catalog probe alone is not.
function acquire(executable: string, standby: boolean, account: Account): Worker {
  const key = accountKey(account)
  const entry = warm.get(key)
  const env = environment(account)
  if (
    settings.config.prewarm &&
    entry &&
    entry.executable === executable &&
    entry.env === env &&
    entry.child.exitCode === null &&
    !entry.child.killed
  ) {
    const { child, timer } = entry
    clearTimeout(timer)
    warm.delete(key)
    child.ref()
    // FLOW-SAFE REUSE (connect-startup hardening): pause the stdout BEFORE
    // detaching the warm dropper, so the handover happens in paused mode -
    // bytes that land in between buffer instead of being lost to a stream
    // left flowing with no data listener - and run()'s data listener (the
    // new reader) resumes the flow itself.
    child.stdout.pause()
    child.stdout.removeAllListeners("data")
    if (standby) prewarm(executable, account)
    return child
  }
  discard(key)
  const child = spawn(executable, ["-u", settings.bridge], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: JSON.parse(env),
  })
  if (standby) prewarm(executable, account)
  return child
}

process.on("exit", () => discard())

/** Stop every standby worker, e.g. when the plugin is disposed or reloaded. */
export const shutdown = () => discard()

// --- runtime resolution ------------------------------------------------------

/**
 * The interpreter that will run the bridge. Never installs anything: a
 * request must fail fast with an actionable error instead of blocking on an
 * install. The background bootstrap (ensureRuntime) owns installations.
 */
export async function resolvePython(): Promise<string> {
  return resolveRuntimePython({
    override: settings.config.python,
    discover: () => python(),
    probe: probeVersion,
    install: (dir) => installRuntime(dir).then(() => undefined),
    base: runtimeBase(),
    allowInstall: false,
  })
}

let inflightRuntime: Promise<{ python: string; installed: boolean }> | undefined

/**
 * Bootstrap the pinned runtime when nothing compatible exists (background
 * safe: deduped in-process; the cross-process lock lives in installRuntime).
 * `installed` is true only when this call actually created the managed
 * runtime, so callers can avoid spurious follow-up work.
 */
export function ensureRuntime(): Promise<{ python: string; installed: boolean }> {
  inflightRuntime ??= (async () => {
    const before = managedRuntime(runtimeBase())
    const resolved = await resolveRuntimePython({
      override: settings.config.python,
      discover: () => python(),
      probe: probeVersion,
      install: (dir) => installRuntime(dir).then(() => undefined),
      base: runtimeBase(),
      allowInstall: settings.config.autoInstall,
    })
    return { python: resolved, installed: !before && !!managedRuntime(runtimeBase()) }
  })().catch((error: unknown) => {
    inflightRuntime = undefined
    throw error
  })
  return inflightRuntime
}

/** The plugin's accounts login form for an account: the primary action in every needs_auth message. */
export function vibeLoginHint(account: Account): string {
  return `/opencode-mistral-vibe:accounts login ${account.name}`
}

export async function run(request: object, emit: (event: Event) => void, signal: AbortSignal, account: Account) {
  // All-named accounts: the main/default account is gone, so a keyless call has
  // no credential store to run against and would key the warm pool and the
  // observations as "default". It fails here, loudly and naming the migration,
  // instead of dying as a raw TypeError deep in the worker pool.
  if (!account)
    throw new Error(
      "run() requires a named account. The main/default account is gone: every bridge run carries its account's own credential store.",
    )
  signal.throwIfAborted()
  // THE UNCONDITIONAL ABORT (connect-startup hardening): the whole run races
  // the abort signal, so an abort that lands while no child exists - during
  // the interpreter resolution, before the spawn - settles the run
  // immediately with the signal's REAL reason. The old shape noticed an
  // abort only after the resolution had settled (or via the child's close
  // event, which never arrives without a child), so a stalled resolution
  // hung the run with no rejection at all.
  let onAbort = () => {}
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  })
  try {
    const executable = await Promise.race([resolvePython(), aborted])
    signal.throwIfAborted()
    const child = acquire(executable, (request as { type?: unknown }).type === "generate", account)
    let buffer = ""
    const decoder = new StringDecoder("utf8")
    let terminal = false
    let failure: Error | undefined
    // The last stage the worker reported (bridge.py's phase()): a worker
    // that goes silent cannot say where it stopped, so the idle bound below
    // names the stage it reached. Stage names only, never request content.
    let stage: string | undefined
    let stageBuffer = ""
    child.stderr.on("data", (data: Buffer) => {
      stageBuffer += data.toString("utf8")
      const lines = stageBuffer.split("\n")
      stageBuffer = lines.pop() ?? ""
      // A stage line is tiny; a runaway buffer is not one of ours.
      if (stageBuffer.length > 4096) stageBuffer = ""
      for (const line of lines) {
        const match = PHASE_LINE.exec(line.trim())
        if (match) stage = match[1]
      }
    })
    // Events the consumer actually received: 0 means nothing streamed (a
    // retry cannot duplicate content), >= 1 means a partial stream.
    let emitted = 0
    const stop = () => child.kill("SIGKILL")
    // The idle bound: armed once the request is written, reset by every
    // stdout chunk, and the ONLY backstop for a live-but-silent worker.
    let idle: NodeJS.Timeout | undefined
    const armIdle = () => {
      clearTimeout(idle)
      idle = setTimeout(() => {
        const seconds = requestIdleTimeoutMs / 1000
        // Name what actually went quiet: no first token (the whole request
        // never started streaming) versus a stream that stopped mid-flight.
        const silence =
          emitted === 0
            ? `Mistral Vibe produced no first token within ${seconds}s`
            : `Mistral Vibe stopped streaming for ${seconds}s`
        const where = stage === undefined ? "" : ` (the bridge last reported stage: ${stage})`
        const message =
          `${silence}${where} - ` +
          "the bridge worker was killed so a retry starts fresh; if this keeps happening, " +
          "check the plugin's diagnostics log at ~/.vibe/opencode-mistral-vibe-errors.log"
        // Zero events = nothing streamed, so a retry cannot duplicate content
        // and the retryable 408 lets OpenCode's own AI-SDK retry re-issue the
        // request on a fresh worker; any emitted event = partial stream,
        // where a retry would duplicate streamed content, so the plain Error
        // surfaces immediately with no retry.
        failure =
          emitted === 0
            ? new APICallError({
                message,
                url: "https://api.mistral.ai",
                requestBodyValues: undefined,
                statusCode: 408,
                responseHeaders: {},
                isRetryable: true,
              })
            : new Error(message)
        stop()
      }, requestIdleTimeoutMs)
      idle.unref?.()
    }
    const complete = new Promise<void>((resolve, reject) => {
      child.on("error", (error) => {
        // Keep the real cause (ENOENT, EACCES, the path) next to the hint.
        failure = new Error(
          `Cannot start the Mistral Vibe Python environment. Check the 'python' option in your opencode.json plugin options. (${
            error instanceof Error ? error.message : String(error)
          })`,
        )
      })
      child.stdin.on("error", () => {}) // Process exit/abort is reported by close.
      child.stdout.on("data", (data: Buffer) => {
        armIdle()
        buffer += decoder.write(data)
        if (buffer.length > MAX_PROTOCOL_LINE_BYTES) {
          failure = new Error("Mistral Vibe returned an oversized protocol message")
          stop()
          return
        }
        const lines = buffer.split("\n")
        buffer = lines.pop()!
        for (const line of lines) {
          if (!line.trim() || failure) continue
          try {
            const event = Event.parse(JSON.parse(line))
            if (terminal) throw new Error("Data after final Vibe response")
            if (event.type === "error") {
              // Structured HTTP failures cross as APICallError so OpenCode's
              // own classifier sees the real status and response headers:
              // a 429 with Mistral's Retry-After reaches OpenCode's retry
              // schedule (which honors it), 401/402 classify as auth/quota.
              // The request body never rides along (privacy). Failures
              // without an HTTP status stay plain Errors.
              // 429 observation: the account that served the call records its
              // retry-after-aware cooldown (auto.ts) so auto selection can
              // steer away - keyed exactly like the warm pool's accountKey.
              if (event.status === 429) noteRateLimit(account.id, event.headers)
              // 402 observation: every completion on this bridge is plan-billed,
              // so a 402 is that account's usage limit refusing payment right now.
              // The state carries the API's own sentence verbatim plus the hourly
              // re-probe schedule (auto.ts) so auto selection can steer to a
              // funded account and re-probe lazily; the real error still surfaces
              // to the user unmasked. The budget snapshot is deliberately NOT
              // touched: a fake remaining=0 got overwritten by the next TTL
              // refresh (the ping-pong bug).
              else if (event.status === 402) noteUsageLimited(account.id, { message: event.message, status: 402 })
              throw event.status === undefined
                ? new Error(event.message)
                : new APICallError({
                    // The 429's human hint: WHEN the account is safe to use
                    // again in local wall-clock time, computed from the
                    // provider's own retry-after header - informational only
                    // (OpenCode's retry schedule reads the responseHeaders and
                    // already honors the delay). No usable header, no guess.
                    message: event.status === 429 ? `${event.message}${retryAfterHint(event.headers)}` : event.message,
                    url: event.url ?? "https://api.mistral.ai",
                    requestBodyValues: undefined,
                    statusCode: event.status,
                    responseHeaders: event.headers ?? {},
                    // Retryability follows the status the API actually
                    // returned: 408/429/5xx are worth re-issuing; every other
                    // 4xx (402 budget exhausted, 404 model gone, 400/401/403)
                    // is a settled answer, so OpenCode must surface it instead
                    // of looping retries against a condition that cannot heal.
                    isRetryable: event.status === 408 || event.status === 429 || event.status >= 500,
                  })
            }
            if (event.type === "result") {
              // A served completion is proof the account is not usage-limited:
              // the state lifts on the result (never-mask observation exits).
              clearUsageLimited(account.id)
              // Cache observation (pure logging): every completion's prompt-cache
              // numbers land in the server log - reset detection included - so
              // cache resets are identifiable from the logs. Never a selection
              // input, never a behavior change.
              observeCacheHit(
                account.id,
                String((request as { model?: unknown }).model ?? "unknown"),
                event.usage.input_tokens,
                event.usage.cached_input_tokens,
                event.usage.output_tokens,
              )
            }
            terminal = event.type === "catalog" || event.type === "result" || event.type === "budget"
            emitted += 1
            emit(event)
          } catch (error) {
            // Schema errors may include response values; do not expose them.
            // The failing field PATH names the real cause without any values.
            // APICallError rejections pass through: wrapping them would hide
            // the status/headers OpenCode's retry layer needs to honor.
            const schemaIssues = (error as { issues?: { path: PropertyKey[] }[] }).issues
            const detail =
              error instanceof Error && Array.isArray(schemaIssues) && schemaIssues.length > 0
                ? `schema error at ${schemaIssues[0].path.map(String).join(".")}`
                : `(${error instanceof Error ? error.name : "unknown"})`
            failure =
              (error instanceof Error && error.name === "Error") || APICallError.isInstance(error)
                ? error
                : new Error(`Invalid response from the Mistral Vibe bridge (${detail})`)
            stop()
          }
        }
      })
      child.once("close", (code) => {
        clearTimeout(idle)
        signal.removeEventListener("abort", stop)
        if (signal.aborted) return reject(signal.reason)
        if (failure) return reject(failure)
        if (code !== 0 || !terminal || buffer.trim())
          return reject(new Error("Mistral Vibe stopped before completing its response"))
        resolve()
      })
    })
    signal.addEventListener("abort", stop, { once: true })
    if (signal.aborted) stop()
    child.stdin.end(JSON.stringify(request) + "\n")
    armIdle()
    // The race makes the timeout (and any abort) unconditional; the child's
    // own abort handling (stop above) still kills it on the abort path.
    return await Promise.race([complete, aborted])
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}
