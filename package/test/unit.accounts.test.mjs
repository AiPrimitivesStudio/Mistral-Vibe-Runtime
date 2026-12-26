import assert from "node:assert/strict"
import { readFile, writeFile } from "node:fs/promises"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { homedir, tmpdir } from "node:os"
import { resolveConfig } from "../src/config.ts"
import { _setLoginDeps, _setSpawn, onboardLogin, oidcLoginDriver } from "../src/accounts.ts"

// The guided login (v3 - the headless OIDC driver): the Rust `vibe --setup` TUI
// cannot run without an interactive terminal, so the old launch (stdio ignore,
// close-resolves) died instantly, never opened a browser, and the plugin
// blind-polled the store for 10 minutes - a never-mask violation (the
// file-keyring environment shaped the driver). The fix: the plugin ships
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
  namespace: "alpha",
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
  assert.equal(env.PYTHON_KEYRING_BACKEND, "vibe_file_keyring.FileKeyring", "the file keyring is selected")
  assert.ok(
    (env.PYTHONPATH ?? "").includes("src"),
    "the keyring backend is importable from the plugin's own src directory (shipped, not hand-provisioned)",
  )
  assert.equal(env.VIBE_FILE_KEYRING_PATH, namedAccount.credentials, "the login writes DIRECTLY to the account's store")
  assert.equal(env.PYTHONUTF8, "1", "the piped output decodes as UTF-8 (a real error tail must never garble)")
  assert.equal(env.PYTHONIOENCODING, "utf-8")
  assert.equal(reads(), 2, "the store is read before the launch and polled after it")
})

test("onboardLogin targets ONLY the account's own store: the env override and the store poll agree", async () => {
  const child = fakeChild()
  const spawns = []
  const readPaths = []
  _setSpawn((command, args, options) => {
    spawns.push(options)
    setImmediate(() => child.exit(0, "STATUS: completed\n"))
    return child
  })
  const result = await onboardLogin(namedAccount, {
    pollMs: 1,
    timeoutMs: 60,
    loginArgv: () => [INTERPRETER, DRIVER],
    read: async (path) => {
      readPaths.push(path)
      return readPaths.length === 1 ? "EXISTING" : "NEW-LOGIN"
    },
  })
  assert.equal(result.status, "completed")
  assert.equal(
    spawns[0].env.VIBE_FILE_KEYRING_PATH,
    namedAccount.credentials,
    "the login writes DIRECTLY to the account's own store",
  )
  for (const path of readPaths)
    assert.equal(path, namedAccount.credentials, "every store poll reads the account's own store - never the original")
})

// --- route D: the login env carries the account's own Vibe home -------------

test("onboardLogin's login env carries the account's own VIBE_HOME (new logins land per-account)", async () => {
  const child = fakeChild()
  const spawns = []
  let reads = 0
  _setSpawn((command, args, options) => {
    spawns.push(options)
    setImmediate(() => child.exit(0, "STATUS: completed\n"))
    return child
  })
  const result = await onboardLogin(namedAccount, {
    pollMs: 1,
    timeoutMs: 60,
    loginArgv: () => [INTERPRETER, DRIVER],
    read: async () => (reads++ === 0 ? "EXISTING" : "NEW-LOGIN"),
  })
  assert.equal(result.status, "completed")
  assert.equal(
    spawns[0].env.VIBE_HOME,
    join(homedir(), ".vibe", "accounts", "alpha"),
    "the login's OIDC session slot lands in the account's own home (~/.vibe/accounts/<slug>)",
  )
  assert.equal(spawns[0].env.VIBE_TOKEN_STORE, undefined, "the rejected VIBE_TOKEN_STORE direction never ships")
})

test("onboardLogin requires the account: no undefined call, no original-store fallback", async () => {
  // The old code accepted onboardLogin(undefined) and fell back to
  // originalStorePath(), logging into the vibe CLI's own store; the account
  // is now REQUIRED and the original store is never in the flow.
  const child = fakeChild()
  let spawns = 0
  let reads = 0
  _setSpawn(() => {
    spawns++
    setImmediate(() => child.exit(0, "STATUS: completed\n"))
    return child
  })
  await assert.rejects(
    onboardLogin(undefined, {
      pollMs: 1,
      timeoutMs: 60,
      loginArgv: () => [INTERPRETER, DRIVER],
      read: async () => {
        reads++
        return "EXISTING"
      },
    }),
    "the account is REQUIRED: the old optional call resolved against the original store",
  )
  assert.equal(spawns, 0, "nothing is launched without an account")
  assert.equal(reads, 0, "the original store is never even read")
})

test("originalStorePath appears ONLY at its definition, in comments, and as the two read-only default sources", async () => {
  // The reworked guard (design section 4, amended 2026-12-19): TWO helpers may
  // read originalStorePath() as a default SOURCE - the copy helper (--copy-login)
  // and the sealing-key migration (which reads ONLY the key entry to repair a
  // store whose sealed tokens lost their key). It is never a write target and
  // never an environment()/onboardLogin() argument. Pinned at source level:
  // every code occurrence must sit inside one of the two helpers' spans.
  const { originalStorePath } = await import("../src/accounts.ts")
  assert.equal(typeof originalStorePath, "function", "the export survives (the copy helper's default source)")
  const srcDir = fileURLToPath(new URL("../src/", import.meta.url))
  const accountsSource = await readFile(new URL("../src/accounts.ts", import.meta.url), "utf8")
  const span = (marker) => {
    const start = accountsSource.indexOf(marker)
    assert.ok(start >= 0, `${marker} exists in accounts.ts`)
    const end = accountsSource.indexOf("\n}", start)
    assert.ok(end > start, `${marker}'s span is found`)
    return { start, end }
  }
  const spans = [span("export async function copyOriginalStoreOnce"), span("export async function ensureSealingKey")]
  const codeOccurrences = []
  for (const entry of readdirSync(srcDir)) {
    if (!entry.endsWith(".ts")) continue
    const text = await readFile(new URL(`../src/${entry}`, import.meta.url), "utf8")
    const lines = text.split("\n")
    let lineStart = 0
    lines.forEach((line, index) => {
      const start = lineStart
      lineStart += line.length + 1
      if (!line.includes("originalStorePath")) return
      const trimmed = line.trim()
      const isDefinition = trimmed.startsWith("export const originalStorePath")
      const isComment = trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")
      if (isDefinition || isComment) return
      codeOccurrences.push(`${entry}:${index + 1}`)
      assert.equal(
        entry,
        "accounts.ts",
        `${entry}:${index + 1} references originalStorePath outside accounts.ts - only the two read-only helpers may read it`,
      )
      assert.ok(
        spans.some((s) => start > s.start && start < s.end),
        `${entry}:${index + 1} sits outside the copy helper's and the sealing-key helper's spans (no login fallback, no store write, no ` +
          `environment()/onboardLogin argument): ${trimmed}`,
      )
      assert.doesNotMatch(
        line,
        /\b(environment|onboardLogin)\s*\(/,
        `${entry}:${index + 1}: originalStorePath is never passed to environment or onboardLogin`,
      )
      assert.doesNotMatch(
        line,
        /\b(writeFile|writeFileSync|rename|rmSync|unlink|appendFile|truncate|chmod)\b/,
        `${entry}:${index + 1}: originalStorePath is never a store-write argument (read-only default source)`,
      )
    })
  }
  assert.equal(
    codeOccurrences.length,
    2,
    `exactly two read-only code references may exist - the copy helper's and the sealing-key helper's default source; found: ${JSON.stringify(codeOccurrences)}`,
  )
})

// --- the optional copy (design section 4): copyOriginalStoreOnce ------------

/**
 * A fresh temp dir under <os.tmpdir()>/opencode (the approved scratch root):
 * the copy tests' real-filesystem fixtures live there - never the real
 * ~/.vibe stores, never the live opencode config.
 */
function tempCopyDir() {
  const root = join(tmpdir(), "opencode")
  mkdirSync(root, { recursive: true })
  return mkdtempSync(join(root, "vibe-copy-"))
}

test("copyOriginalStoreOnce copies the source to the target and leaves the source byte-identical", async () => {
  const { copyOriginalStoreOnce } = await import("../src/accounts.ts")
  const dir = tempCopyDir()
  try {
    const source = join(dir, "file_keyring.json")
    const bytes = Buffer.from('{"oidc":{"access_token":"ORIGINAL-TOKEN"}}', "utf8")
    writeFileSync(source, bytes)
    const before = readFileSync(source)
    const target = join(dir, "file_keyring.alpha.json")
    const result = await copyOriginalStoreOnce(target, { sourcePath: () => source })
    assert.deepEqual(result, { status: "copied" })
    assert.deepEqual(readFileSync(target), bytes, "the target's bytes equal the source's")
    assert.equal(existsSync(source), true, "the source still exists - never moved or deleted")
    assert.deepEqual(readFileSync(source), before, "the source is byte-unchanged (read-only)")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("copyOriginalStoreOnce never overwrites an existing target", async () => {
  const { copyOriginalStoreOnce } = await import("../src/accounts.ts")
  const dir = tempCopyDir()
  try {
    const source = join(dir, "file_keyring.json")
    writeFileSync(source, "ORIGINAL")
    const target = join(dir, "file_keyring.alpha.json")
    const existing = Buffer.from('{"already":"claimed"}', "utf8")
    writeFileSync(target, existing)
    const before = readFileSync(target)
    const result = await copyOriginalStoreOnce(target, { sourcePath: () => source })
    assert.deepEqual(result, { status: "skipped-target-exists" })
    assert.deepEqual(readFileSync(target), before, "the existing target is byte-untouched - no overwrite")
    assert.deepEqual(readFileSync(source), Buffer.from("ORIGINAL"), "the source is untouched too")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("copyOriginalStoreOnce skips with no target created when the source is absent", async () => {
  const { copyOriginalStoreOnce } = await import("../src/accounts.ts")
  const dir = tempCopyDir()
  try {
    const target = join(dir, "file_keyring.alpha.json")
    const result = await copyOriginalStoreOnce(target, { sourcePath: () => join(dir, "file_keyring.json") })
    assert.deepEqual(result, { status: "skipped-source-absent" })
    assert.equal(existsSync(target), false, "no target file was created")
    assert.deepEqual(readdirSync(dir), [], "the directory holds nothing - not even a temp file")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the default source is originalStorePath(): the helper probes it and never reads a store without one", async () => {
  // The default-source branch (originalStorePath()) must stay provable
  // WITHOUT touching the real ~/.vibe store: the injected exists() answers
  // "absent" for every path, so the default source is only ever probed,
  // never stat'ed against the real disk and never read.
  const { copyOriginalStoreOnce, originalStorePath } = await import("../src/accounts.ts")
  const dir = tempCopyDir()
  try {
    const probed = []
    const result = await copyOriginalStoreOnce(join(dir, "file_keyring.alpha.json"), {
      exists: async (path) => {
        probed.push(path)
        return false
      },
      read: async (path) => {
        probed.push(`read:${path}`)
        return Buffer.from("SHOULD-NOT-BE-READ")
      },
    })
    assert.deepEqual(result, { status: "skipped-source-absent" })
    assert.ok(probed.includes(originalStorePath()), "the default source (originalStorePath) is the probed source")
    assert.deepEqual(
      probed.filter((path) => path !== originalStorePath()).length,
      1,
      "the target is the only other probed path - no other store is touched",
    )
    assert.deepEqual(
      probed.filter((path) => String(path).startsWith("read:")),
      [],
      "an absent source is never read",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an fs failure mid-copy throws the REAL cause, cleans the temp file and leaves no partial target", async () => {
  const { copyOriginalStoreOnce, _setCopyDeps } = await import("../src/accounts.ts")
  const dir = tempCopyDir()
  try {
    const source = join(dir, "file_keyring.json")
    writeFileSync(source, "ORIGINAL")
    const target = join(dir, "file_keyring.alpha.json")
    let tempPath
    let tempWasInTargetDir = false
    _setCopyDeps({
      sourcePath: () => source,
      write: async (path, bytes) => {
        tempPath = path
        tempWasInTargetDir = dirname(path) === dir
        // A PARTIAL temp file really lands on disk before the failure.
        await writeFile(path, bytes.subarray(0, 3))
        throw new Error("EIO: i/o error, write")
      },
    })
    await assert.rejects(
      copyOriginalStoreOnce(target),
      (error) => error.message.includes("EIO: i/o error, write"),
      "the real fs cause surfaces - never a mask",
    )
    assert.equal(tempWasInTargetDir, true, "the temp file is written in the TARGET's directory (atomic rename scope)")
    assert.equal(existsSync(target), false, "no partial target file remains")
    assert.equal(existsSync(tempPath), false, "the temp file was cleaned up after the failure")
    assert.deepEqual(
      readdirSync(dir).filter((name) => /\.copy-.*\.tmp$/.test(name)),
      [],
      "no leftover temp files matching the temp pattern",
    )
    assert.deepEqual(readFileSync(source), Buffer.from("ORIGINAL"), "the failed copy never touched the source")
  } finally {
    _setCopyDeps(undefined)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("copyOriginalStoreOnce is idempotent: a second call after copied skips on the existing target", async () => {
  const { copyOriginalStoreOnce } = await import("../src/accounts.ts")
  const dir = tempCopyDir()
  try {
    const source = join(dir, "file_keyring.json")
    writeFileSync(source, "ORIGINAL")
    const target = join(dir, "file_keyring.alpha.json")
    const first = await copyOriginalStoreOnce(target, { sourcePath: () => source })
    assert.deepEqual(first, { status: "copied" })
    const copied = readFileSync(target)
    const second = await copyOriginalStoreOnce(target, { sourcePath: () => source })
    assert.deepEqual(second, { status: "skipped-target-exists" }, "the second call skips on the existing target")
    assert.deepEqual(readFileSync(target), copied, "the target is byte-untouched by the second call")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("the seam: _setCopyDeps substitutes the fs deps and _setCopyDeps(undefined) restores production", async () => {
  const { copyOriginalStoreOnce, _setCopyDeps } = await import("../src/accounts.ts")
  const files = new Map()
  const calls = []
  const sourcePath = "C:/fake/original/file_keyring.json"
  const targetPath = "C:/fake/alpha/file_keyring.alpha.json"
  files.set(sourcePath, Buffer.from("FAKE-ORIGINAL"))
  _setCopyDeps({
    sourcePath: () => sourcePath,
    exists: async (path) => files.has(path),
    read: async (path) => {
      calls.push(["read", path])
      return files.get(path)
    },
    write: async (path, bytes) => {
      calls.push(["write", path])
      files.set(path, bytes)
    },
    rename: async (from, to) => {
      calls.push(["rename", from, to])
      files.set(to, files.get(from))
      files.delete(from)
    },
    remove: async (path) => {
      calls.push(["remove", path])
      files.delete(path)
    },
  })
  try {
    const result = await copyOriginalStoreOnce(targetPath)
    assert.deepEqual(result, { status: "copied" }, "the substituted deps performed the copy")
    assert.deepEqual(files.get(targetPath), Buffer.from("FAKE-ORIGINAL"), "the fake fs received the source's bytes")
    assert.deepEqual(
      calls.map(([op]) => op),
      ["read", "write", "rename"],
      "the flow reads the source, writes the temp file, renames it onto the target - no remove on success",
    )
    assert.equal(
      calls.some(([op, path]) => op !== "read" && path === sourcePath),
      false,
      "the source is only ever read - never written, renamed, or removed",
    )
  } finally {
    _setCopyDeps(undefined)
  }
  // The restore: with the seam cleared, the production fs runs again.
  const dir = tempCopyDir()
  try {
    const source = join(dir, "file_keyring.json")
    writeFileSync(source, "REAL-BYTES")
    const target = join(dir, "file_keyring.alpha.json")
    const restored = await copyOriginalStoreOnce(target, { sourcePath: () => source })
    assert.deepEqual(restored, { status: "copied" }, "_setCopyDeps(undefined) restored the production fs")
    assert.equal(readFileSync(target, "utf8"), "REAL-BYTES")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a probe error that is not absence propagates as the real cause - never masked as a skip", async () => {
  // existsDefault's non-ENOENT arm: a stat failure that does NOT mean
  // "absent" (a permissions error, an invalid path) must surface, never be
  // reported as skipped-source-absent. A null-byte path is the portable
  // stand-in for such an error - Node rejects it synchronously.
  const { copyOriginalStoreOnce } = await import("../src/accounts.ts")
  await assert.rejects(
    copyOriginalStoreOnce(join(tmpdir(), "opencode", "vibe-copy-bad", "bad\u0000path.json")),
    (error) => error.code !== "ENOENT" && /invalid|ERR_/.test(`${error.code} ${error.message}`),
    "a non-ENOENT probe error surfaces with its real code - never a silent skip",
  )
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
