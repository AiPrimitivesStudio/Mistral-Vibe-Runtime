import { spawn } from "node:child_process"
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs"
import { mkdir, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { homedir } from "node:os"
import { resolveConfig, type ResolvedConfig } from "./config.js"

// The bridge speaks mistral-vibe 3.2.x internal Python interfaces only; the
// bootstrap exists so users never have to install the right runtime by hand
// and never have their own (possibly incompatible) tool touched.
export const REQUIRED_VIBE_VERSION = "3.2.2"
// DERIVED from the pin (its major.minor line) - never hardcoded again: a stale
// prefix here is exactly the bug the 3.1.3 -> 3.2.2 move once surfaced.
const COMPATIBLE_PREFIX = `${REQUIRED_VIBE_VERSION.split(".").slice(0, 2).join(".")}.`
export const MARKER = "opencode-runtime.json"
const LOCK_MAX_AGE_MS = 15 * 60 * 1000
const LOCK_WAIT_MS = 10 * 60 * 1000

export interface RuntimeSettings {
  /** Plugin options resolved from opencode.json (uv/basePython/autoInstall). */
  config: ResolvedConfig
  /** Test seam: relocate the managed runtime for hermetic tests. */
  base?: string | undefined
  /** Test seam: scripted installer (argv: <dir> <version>). */
  installer?: string | undefined
  /** Test seam: lock-poll interval while waiting for a peer install. */
  lockPollMs: number
}

const settings: RuntimeSettings = {
  config: resolveConfig(undefined),
  base: undefined,
  installer: undefined,
  lockPollMs: 2000,
}

/** Apply configuration from setup(context.options); tests inject seams here. */
export function configure(update: Partial<RuntimeSettings>) {
  Object.assign(settings, update)
}

export const runtimeBase = () => settings.base ?? join(homedir(), ".config", "opencode", "mistral-vibe-runtime")

const binDir = process.platform === "win32" ? "Scripts" : "bin"
const pythonName = process.platform === "win32" ? "python.exe" : "python"
const vibeName = process.platform === "win32" ? "vibe.exe" : "vibe"
const pythonIn = (dir: string) => join(dir, binDir, pythonName)

/** The `vibe` CLI executable shipped next to a given interpreter. */
export const vibeNextTo = (python: string) => join(dirname(python), vibeName)

export const isCompatible = (version: string | undefined) =>
  typeof version === "string" && version.startsWith(COMPATIBLE_PREFIX)

/** The plugin-managed runtime is usable when its marker and interpreter both exist. */
export function managedRuntime(base: string): string | undefined {
  const dir = join(base, REQUIRED_VIBE_VERSION)
  const python = pythonIn(dir)
  if (!existsSync(join(dir, MARKER)) || !existsSync(python)) return undefined
  return python
}

// --- resolution ------------------------------------------------------------

export interface ResolveOptions {
  /** Explicit executable; trusted as-is (power-user override). */
  override?: string
  /** Existing discovery (PATH/vibe launcher/sibling interpreter). */
  discover?: () => Promise<string | undefined>
  /** Returns the mistral-vibe version an interpreter has installed. */
  probe?: (python: string) => Promise<string | undefined>
  /** Installs the pinned runtime into the given directory. */
  install?: (dir: string) => Promise<void>
  /** Where the managed runtime lives. */
  base?: string
  /** Whether installing is allowed when nothing compatible is found. */
  allowInstall?: boolean
}

/** An existing managed runtime from a different major line, if any. */
function foreignMajorRuntime(base: string): string | undefined {
  const pinnedMajor = REQUIRED_VIBE_VERSION.split(".")[0]
  let entries: string[]
  try {
    entries = readdirSync(base)
  } catch {
    return undefined
  }
  for (const entry of entries) {
    if (entry === REQUIRED_VIBE_VERSION || !/^\d+\.\d+\.\d+$/.test(entry)) continue
    try {
      const marker = JSON.parse(readFileSync(join(base, entry, MARKER), "utf8")) as { version?: string }
      if (typeof marker.version === "string" && marker.version.split(".")[0] !== pinnedMajor) return marker.version
    } catch {
      continue
    }
  }
  return undefined
}

export async function resolveRuntimePython(options: ResolveOptions): Promise<string> {
  if (options.override) return options.override
  const base = options.base ?? runtimeBase()
  const managed = managedRuntime(base)
  if (managed) return managed
  let found: string | undefined
  if (options.discover) {
    const discovered = await options.discover()
    if (discovered) {
      const version = options.probe ? await options.probe(discovered) : undefined
      if (isCompatible(version)) return discovered
      found = `${discovered} (mistral-vibe ${version ?? "not installed"})`
    }
  }
  if (!options.allowInstall || !options.install) {
    throw new Error(
      `No compatible Mistral Vibe runtime found${found ? `: ${found}` : ""}. ` +
        `This integration needs mistral-vibe ${REQUIRED_VIBE_VERSION} (${COMPATIBLE_PREFIX}x). ` +
        "Set the 'python' option to a compatible interpreter, or enable the 'autoInstall' option, in your opencode.json plugin options.",
    )
  }
  // Major boundary: an existing managed runtime from a different major line
  // is a breaking change - the automatic install must not decide it. Patch
  // and minor pins install automatically; a major crossing refuses loudly.
  const foreign = foreignMajorRuntime(base)
  if (foreign) {
    throw new Error(
      `Refusing to auto-install mistral-vibe ${REQUIRED_VIBE_VERSION}: this configuration already manages ` +
        `mistral-vibe ${foreign}, and switching major versions is a breaking change the automatic install must not decide. ` +
        `Remove ${join(base, foreign)} (or set the 'python' option to a compatible interpreter) and retry.`,
    )
  }
  await options.install(join(base, REQUIRED_VIBE_VERSION))
  const installed = managedRuntime(base)
  if (!installed) throw new Error("The Mistral Vibe runtime install reported success but the runtime is not usable.")
  return installed
}

// --- version probe ---------------------------------------------------------

const probed = new Map<string, string | undefined>()

/** Test seam: pre-seed the version-probe cache so tests stay hermetic (no real Vibe needed). */
export function _setProbedVersion(python: string, version: string | undefined) {
  probed.set(python, version)
}

/** The mistral-vibe version an interpreter has installed, cached per interpreter. */
export async function probeVersion(python: string): Promise<string | undefined> {
  if (probed.has(python)) return probed.get(python)
  const version = await new Promise<string | undefined>((resolve) => {
    const child = spawn(python, ["-c", "from importlib.metadata import version; print(version('mistral-vibe'))"], {
      windowsHide: true,
    })
    let out = ""
    child.stdout?.on("data", (chunk) => (out += chunk))
    child.on("error", () => resolve(undefined))
    child.on("close", () => resolve(out.trim().split("\n")[0] || undefined))
  })
  probed.set(python, version)
  return version
}

// --- installer -------------------------------------------------------------

function run(command: string, args: string[], what: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true })
    let stderr = ""
    child.stderr?.on("data", (chunk) => (stderr += chunk))
    child.on("error", (error) => reject(new Error(`${what} failed: ${command}: ${error.message}`)))
    child.on("close", (code) =>
      code === 0
        ? resolve()
        : reject(
            new Error(`${what} failed (${command} ${args.join(" ")}), exit ${code}: ${stderr.slice(-2000).trim()}`),
          ),
    )
  })
}

/**
 * The venv tools bake the ABSOLUTE install-time interpreter path into the text
 * scripts they generate (POSIX console-script shebangs). The atomic tmp->dir
 * rename would leave those pointing into the deleted temp dir - on Linux the
 * runtime's own `vibe` then fails with "required file not found". Every text
 * script in the bin dir that references the temp path is rewritten to the
 * final location; symlinks (bin/python) and non-script binaries are skipped.
 */
async function relocateConsoleScripts(previous: string, dir: string): Promise<void> {
  let entries: string[]
  try {
    entries = readdirSync(join(dir, binDir))
  } catch {
    return // no bin dir: nothing to relocate
  }
  for (const entry of entries) {
    const file = join(dir, binDir, entry)
    try {
      if (!lstatSync(file).isFile()) continue // symlinks (bin/python) keep working as-is
      const content = readFileSync(file, "utf8")
      if (!content.startsWith("#!") || !content.includes(previous)) continue
      await writeFile(file, content.split(previous).join(dir), "utf8")
    } catch {
      continue // unreadable or binary: nothing a relocation could fix
    }
  }
}

const uvCommand = () => settings.config.uv ?? "uv"
const basePython = () => settings.config.basePython ?? (process.platform === "win32" ? "py" : "python3")

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Install the pinned runtime into `dir`, atomically: build in a temp dir,
 * verify, swap. A fresh cross-process lock waits for a peer install; a stale
 * lock is taken over. Failures clean up and rethrow with the real cause.
 */
export async function installRuntime(dir: string): Promise<"installed" | "waited"> {
  const base = dirname(dir)
  const lockPath = join(base, "bootstrap.lock")
  await mkdir(base, { recursive: true })
  let lockHeld = false
  try {
    await writeFile(lockPath, String(process.pid), { flag: "wx" })
    lockHeld = true
  } catch {
    const age = Date.now() - statSync(lockPath).mtimeMs
    if (age < LOCK_MAX_AGE_MS) {
      const deadline = Date.now() + LOCK_WAIT_MS
      while (Date.now() < deadline) {
        await sleep(settings.lockPollMs)
        if (managedRuntime(base)) return "waited"
      }
      throw new Error(
        "Another process is already installing the Mistral Vibe runtime; wait for it to finish and retry.",
      )
    }
    await writeFile(lockPath, String(process.pid)) // stale lock: take over
    lockHeld = true
  }
  const tmp = `${dir}.tmp-${process.pid}`
  try {
    await rm(tmp, { recursive: true, force: true })
    const seam = settings.installer
    if (seam) {
      await run(process.execPath, [seam, tmp, REQUIRED_VIBE_VERSION], "Mistral Vibe runtime install")
    } else if (
      await run(uvCommand(), ["--version"], "uv").then(
        () => true,
        () => false,
      )
    ) {
      await run(uvCommand(), ["venv", tmp], "Mistral Vibe runtime install (uv venv)")
      await run(
        uvCommand(),
        ["pip", "install", "--python", pythonIn(tmp), `mistral-vibe==${REQUIRED_VIBE_VERSION}`],
        "Mistral Vibe runtime install",
      )
    } else {
      await run(basePython(), ["-m", "venv", tmp], "Mistral Vibe runtime install (venv)")
      await run(
        pythonIn(tmp),
        ["-m", "pip", "install", "--disable-pip-version-check", `mistral-vibe==${REQUIRED_VIBE_VERSION}`],
        "Mistral Vibe runtime install",
      )
    }
    if (!existsSync(pythonIn(tmp))) throw new Error(`The runtime install finished but ${pythonIn(tmp)} is missing.`)
    await writeFile(
      join(tmp, MARKER),
      JSON.stringify({ runtime: "mistral-vibe", version: REQUIRED_VIBE_VERSION, created: Date.now() }, null, 2),
      "utf8",
    )
    await rm(dir, { recursive: true, force: true })
    await rename(tmp, dir)
    await relocateConsoleScripts(tmp, dir)
    return "installed"
  } catch (error) {
    await rm(tmp, { recursive: true, force: true })
    throw error
  } finally {
    if (lockHeld) await rm(lockPath, { force: true })
  }
}
