import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { resolveConfig } from "../src/config.ts"
import { _setLoginDeps, _setSpawn, onboardLogin, oidcLoginDriver } from "../src/accounts.ts"

// The guided login (v3 - the headless OIDC driver): the Rust `vibe --setup` TUI
// cannot run without an interactive terminal, so the old launch (stdio ignore,
// close-resolves) died instantly, never opened a browser, and the plugin
// blind-polled the store for 10 minutes - a never-mask violation (bug #841 is
// the Windows keyring failure that shaped the env). The fix: the plugin ships
// a HEADLESS driver (src/oidc_login.py, modeled on the proven
// vibe-oidc-login.py) that drives vibe's own OIDC service (the loopback
// callback server, the token exchange, the keyring save), prints AUTH_URL for
// the browser-less case and exits with the real cause. The launcher pipes the
// driver's stdout/stderr, relays AUTH_URL as soon as it appears, and FAILS
// FAST on a non-zero exit or an early close with error output - the real
// captured tail, never a silent poll. Everything is injectable: NO test
// spawns a real process.

const namedAccount = {
  name: "Alpha",
  id: "mistral-vibe-alpha",
  main: false,
  credentials: "C:/x/file_keyring.alpha.json",
}

const DRIVER = "C:/plugin/src/oidc_login.py"
const INTERPRETER = "C:/runtime/Scripts/python.exe"

/** A fake driver child: EventEmitter + PassThrough streams, no process. */
function fakeChild() {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = () => true
  // Mirror Node's real close: it fires only after the stdio streams ended.
  child.exit = (code, stdoutText, stderrText) => {
    if (stdoutText !== undefined) child.stdout.write(stdoutText)
    if (stderrText !== undefined) child.stderr.write(stderrText)
    child.stdout.end()
    child.stderr.end()
    Promise.all([
      new Promise((resolve) => child.stdout.once("end", resolve)),
      new Promise((resolve) => child.stderr.once("end", resolve)),
    ]).then(() => child.emit("close", code))
  }
  return child
}

/**
 * Run onboardLogin through the REAL launchDefault with a fake spawn (offline:
 * no process). `simulate(child)` plays the driver: it runs after the child is
 * wired (setImmediate is a macrotask - every microtask of onboardLogin up to
 * the spawn call has already run). `store` is the content the store poll sees
 * from its first poll onward - pass "EXISTING" (the unchanged before-content)
 * in rejection tests so the ONLY settlements are the launch verdict and the
 * 1s deadline (a broken fail-fast fails deterministically at ~1s, never hangs).
 */
function launchThroughLaunchDefault({ simulate, store }) {
  const child = fakeChild()
  const spawns = []
  const authUrls = []
  let reads = 0
  _setSpawn((command, args, options) => {
    spawns.push({ command, args, options })
    setImmediate(() => simulate(child))
    return child
  })
  const run = onboardLogin(namedAccount, {
    pollMs: 1,
    timeoutMs: 1000,
    loginArgv: () => [INTERPRETER, DRIVER],
    onAuthUrl: (url) => authUrls.push(url),
    read: async () => (reads++ === 0 ? "EXISTING" : store),
  })
  return { run, child, spawns, authUrls, reads: () => reads }
}

test("launchDefault spawns the INTERPRETER with the shipped driver, piped output and windowsHide", async () => {
  const { run, spawns, reads } = launchThroughLaunchDefault({
    simulate: (child) => child.exit(0, "AUTH_URL: https://auth.mistral.ai/authorize?x=1\nSTATUS: completed\n"),
    store: "NEW-LOGIN",
  })
  const result = await run
  assert.equal(result.status, "completed")
  assert.equal(spawns.length, 1, "the driver child is spawned exactly once")
  assert.deepEqual(spawns[0].command, INTERPRETER, "the INTERPRETER is spawned, never the vibe TUI binary")
  assert.deepEqual(spawns[0].args, [DRIVER], "the argv is exactly the shipped driver script")
  const options = spawns[0].options
  assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe"], "stdout/stderr are PIPED (never ignored)")
  assert.equal(options.windowsHide, true)
  const env = options.env
  assert.equal(env.VIBE_CLI_OIDC_ENABLED, "1")
  assert.equal(env.PYTHON_KEYRING_BACKEND, "vibe_file_keyring.FileKeyring", "the file keyring is selected (bug #841)")
  assert.ok(
    (env.PYTHONPATH ?? "").includes("src"),
    "the keyring backend is importable from the plugin's own src directory (shipped, not hand-provisioned)",
  )
  assert.equal(env.VIBE_FILE_KEYRING_PATH, namedAccount.credentials, "the login writes DIRECTLY to the account's store")
  assert.equal(env.PYTHONUTF8, "1", "the piped output decodes as UTF-8 (a real error tail must never garble)")
  assert.equal(env.PYTHONIOENCODING, "utf-8")
  assert.equal(reads(), 2, "the store is read before the launch and polled after it")
})

test("onboardLogin for the main account writes to the ORIGINAL store (no VIBE_FILE_KEYRING_PATH)", async () => {
  const main = { name: "Mistral Vibe", id: "mistral-vibe", main: true, credentials: undefined }
  const child = fakeChild()
  const spawns = []
  let reads = 0
  _setSpawn((command, args, options) => {
    spawns.push({ command, args, options })
    setImmediate(() => child.exit(0, "STATUS: completed\n"))
    return child
  })
  const result = await onboardLogin(main, {
    pollMs: 1,
    timeoutMs: 60,
    loginArgv: () => [INTERPRETER, DRIVER],
    read: async () => (reads++ === 0 ? "EXISTING" : "NEW-LOGIN"),
  })
  assert.equal(result.status, "completed")
  assert.equal(spawns[0].options.env.VIBE_FILE_KEYRING_PATH, undefined, "the main account logs into the default store")
  assert.equal(
    spawns[0].options.env.PYTHON_KEYRING_BACKEND,
    "vibe_file_keyring.FileKeyring",
    "the #841 fix applies to the main account too",
  )
})

test("onboardLogin with no account also targets the original store", async () => {
  const child = fakeChild()
  const spawns = []
  let reads = 0
  _setSpawn((command, args, options) => {
    spawns.push(options)
    setImmediate(() => child.exit(0, "STATUS: completed\n"))
    return child
  })
  const result = await onboardLogin(undefined, {
    pollMs: 1,
    timeoutMs: 60,
    loginArgv: () => [INTERPRETER, DRIVER],
    read: async () => (reads++ === 0 ? "EXISTING" : "NEW-LOGIN"),
  })
  assert.equal(result.status, "completed")
  assert.equal(spawns[0].env.VIBE_FILE_KEYRING_PATH, undefined)
})

test("the AUTH_URL line is captured the moment the driver reports it and relayed", async () => {
  const { run, authUrls } = launchThroughLaunchDefault({
    simulate: (c) => {
      c.stdout.write("ATTEMPT: abc123\n")
      c.stdout.write("AUTH_URL: https://auth.mistral.ai/authorize?client_id=vibe\n")
      c.stdout.write("STATUS: completed\n")
      c.exit(0)
    },
    store: "NEW-LOGIN",
  })
  const result = await run
  assert.deepEqual(authUrls, ["https://auth.mistral.ai/authorize?client_id=vibe"], "relayed as soon as reported")
  assert.equal(result.status, "completed")
  assert.equal(result.authUrl, "https://auth.mistral.ai/authorize?client_id=vibe", "the result carries it too")
})

test("a non-AUTH_URL stdout line is never mistaken for the URL", async () => {
  const { run, authUrls } = launchThroughLaunchDefault({
    simulate: (child) => child.exit(0, "Some notice\nSTATUS: completed\n"),
    store: "NEW-LOGIN",
  })
  const result = await run
  assert.equal(result.status, "completed")
  assert.deepEqual(authUrls, [], "no line, no URL")
  assert.equal(result.authUrl, undefined)
})

test("a non-zero exit rejects IMMEDIATELY with the REAL captured stderr - no silent poll", async () => {
  const { run } = launchThroughLaunchDefault({
    simulate: (c) => c.exit(1, "", "Interactive mode needs a terminal\n"),
    store: "EXISTING",
  })
  // The store never changes here, so the ONLY settlements are the launch
  // verdict and the 1s deadline: a rejection proves the fail-fast (a broken
  // implementation would resolve "timeout" at the deadline and fail).
  await assert.rejects(
    run,
    (error) => error.message.includes("Interactive mode needs a terminal") && /code 1/.test(error.message),
    "the real captured stderr and the exit code surface together",
  )
})

test("a non-zero exit with the driver's STATUS/DETAIL lines surfaces the real cause from stdout too", async () => {
  const { run } = launchThroughLaunchDefault({
    simulate: (child) =>
      child.exit(
        1,
        "STATUS: failed\nDETAIL: OIDC sign-in failed; check issuer, client registration and KeyRing availability\n",
      ),
    store: "EXISTING",
  })
  await assert.rejects(
    run,
    (error) =>
      error.message.includes("STATUS: failed") &&
      error.message.includes("KeyRing availability") &&
      /code 1/.test(error.message),
    "the driver's honest stdout verdict is part of the failure tail",
  )
})

test("an early close with error output but no verdict rejects with the real tail", async () => {
  const { run } = launchThroughLaunchDefault({
    simulate: (child) => child.exit(0, "", "Traceback (most recent call last): ..."),
    store: "EXISTING",
  })
  await assert.rejects(
    run,
    (error) => error.message.includes("Traceback (most recent call last)"),
    "died before its verdict but said something - the something is the failure",
  )
})

test("a clean exit-0 with a verdict resolves even when stderr carried mere warnings", async () => {
  const { run } = launchThroughLaunchDefault({
    simulate: (child) => child.exit(0, "STATUS: completed\n", "pip: a deprecation warning\n"),
    store: "NEW-LOGIN",
  })
  const result = await run
  assert.equal(result.status, "completed", "warnings do not kill a completed login")
})

test("a spawn error rejects with the real cause", async () => {
  const child = fakeChild()
  _setSpawn(() => {
    setImmediate(() => child.emit("error", new Error("ENOENT: no such interpreter")))
    return child
  })
  await assert.rejects(
    onboardLogin(namedAccount, {
      pollMs: 1,
      timeoutMs: 1000,
      loginArgv: () => [INTERPRETER, DRIVER],
      read: async () => "EXISTING",
    }),
    (error) => error.message.includes("ENOENT"),
    "the real spawn error, never a mask",
  )
})

test("a wedged driver is bounded by the deadline: the wait stays honest", async () => {
  // The driver never exits and never prints: launchDefault must not hang - the
  // deadline ends the wait (the timeout message is the honest outcome).
  const child = fakeChild()
  _setSpawn(() => child)
  const result = await onboardLogin(namedAccount, {
    pollMs: 1,
    timeoutMs: 80,
    loginArgv: () => [INTERPRETER, DRIVER],
    read: async () => "UNCHANGED",
  })
  assert.equal(result.status, "timeout", "the deadline ends the wait even when the driver never settles")
  assert.equal(result.authUrl, undefined)
})

test("the captured tail is bounded: a runaway driver cannot flood the failure message", async () => {
  const { run } = launchThroughLaunchDefault({
    simulate: (child) => child.exit(1, "", `${"x".repeat(200_000)}\nTHE-END-MARKER\n`),
    store: "EXISTING",
  })
  await assert.rejects(run, (error) => {
    assert.ok(error.message.length < 9_000, `the tail is bounded, got ${error.message.length} chars`)
    assert.ok(error.message.includes("THE-END-MARKER"), "the tail keeps the END of the output (the real cause)")
    return true
  })
})

test("onboardLogin timeout changes nothing and reports honestly", async () => {
  const child = fakeChild()
  let spawns = 0
  _setSpawn(() => {
    spawns++
    setImmediate(() => child.exit(0, "STATUS: completed\n"))
    return child
  })
  const result = await onboardLogin(namedAccount, {
    pollMs: 1,
    timeoutMs: 60,
    loginArgv: () => [INTERPRETER, DRIVER],
    read: async () => "UNCHANGED",
  })
  assert.equal(result.status, "timeout")
  assert.equal(spawns, 1, "the driver was still launched - only the wait timed out")
  assert.equal(result.authUrl, undefined, "no URL was reported on this path")
})

test("onboardLogin waits for a CHANGED store, not just any content", async () => {
  const child = fakeChild()
  let reads = 0
  _setSpawn(() => child) // the driver stays up while the store is being written
  const result = await onboardLogin(namedAccount, {
    pollMs: 1,
    timeoutMs: 1000,
    loginArgv: () => [INTERPRETER, DRIVER],
    read: async () => (reads++ === 0 ? "EXISTING" : "NEW-LOGIN"),
  })
  assert.equal(result.status, "completed", "the poll detects the store CHANGE (the before-content never counts)")
})

test("loginArgvDefault resolves to the configured interpreter + the shipped driver path", async () => {
  const { configure } = await import("../src/process.ts")
  configure({ config: resolveConfig({ python: "C:/py/python.exe" }) })
  // loginArgvDefault is module-private; its behavior IS the default path: with
  // no loginArgv injected and no launch seam, onboardLogin resolves the argv
  // through python() + the shipped driver. _setSpawn intercepts the spawn so
  // the argv is observable offline.
  const spawns = []
  const child = fakeChild()
  let reads = 0
  _setSpawn((command, args) => {
    spawns.push([command, args])
    setImmediate(() => child.exit(0, "STATUS: completed\n"))
    return child
  })
  const result = await onboardLogin(namedAccount, {
    pollMs: 1,
    timeoutMs: 60,
    read: async () => (reads++ === 0 ? "EXISTING" : "NEW-LOGIN"),
  })
  assert.equal(result.status, "completed")
  assert.deepEqual(
    spawns[0],
    ["C:/py/python.exe", [fileURLToPath(new URL("../src/oidc_login.py", import.meta.url))]],
    "the interpreter + the driver next to the accounts module",
  )
  assert.equal(oidcLoginDriver(), fileURLToPath(new URL("../src/oidc_login.py", import.meta.url)))
})

test("the seam restore: _setSpawn(undefined) returns launchDefault to the real spawn", async () => {
  const fake = fakeChild()
  let fakeCalls = 0
  _setSpawn(() => {
    fakeCalls++
    setImmediate(() => fake.exit(0, "STATUS: completed\n"))
    return fake
  })
  _setSpawn(undefined)
  // With the seam restored, onboardLogin uses the launch seam (injected) - the
  // fake spawn must never be consulted.
  let reads = 0
  const result = await onboardLogin(namedAccount, {
    pollMs: 1,
    timeoutMs: 60,
    loginArgv: () => [INTERPRETER, DRIVER],
    launch: async () => {},
    read: async () => (reads++ === 0 ? "EXISTING" : "NEW-LOGIN"),
  })
  assert.equal(result.status, "completed")
  assert.equal(fakeCalls, 0, "the restored spawn is the real one - the fake was dropped")
})

test("the seam restore: _setLoginDeps(undefined) returns onboardLogin to production deps", async () => {
  _setLoginDeps({
    launch: async () => {
      throw new Error("seam still set")
    },
    read: async () => "X",
  })
  _setLoginDeps(undefined)
  // The production path resolves the argv through python() - configure the
  // interpreter explicitly (this file's process never spawns anything).
  const { configure } = await import("../src/process.ts")
  configure({ config: resolveConfig({ python: "C:/py/python.exe" }) })
  const child = fakeChild()
  let reads = 0
  _setSpawn(() => {
    setImmediate(() => child.exit(0, "STATUS: completed\n"))
    return child
  })
  const result = await onboardLogin(namedAccount, {
    pollMs: 1,
    timeoutMs: 60,
    read: async () => (reads++ === 0 ? "EXISTING" : "NEW-LOGIN"),
  })
  assert.equal(result.status, "completed", "after the restore the production launch path runs")
})

test("launchDefault never pipes the driver's output to the void (the never-mask source guard)", async () => {
  const source = await readFile(new URL("../src/accounts.ts", import.meta.url), "utf8")
  assert.match(
    source,
    /stdio:\s*\[\s*"ignore"\s*,\s*"pipe"\s*,\s*"pipe"\s*\]/,
    "the driver's stdout/stderr must be piped and read",
  )
  assert.doesNotMatch(source, /stdio:\s*"ignore"/, "a bare stdio ignore discards the driver's real output (the bug)")
  assert.doesNotMatch(
    source,
    /stdio:\s*\[\s*"ignore"\s*,\s*"ignore"/,
    "ignoring stdout leaves the AUTH_URL and the real cause unread",
  )
})

test("launchDefault never spawns a vibe TUI binary (source guard: the argv is the interpreter + the driver)", async () => {
  const source = await readFile(new URL("../src/accounts.ts", import.meta.url), "utf8")
  assert.match(source, /oidc_login\.py/, "the shipped headless driver is the launch target")
  assert.doesNotMatch(source, /vibe\.exe/, "the Rust TUI binary must never be spawned again")
  assert.doesNotMatch(
    source,
    /\[\s*["']--setup["']/,
    "the `vibe --setup` TUI argv must never be spawned again - the headless driver replaces it",
  )
})

test("the accounts machinery never triggers the 3.2.2 cross-store logout (the invariant pin)", async () => {
  // The 3.2.2 logout (vibe logout / sign_out) revokes tokens from EVERY
  // leftover store mode - a multi-account plugin must never call it. A pin,
  // not a fix: the sources carry no logout call today and must stay that way.
  const sources = ["../src/accounts.ts", "../src/oidc_login.py", "../src/bridge.py"]
  for (const source of sources) {
    const text = await readFile(new URL(source, import.meta.url), "utf8")
    assert.equal(
      /(?:\blogout\b|sign[_-]?out)/i.test(text),
      false,
      `${source} must never mention a logout/sign-out call (the 3.2.2 cross-store revoke)`,
    )
  }
})
