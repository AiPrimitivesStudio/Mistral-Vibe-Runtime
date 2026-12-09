import assert from "node:assert/strict"
import { test } from "node:test"
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveConfig } from "../src/config.ts"
import { vibePython } from "./helpers.mjs"
import { configure, environment, python, resolvePython, vibeLoginHint } from "../src/process.ts"
import { configure as configureRuntime } from "../src/runtime.ts"

// Same-path comparison that tolerates Windows case/separator differences.
const samePath = (a, b) => a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase()

// Deterministic platform stub for discovery tests: python() reads
// process.platform at call time, so the stub decides which candidate the
// PATH scan builds, on any host. Restored afterwards.
const withPlatform = (platform, run) => {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")
  Object.defineProperty(process, "platform", { value: platform, configurable: true })
  return Promise.resolve()
    .then(run)
    .finally(() => {
      Object.defineProperty(process, "platform", descriptor)
    })
}

// Each test file runs in its own process: configure the interpreter
// explicitly instead of relying on ambient environment.
configure({ config: resolveConfig({ python: vibePython() }) })
const baseline = () => {
  configure({ config: resolveConfig({ python: vibePython() }) })
  configureRuntime({ base: undefined })
}

// The bridge must authenticate against the Vibe plan via the OIDC credential.
// These tests pin the environment the plugin injects into every Python child,
// independent of how the opencode server itself was launched (the 01:30 failure
// was exactly a server whose own env lacked the OIDC variables).

test("environment() injects the OIDC/keyring variables the bridge needs", () => {
  const env = JSON.parse(environment())
  assert.equal(env.VIBE_CLI_OIDC_ENABLED, "1")
  assert.equal(env.PYTHON_KEYRING_BACKEND, "vibe_file_keyring.FileKeyring")
  // The file-keyring backend SHIPS WITH the plugin: PYTHONPATH points at
  // the plugin's own src directory (where vibe_file_keyring.py lives), NOT
  // at a hand-provisioned ~/.vibe/pylibs. Fresh installs work with zero
  // manual setup (the #841 fix must never depend on a file nobody ships).
  const pluginSrc = fileURLToPath(new URL("../src/", import.meta.url))
  assert.ok(
    env.PYTHONPATH.split(delimiter).some((path) => samePath(path, pluginSrc)),
    `PYTHONPATH must include the plugin's own src directory, got: ${env.PYTHONPATH}`,
  )
  assert.ok(existsSync(join(pluginSrc, "vibe_file_keyring.py")), "the backend must ship in the plugin's src")
})

test("environment() puts the plugin's own src FIRST on PYTHONPATH (the shipped backend wins)", () => {
  const env = JSON.parse(environment())
  const entries = env.PYTHONPATH.split(delimiter)
  const pluginSrc = fileURLToPath(new URL("../src/", import.meta.url))
  const ourIndex = entries.findIndex((path) => samePath(path, pluginSrc))
  assert.ok(ourIndex >= 0, "the plugin's src must be on PYTHONPATH")
  const pylibsIndex = entries.findIndex((path) => path.includes(join(".vibe", "pylibs")))
  if (pylibsIndex >= 0) {
    assert.ok(
      ourIndex < pylibsIndex,
      `the shipped backend (src) must take precedence over any inherited pylibs: [${entries}]`,
    )
  }
})

test("environment() forces UTF-8 for Python children", () => {
  const env = JSON.parse(environment())
  assert.equal(env.PYTHONUTF8, "1")
  assert.equal(env.PYTHONIOENCODING, "utf-8")
  assert.equal(env.PYTHONLEGACYWINDOWSSTDIO, "0")
})

test("environment() is stable across calls (warm workers must stay reusable)", () => {
  assert.equal(environment(), environment())
})

test("environment() forces the OIDC flag even when the server env disables it", () => {
  const previous = process.env.VIBE_CLI_OIDC_ENABLED
  process.env.VIBE_CLI_OIDC_ENABLED = "0"
  try {
    const env = JSON.parse(environment())
    assert.equal(env.VIBE_CLI_OIDC_ENABLED, "1")
  } finally {
    if (previous === undefined) delete process.env.VIBE_CLI_OIDC_ENABLED
    else process.env.VIBE_CLI_OIDC_ENABLED = previous
  }
})

test("environment() preserves unrelated inherited env", () => {
  const previous = process.env.SOME_PLUGIN_TEST_VAR
  process.env.SOME_PLUGIN_TEST_VAR = "keepme"
  try {
    const env = JSON.parse(environment())
    assert.equal(env.SOME_PLUGIN_TEST_VAR, "keepme")
  } finally {
    if (previous === undefined) delete process.env.SOME_PLUGIN_TEST_VAR
    else process.env.SOME_PLUGIN_TEST_VAR = previous
  }
})

test("python() resolves to an executable", async () => {
  const executable = await python()
  assert.ok(executable && executable.length > 0, `python() returned: ${executable}`)
})

const binDir = process.platform === "win32" ? "Scripts" : "bin"
const exeName = process.platform === "win32" ? "python.exe" : "python"

test("resolvePython() honors the python option without discovery", async () => {
  configure({ config: resolveConfig({ python: "X:/override/python.exe" }) })
  try {
    assert.equal(await resolvePython(), "X:/override/python.exe")
  } finally {
    baseline()
  }
})

test("resolvePython() uses the plugin-managed runtime when it exists", async () => {
  const { REQUIRED_VIBE_VERSION } = await import("../src/runtime.ts")
  const root = join(tmpdir(), `vibe-resolve-test-${process.pid}`)
  const dir = join(root, REQUIRED_VIBE_VERSION)
  mkdirSync(join(dir, binDir), { recursive: true })
  writeFileSync(join(dir, binDir, exeName), "")
  writeFileSync(join(dir, "opencode-runtime.json"), JSON.stringify({ version: REQUIRED_VIBE_VERSION }))
  configure({ config: resolveConfig({}) })
  configureRuntime({ base: root })
  try {
    assert.equal(await resolvePython(), join(dir, binDir, exeName))
    // The hint is the plugin's accounts login command: it never names the
    // vibe binary, even when the managed runtime exists (the D3 hint contract).
    const [defaultAccount] = resolveConfig({}).accounts
    assert.equal(vibeLoginHint(defaultAccount), "/opencode-mistral-vibe:accounts login Mistral Vibe")
    // MERGE SEMANTICS: a named-only accounts list resolves with the default
    // main account PREPENDED, so the named account is found by name, not by
    // position.
    const merged = resolveConfig({ accounts: [{ name: "Alpha" }] }).accounts
    assert.equal(merged.length, 2, "the named-only list merges the default main account in")
    assert.equal(merged[0].main, true, "the default main account is prepended first")
    const namedAccount = merged.find((account) => account.name === "Alpha")
    assert.equal(vibeLoginHint(namedAccount), "/opencode-mistral-vibe:accounts login Work")
  } finally {
    baseline()
    rmSync(root, { recursive: true, force: true })
  }
})

test("resolvePython() resolves the discovered compatible runtime", async () => {
  // Hermetic: a fake launcher with a sibling interpreter plus a seeded version
  // probe - no real Vibe installation required, so CI on a clean runner passes.
  const { _setProbedVersion } = await import("../src/runtime.ts")
  const dir = join(tmpdir(), `vibe-discover-${process.pid}-${Date.now()}`)
  mkdirSync(dir, { recursive: true })
  const launcher = join(dir, process.platform === "win32" ? "vibe.exe" : "vibe")
  const sibling = join(dir, process.platform === "win32" ? "python.exe" : "python")
  writeFileSync(launcher, "")
  writeFileSync(sibling, "")
  chmodSync(launcher, 0o755)
  chmodSync(sibling, 0o755)
  // Discovery resolves the launcher through the native async realpath, which
  // expands 8.3 short path components (GitHub runners expose TMP as
  // C:\Users\RUNNER~1). The probe cache seed and the assertion must use the
  // exact same resolver.
  const realDir = dirname(await realpath(launcher))
  const realSibling = join(realDir, process.platform === "win32" ? "python.exe" : "python")
  configure({ config: resolveConfig({ vibePath: launcher }) })
  configureRuntime({ base: join(dir, "runtime") })
  const { REQUIRED_VIBE_VERSION: PINNED } = await import("../src/runtime.ts")
  _setProbedVersion(realSibling, PINNED)
  try {
    assert.equal(await resolvePython(), realSibling, "a compatible discovery must be used as-is")
  } finally {
    baseline()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("python() scans PATH for vibe.exe on win32 (the Windows launcher spelling)", async () => {
  // Hermetic: a fake bin dir holding vibe.exe + a sibling python.exe, put on
  // PATH alone, no python/vibePath option, no managed runtime. The platform
  // stub makes the win32 candidate shape deterministic on any host: before
  // the fix the scan builds the extensionless vibe, access() misses it, and
  // discovery throws - a Windows user without the python option can never
  // resolve an interpreter from PATH.
  const dir = join(tmpdir(), `vibe-path-scan-win32-${process.pid}-${Date.now()}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "vibe.exe"), "")
  writeFileSync(join(dir, "python.exe"), "")
  chmodSync(join(dir, "vibe.exe"), 0o755)
  chmodSync(join(dir, "python.exe"), 0o755)
  const realSibling = join(dirname(await realpath(join(dir, "vibe.exe"))), "python.exe")
  const previousPath = process.env.PATH
  process.env.PATH = dir
  configure({ config: resolveConfig({}) })
  try {
    await withPlatform("win32", async () => {
      assert.equal(await python(), realSibling, "the PATH scan must build the vibe.exe candidate on win32")
    })
  } finally {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    baseline()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("python() keeps scanning PATH for the extensionless vibe on posix", async () => {
  // The POSIX behavior is preserved: the same fake layout with the
  // extensionless launcher + python sibling resolves on posix.
  const dir = join(tmpdir(), `vibe-path-scan-posix-${process.pid}-${Date.now()}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "vibe"), "")
  writeFileSync(join(dir, "python"), "")
  chmodSync(join(dir, "vibe"), 0o755)
  chmodSync(join(dir, "python"), 0o755)
  const realSibling = join(dirname(await realpath(join(dir, "vibe"))), "python")
  const previousPath = process.env.PATH
  process.env.PATH = dir
  configure({ config: resolveConfig({}) })
  try {
    await withPlatform("linux", async () => {
      assert.equal(await python(), realSibling, "the PATH scan must keep the extensionless vibe candidate on posix")
    })
  } finally {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    baseline()
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- per-account env (multi-account T3) ---

test("environment() injects the account credential store only for named accounts", () => {
  const base = JSON.parse(environment())
  assert.equal(base.VIBE_FILE_KEYRING_PATH, undefined, "no account = zero delta, the original store")
  const named = JSON.parse(
    environment({ name: "Alpha", id: "mistral-vibe-alpha", main: false, credentials: "C:/x/file_keyring.alpha.json" }),
  )
  assert.equal(named.VIBE_FILE_KEYRING_PATH, "C:/x/file_keyring.alpha.json")
  assert.equal(named.VIBE_CLI_OIDC_ENABLED, "1", "the rest of the child env is untouched")
  assert.equal(named.PYTHON_KEYRING_BACKEND, "vibe_file_keyring.FileKeyring")
  const main = JSON.parse(environment({ name: "Mistral Vibe", id: "mistral-vibe", main: true, credentials: undefined }))
  assert.equal(main.VIBE_FILE_KEYRING_PATH, undefined, "the main account uses the ORIGINAL store - no env override")
})
