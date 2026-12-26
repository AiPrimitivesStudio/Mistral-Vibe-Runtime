import assert from "node:assert/strict"
import { test } from "node:test"
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { realpath } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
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

// The all-named account fixture: environment(account) takes a REQUIRED
// account, so every child-env pin runs against a real account's own store
// (the old keyless "default" call is gone with the main concept).
const envAccount = {
  name: "Alpha",
  id: "mistral-vibe-alpha",
  namespace: "alpha",
  credentials: "C:/x/file_keyring.alpha.json",
}

// The bridge must authenticate against the Vibe plan via the OIDC credential.
// These tests pin the environment the plugin injects into every Python child,
// independent of how the opencode server itself was launched (the 01:30 failure
// was exactly a server whose own env lacked the OIDC variables).

test("environment(account) injects the OIDC/keyring variables the bridge needs", () => {
  const env = JSON.parse(environment(envAccount))
  assert.equal(env.VIBE_CLI_OIDC_ENABLED, "1")
  assert.equal(env.PYTHON_KEYRING_BACKEND, "vibe_file_keyring.FileKeyring")
  // The file-keyring backend SHIPS WITH the plugin: PYTHONPATH points at
  // the plugin's own src directory (where vibe_file_keyring.py lives), NOT
  // at a hand-provisioned ~/.vibe/pylibs. Fresh installs work with zero
  // manual setup (the keyring backend must never depend on a file nobody ships).
  const pluginSrc = fileURLToPath(new URL("../src/", import.meta.url))
  assert.ok(
    env.PYTHONPATH.split(delimiter).some((path) => samePath(path, pluginSrc)),
    `PYTHONPATH must include the plugin's own src directory, got: ${env.PYTHONPATH}`,
  )
  assert.ok(existsSync(join(pluginSrc, "vibe_file_keyring.py")), "the backend must ship in the plugin's src")
})

test("environment(account) puts the plugin's own src FIRST on PYTHONPATH (the shipped backend wins)", () => {
  const env = JSON.parse(environment(envAccount))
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

test("environment(account) forces UTF-8 for Python children", () => {
  const env = JSON.parse(environment(envAccount))
  assert.equal(env.PYTHONUTF8, "1")
  assert.equal(env.PYTHONIOENCODING, "utf-8")
  assert.equal(env.PYTHONLEGACYWINDOWSSTDIO, "0")
})

test("environment(account) is stable across calls (warm workers must stay reusable)", () => {
  assert.equal(environment(envAccount), environment(envAccount))
})

test("environment(account) forces the OIDC flag even when the server env disables it", () => {
  const previous = process.env.VIBE_CLI_OIDC_ENABLED
  process.env.VIBE_CLI_OIDC_ENABLED = "0"
  try {
    const env = JSON.parse(environment(envAccount))
    assert.equal(env.VIBE_CLI_OIDC_ENABLED, "1")
  } finally {
    if (previous === undefined) delete process.env.VIBE_CLI_OIDC_ENABLED
    else process.env.VIBE_CLI_OIDC_ENABLED = previous
  }
})

test("environment(account) preserves unrelated inherited env", () => {
  const previous = process.env.SOME_PLUGIN_TEST_VAR
  process.env.SOME_PLUGIN_TEST_VAR = "keepme"
  try {
    const env = JSON.parse(environment(envAccount))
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
    // ALL-NAMED: no default account exists and nothing is ever prepended -
    // an accounts list resolves to exactly its entries, so the hint contract
    // is pinned on a configured named account, and with zero accounts there
    // is no account to hint for at all.
    assert.equal(resolveConfig({}).accounts.length, 0, "zero configured accounts, no hidden default")
    const resolved = resolveConfig({ accounts: [{ name: "Alpha" }] }).accounts
    assert.equal(resolved.length, 1, "the list resolves to exactly its entries - nothing is prepended")
    assert.equal(vibeLoginHint(resolved[0]), "/opencode-mistral-vibe:accounts login Alpha")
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

test("environment(account) always sets the account's own credential store (every account is named)", () => {
  const alpha = JSON.parse(
    environment({
      name: "Alpha",
      id: "mistral-vibe-alpha",
      namespace: "alpha",
      credentials: "C:/x/file_keyring.alpha.json",
    }),
  )
  assert.equal(alpha.VIBE_FILE_KEYRING_PATH, "C:/x/file_keyring.alpha.json")
  assert.equal(alpha.VIBE_CLI_OIDC_ENABLED, "1", "the rest of the child env is untouched")
  assert.equal(alpha.PYTHON_KEYRING_BACKEND, "vibe_file_keyring.FileKeyring")
  const beta = JSON.parse(
    environment({
      name: "Beta",
      id: "mistral-vibe-beta",
      namespace: "beta",
      credentials: "C:/x/file_keyring.beta.json",
    }),
  )
  assert.equal(
    beta.VIBE_FILE_KEYRING_PATH,
    "C:/x/file_keyring.beta.json",
    "EVERY account gets its own store override - there is no no-override branch",
  )
})

// --- route D: the per-account Vibe home (per-account session isolation) ---

test("environment(account) pins the account's own VIBE_HOME (route D: per-account session isolation)", () => {
  const savedHome = process.env.VIBE_HOME
  const savedTokenStore = process.env.VIBE_TOKEN_STORE
  delete process.env.VIBE_HOME
  delete process.env.VIBE_TOKEN_STORE
  try {
    const alpha = JSON.parse(environment(envAccount))
    assert.equal(
      alpha.VIBE_HOME,
      join(homedir(), ".vibe", "accounts", "alpha"),
      "the OIDC session slot (oidc_tokens.sealed.json) follows the account's own VIBE_HOME",
    )
    assert.equal(alpha.VIBE_TOKEN_STORE, undefined, "the rejected VIBE_TOKEN_STORE direction never ships")
    // The per-account home is FORCED, not inherited: an ambient VIBE_HOME (a
    // user shell export, a foreign wrapper) must never leak sessions across
    // accounts - isolation is decided by the account alone.
    process.env.VIBE_HOME = "C:/ambient/home"
    const beta = JSON.parse(
      environment({
        name: "Beta",
        id: "mistral-vibe-beta",
        namespace: "beta",
        credentials: "C:/x/file_keyring.beta.json",
      }),
    )
    assert.equal(
      beta.VIBE_HOME,
      join(homedir(), ".vibe", "accounts", "beta"),
      "the per-account home overrides any inherited VIBE_HOME - isolation is never ambient",
    )
  } finally {
    if (savedHome === undefined) delete process.env.VIBE_HOME
    else process.env.VIBE_HOME = savedHome
    if (savedTokenStore === undefined) delete process.env.VIBE_TOKEN_STORE
    else process.env.VIBE_TOKEN_STORE = savedTokenStore
  }
})

test("process.ts keys every pool and observation site by a real account id (source guard: no default)", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/process.ts", import.meta.url)), "utf8")
  assert.doesNotMatch(
    source,
    /\?\?\s*"default"/,
    'the "default" key is gone: accountKey is account.id and the 429/402/cache observations carry the account\'s real id',
  )
})

test("process.ts environment() sets VIBE_FILE_KEYRING_PATH unconditionally (source guard)", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/process.ts", import.meta.url)), "utf8")
  assert.doesNotMatch(
    source,
    /account\?\.credentials/,
    "the credentials-undefined conditional and its no-override comment are gone: the assignment is unconditional",
  )
})
