import assert from "node:assert/strict"
import { test, beforeEach, afterEach } from "node:test"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { APICallError } from "@ai-sdk/provider"

// run() spawns the bridge resolved by python()/configure. Point both at the
// scripted fake bridge so the whole spawn/parse/kill machinery is exercised.
process.env.FAKE_BRIDGE_WARM_PID_FILE = join(tmpdir(), `fake-bridge-warm-${process.pid}.pid`)

const { vibePython, rmTree } = await import("./helpers.mjs")
const { resolveConfig } = await import("../src/config.ts")
const { autoState, noteUsageLimited, recordBudget, resetAutoState, USAGE_LIMIT_PROBE_MS } =
  await import("../src/auto.ts")

const { run, python, configure, shutdown, environment } = await import("../src/process.ts")
configure({
  bridge: fileURLToPath(new URL("./fixtures/fake-bridge.py", import.meta.url)),
  config: resolveConfig({ python: vibePython() }),
})
const baseline = () => configure({ config: resolveConfig({ python: vibePython() }) })

const pidFile = join(tmpdir(), `fake-bridge-run-${process.pid}.pid`)
// The all-named required accounts: every run() call carries a real account
// (the old keyless call keyed the warm pool and the observations as "default",
// which died with the main concept).
const accountA = { name: "A", id: "mistral-vibe-a", namespace: "a", credentials: join(tmpdir(), "a.json") }
const accountB = { name: "B", id: "mistral-vibe-b", namespace: "b", credentials: join(tmpdir(), "b.json") }
const generate = (scenario) => ({ type: "generate", scenario, pidFile, messages: [], tools: [] })
const readPid = () => parseInt(writeRead(pidFile), 10)
import { readFileSync as _readFileSync } from "node:fs"
function writeRead(path) {
  return _readFileSync(path, "utf8").trim()
}

// The standby worker boots WHILE the request runs (prewarm is fired at
// acquire time), so its pid file is normally written before run() resolves -
// but under load the standby can be slower than the request. A one-shot read
// then returns STALE content from an earlier test and the assertions compare
// the wrong pids (exactly the CI flake this helper eliminates): reading the
// standby registration must WAIT for it. `previous` (optional) waits for a
// pid OTHER than the given one - two standbys share one warm file.
const warmFileDefault = process.env.FAKE_BRIDGE_WARM_PID_FILE
async function waitForWarmPid(path, previous) {
  const start = Date.now()
  for (;;) {
    try {
      const pid = parseInt(_readFileSync(path, "utf8").trim(), 10)
      if (Number.isInteger(pid) && pid !== previous) return pid
    } catch {}
    if (Date.now() - start > 5000) {
      throw new Error(`the standby worker did not register its pid within 5s (${path})`)
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}
const collect = () => {
  const events = []
  return { events, emit: (event) => events.push(event) }
}

let tempDirs = []
beforeEach(() => {
  tempDirs.push(mkdtempSync(join(tmpdir(), "vibe-test-")))
})
afterEach(async () => {
  shutdown()
  // shutdown()'s kills are fire-and-forget (the killed standbys release their
  // handles asynchronously), so the temp-tree removal must retry the transient
  // Windows teardown locks instead of racing them - the CI flake this fixes.
  for (const dir of tempDirs.splice(0)) await rmTree(dir)
})

test("run() resolves a catalog event and exposes it to the caller", async () => {
  const { events, emit } = collect()
  await run({ type: "probe" }, emit, new AbortController().signal, accountA)
  assert.equal(events.at(-1).type, "catalog")
  assert.equal(events.at(-1).source, "remote")
})

test("run() streams text and reasoning events before the result", async () => {
  const { events, emit } = collect()
  await run(generate("stream"), emit, new AbortController().signal, accountA)
  assert.deepEqual(
    events.map((event) => event.type),
    ["reasoning", "text", "text", "result"],
  )
  assert.equal(events.at(-1).finish_reason, "stop")
})

test("run() rejects with the bridge error as an APICallError carrying the status", async () => {
  const { emit } = collect()
  await assert.rejects(
    run(generate("bridge-error"), emit, new AbortController().signal, accountA),
    (error) =>
      APICallError.isInstance(error) &&
      error.message === "boom from fake bridge" &&
      error.statusCode === 402 &&
      // Budget exhaustion is a settled answer: retrying it cannot heal it.
      error.isRetryable === false,
  )
})

test("run() rejects a model missing from the catalog as a non-retryable 404 naming the model", async () => {
  const { emit } = collect()
  await assert.rejects(
    run(generate("model-gone"), emit, new AbortController().signal, accountA),
    (error) =>
      APICallError.isInstance(error) &&
      error.statusCode === 404 &&
      error.isRetryable === false &&
      error.message.includes("ghost-model") &&
      error.message.includes("refreshed") &&
      !error.message.includes("Reconnect Mistral Vibe"),
  )
})

test("run() rejects a rate-limited call with the forwarded headers on the APICallError", async () => {
  const { emit } = collect()
  await assert.rejects(
    run(generate("bridge-error-headers"), emit, new AbortController().signal, accountA),
    (error) =>
      APICallError.isInstance(error) &&
      error.statusCode === 429 &&
      error.message.includes("Status 429") &&
      error.responseHeaders["retry-after"] === "5" &&
      error.responseHeaders["retry-after-ms"] === "5000" &&
      error.responseHeaders["x-ratelimit-remaining-req-minute"] === "0" &&
      error.url === "https://api.mistral.ai/v1/chat/completions" &&
      // Retryability and no request body: OpenCode owns retries, and the
      // user's prompt must never ride along on the error object (privacy).
      error.isRetryable === true &&
      error.requestBodyValues === undefined,
  )
})

test("a 402 error event puts only the serving account into the usage-limited state", async () => {
  resetAutoState()
  const stamped = Date.now() - 1000
  recordBudget("mistral-vibe-a", { remaining: 500 }, stamped)
  const before = Date.now()
  await assert.rejects(
    run(generate("bridge-error"), collect().emit, new AbortController().signal, accountA),
    (error) => APICallError.isInstance(error) && error.statusCode === 402,
  )
  const a = autoState("mistral-vibe-a")
  const limited = a.usageLimited
  assert.ok(limited, "the live 402 enters the usage-limited state")
  assert.equal(limited.message, "boom from fake bridge", "the state carries the API's own sentence verbatim")
  assert.equal(limited.status, 402)
  assert.ok(limited.at >= before && limited.at <= Date.now(), "at is the observation time")
  assert.equal(limited.nextProbeAt, limited.at + USAGE_LIMIT_PROBE_MS, "the hourly probe is due an hour after entry")
  assert.equal(limited.probes, 0)
  assert.deepEqual(a.budget, { remaining: 500, fetchedAt: stamped }, "the budget snapshot is NOT overwritten")
  assert.equal(a.cooldownUntil, 0, "a usage limit is not a rate-limit cooldown")
  assert.equal(autoState("mistral-vibe-b").usageLimited, undefined, "account B must stay untouched")
})

test("a result event clears the serving account's usage-limited state", async () => {
  resetAutoState()
  noteUsageLimited("mistral-vibe-a", { message: "Vibe budget exhausted.", status: 402 }, Date.now() - 60_000)
  const { events, emit } = collect()
  await run(generate("stream"), emit, new AbortController().signal, accountA)
  assert.equal(events.at(-1).type, "result")
  assert.equal(
    autoState("mistral-vibe-a").usageLimited,
    undefined,
    "a served completion is proof the account is not limited",
  )
  assert.equal(
    autoState("mistral-vibe-b").usageLimited,
    undefined,
    "the clear touches only the account that served the result",
  )
})

test("a 429 error event puts only the serving account into cooldown", async () => {
  resetAutoState()
  const before = Date.now()
  await assert.rejects(
    run(generate("bridge-error-headers"), collect().emit, new AbortController().signal, accountA),
    (error) => APICallError.isInstance(error) && error.statusCode === 429,
  )
  const a = autoState("mistral-vibe-a")
  assert.ok(a.cooldownUntil > before, "account A must carry a cooldown after its 429")
  // retry-after-ms 5000, honored through the forwarded headers and clamped to
  // at most 15 minutes by noteRateLimit.
  assert.ok(a.cooldownUntil <= before + 15_000)
  assert.equal(a.rateLimitCount, 1, "the 429 enters A's rolling window")
  assert.equal(a.usageLimited, undefined, "a 429 is rate limiting, NOT a usage limit: no state entry")
  assert.equal(autoState("mistral-vibe-b").cooldownUntil, 0, "account B must stay cooldown-free")
})

test("run() without an account rejects: the account is REQUIRED, no default key exists (429)", async () => {
  resetAutoState()
  // No bridge may ever spawn for a keyless call: the old code ran the bridge
  // under the "default" key and recorded its cooldown there.
  rmSync(pidFile, { force: true })
  // The message is asserted, not just the rejection: a raw TypeError from
  // destructuring the missing account hid this contract once already.
  await assert.rejects(
    run(generate("bridge-error-headers"), collect().emit, new AbortController().signal),
    (error) =>
      error instanceof Error &&
      error.message ===
        "run() requires a named account. The main/default account is gone: every bridge run carries its account's own credential store.",
    "the keyless run is the missing-account programming error, never a default account",
  )
  assert.equal(existsSync(pidFile), false, "no bridge was ever spawned for a keyless run")
  assert.equal(autoState("default").cooldownUntil, 0, "no 'default' cooldown key is recorded")
})

test("run() without an account rejects and records no usage limit (no default state key) (402)", async () => {
  resetAutoState()
  await assert.rejects(
    run(generate("bridge-error"), collect().emit, new AbortController().signal),
    "the keyless run is the missing-account programming error, never a default account",
  )
  assert.equal(autoState("default").usageLimited, undefined, "no 'default' usage-limit key is recorded")
})

test("a result event logs the completion's cache numbers with the serving account", async () => {
  const { resetCacheObservation } = await import("../src/cache.ts")
  resetCacheObservation()
  const logged = []
  const original = console.log
  console.log = (...parts) => logged.push(parts.map(String).join(" "))
  try {
    const { events, emit } = collect()
    await run({ ...generate("stream"), model: "fake-model" }, emit, new AbortController().signal, accountA)
    assert.equal(events.at(-1).type, "result")
    assert.ok(
      logged.some(
        (line) =>
          line.includes('account "mistral-vibe-a"') &&
          line.includes('model "fake-model"') &&
          line.includes("input 1") &&
          line.includes("cached 0") &&
          line.includes("output 2"),
      ),
      `the cache observation line must appear, got: ${logged.join(" | ")}`,
    )
  } finally {
    console.log = original
  }
})

test("run() resolves a budget request with the terminal budget event", async () => {
  const { events, emit } = collect()
  await run({ type: "budget" }, emit, new AbortController().signal, accountA)
  assert.deepEqual(
    events.map((event) => event.type),
    ["budget"],
  )
  assert.equal(events[0].usage_percentage, 42.5)
  assert.equal(events[0].initial_budget, 10)
  assert.equal(events[0].currency, "USD")
})

test("run() rejects an error event without status as a plain Error", async () => {
  const { emit } = collect()
  await assert.rejects(
    run(generate("bridge-error-no-status"), emit, new AbortController().signal, accountA),
    (error) =>
      error instanceof Error &&
      !APICallError.isInstance(error) &&
      error.name === "Error" &&
      error.message === "no status in this failure",
  )
})

test("run() rejects invalid JSON from the bridge", async () => {
  const { emit } = collect()
  await assert.rejects(run(generate("invalid-json"), emit, new AbortController().signal, accountA), (error) =>
    /Invalid response from the Mistral Vibe bridge/.test(error.message),
  )
})

test("run() rejects events that fail the protocol schema, naming the failing field", async () => {
  const { emit } = collect()
  await assert.rejects(
    run(generate("schema-invalid"), emit, new AbortController().signal, accountA),
    (error) =>
      /Invalid response from the Mistral Vibe bridge/.test(error.message) &&
      /schema error at models\.0\./.test(error.message),
  )
})

test("run() rejects data emitted after the final event", async () => {
  const { emit } = collect()
  await assert.rejects(
    run(generate("data-after-terminal"), emit, new AbortController().signal, accountA),
    (error) => error.message === "Data after final Vibe response",
  )
})

test("run() rejects when the bridge exits without a final event", async () => {
  const { emit } = collect()
  await assert.rejects(run(generate("no-terminal"), emit, new AbortController().signal, accountA), (error) =>
    /stopped before completing/.test(error.message),
  )
})

test("run() rejects on a nonzero exit code", async () => {
  const { emit } = collect()
  await assert.rejects(run(generate("nonzero-exit"), emit, new AbortController().signal, accountA), (error) =>
    /stopped before completing/.test(error.message),
  )
})

test("run() rejects trailing bytes after the final event", async () => {
  const { emit } = collect()
  await assert.rejects(run(generate("trailing-bytes"), emit, new AbortController().signal, accountA), (error) =>
    /stopped before completing/.test(error.message),
  )
})

test("run() rejects an oversized protocol message", async () => {
  const { emit } = collect()
  await assert.rejects(run(generate("oversized"), emit, new AbortController().signal, accountA), (error) =>
    /oversized protocol message/.test(error.message),
  )
})

test("run() aborts a hanging bridge with the signal reason", async () => {
  const abort = new AbortController()
  abort.abort(new Error("user pressed escape"))
  await assert.rejects(
    run(generate("hang"), collect().emit, abort.signal, accountA),
    (error) => error.message === "user pressed escape",
  )
})

test("run() aborts mid-flight when the signal fires later", async () => {
  const abort = new AbortController()
  // Abort deterministically on the first streamed event instead of a timer:
  // mid-flight by construction, no load-sensitive wait.
  const events = []
  const emit = (event) => {
    events.push(event)
    abort.abort(new Error("cancelled mid-flight"))
  }
  await assert.rejects(
    run(generate("hang"), emit, abort.signal, accountA),
    (error) => error.message === "cancelled mid-flight",
  )
  assert.equal(events.length, 1, "the abort must fire after the first event, mid-flight")
})

// The request idle bound: a live-but-silent bridge worker settles no promise
// on its own (no data, no close, no abort) - OpenCode's session spinner hangs
// forever. The bound is reset by EVERY protocol event, so a healthy stream
// (even a slow one) is never touched; total silence kills the worker and
// rejects with the real cause so a retry starts fresh. Zero events means
// nothing streamed, so the rejection is a retryable APICallError 408 and
// OpenCode's own AI-SDK retry re-issues the request on a fresh worker; any
// emitted event means a partial stream, kept a plain non-retryable Error
// (a retry would duplicate the already-streamed content).
test("run() rejects a fully silent bridge with a retryable APICallError 408", async () => {
  const { _setRequestIdleTimeoutMs } = await import("../src/process.ts")
  _setRequestIdleTimeoutMs(150)
  try {
    const events = []
    await assert.rejects(
      run(generate("hang-silent"), (event) => events.push(event), new AbortController().signal, accountA),
      (error) =>
        APICallError.isInstance(error) &&
        error.statusCode === 408 &&
        error.isRetryable === true &&
        /produced no first token within 0\.15s/.test(error.message) &&
        error.message.includes("opencode-mistral-vibe-errors.log") &&
        !error.message.includes("last reported stage"),
    )
    assert.equal(events.length, 0, "the fully silent bridge emitted nothing before the idle bound fired")
  } finally {
    _setRequestIdleTimeoutMs(undefined)
  }
})

test("run() keeps a partial-stream idle failure a plain non-retryable Error (the zero-events guard)", async () => {
  const { _setRequestIdleTimeoutMs } = await import("../src/process.ts")
  _setRequestIdleTimeoutMs(150)
  try {
    const events = []
    await assert.rejects(
      run(generate("hang"), (event) => events.push(event), new AbortController().signal, accountA),
      (error) =>
        /stopped streaming for 0\.15s/.test(error.message) &&
        error.message.includes("opencode-mistral-vibe-errors.log") &&
        !APICallError.isInstance(error) &&
        error.isRetryable === undefined,
    )
    assert.ok(events.length >= 1, "the bridge's first (working...) event arrived before the silence")
  } finally {
    _setRequestIdleTimeoutMs(undefined)
  }
})

test("run() names the last bridge stage when the worker goes silent after sending the request", async () => {
  const { _setRequestIdleTimeoutMs } = await import("../src/process.ts")
  _setRequestIdleTimeoutMs(250)
  try {
    const events = []
    await assert.rejects(
      run(generate("stalled-after-send"), (event) => events.push(event), new AbortController().signal, accountA),
      (error) =>
        APICallError.isInstance(error) &&
        error.statusCode === 408 &&
        error.isRetryable === true &&
        /produced no first token within 0\.25s/.test(error.message) &&
        error.message.includes("the bridge last reported stage: sent"),
    )
    assert.equal(events.length, 0, "stage breadcrumbs are not protocol events: nothing streamed")
  } finally {
    _setRequestIdleTimeoutMs(undefined)
  }
})

test("bridge.py reports the startup stages the idle-bound error can name", () => {
  const source = _readFileSync(fileURLToPath(new URL("../src/bridge.py", import.meta.url)), "utf8")
  for (const stage of ["start", "ready", "credentials", "sent"])
    assert.ok(source.includes(`phase("${stage}")`), `bridge.py must report the ${stage} stage`)
})

test("run() keeps a slow but live stream alive: the idle bound resets on every event", async () => {
  const { _setRequestIdleTimeoutMs } = await import("../src/process.ts")
  _setRequestIdleTimeoutMs(150)
  try {
    const events = []
    await run(generate("slow-stream"), (event) => events.push(event), new AbortController().signal, accountA)
    assert.ok(events.length >= 3, "every streamed event arrived despite the gaps under the idle bound")
  } finally {
    _setRequestIdleTimeoutMs(undefined)
  }
})

test("the default request idle bound is 300s (TTFT + credential-resolution headroom)", () => {
  // Source-level pin (the established pattern, like the reuse-flow pin below
  // and unit.config.test.mjs's no-env pin): the bridge emits nothing between
  // request receipt and the first streamed chunk, so the TS idle bound also
  // covers TTFT and must leave slow-but-healthy first tokens room. Mid-stream
  // silence is bounded by the runtime itself (STREAM_IDLE_TIMEOUT_S in
  // bridge.py), not here.
  const source = _readFileSync(fileURLToPath(new URL("../src/process.ts", import.meta.url)), "utf8")
  assert.ok(
    source.includes("const REQUEST_IDLE_TIMEOUT_MS = 300_000"),
    "the request idle bound must default to 300_000 (300s) for TTFT headroom",
  )
})

test("run() rejects when the Python executable cannot start", async () => {
  configure({ config: resolveConfig({ python: "Z:\\definitely\\not\\an\\executable.exe" }) })
  try {
    await assert.rejects(
      run(generate(), collect().emit, new AbortController().signal, accountA),
      (error) => /Cannot start the Mistral Vibe Python environment/.test(error.message) && /ENOENT/.test(error.message),
    )
  } finally {
    baseline()
  }
})

test("a prewarmed worker is reused by the next generate request", async () => {
  // A per-test warm file: the read below must observe THIS test's standby,
  // never stale content from an earlier test's standby.
  const warmPidFile = join(tempDirs[tempDirs.length - 1], "warm.pid")
  process.env.FAKE_BRIDGE_WARM_PID_FILE = warmPidFile
  try {
    const first = collect()
    await run(generate(), first.emit, new AbortController().signal, accountA)
    const coldPid = readPid()
    // The standby worker spawned for the next request registers its pid.
    const warmPid = await waitForWarmPid(warmPidFile)
    assert.ok(warmPid, "prewarm worker must register its pid")
    assert.notEqual(warmPid, coldPid)

    const second = collect()
    await run(generate(), second.emit, new AbortController().signal, accountA)
    assert.equal(readPid(), warmPid, "second request must reuse the warm worker")

    const third = collect()
    await run(generate(), third.emit, new AbortController().signal, accountA)
    assert.notEqual(readPid(), warmPid, "third request takes the next warm worker")
  } finally {
    process.env.FAKE_BRIDGE_WARM_PID_FILE = warmFileDefault
  }
})

test("run() settles on an abort while the interpreter is still resolving (no child spawned)", async () => {
  // The connect-startup hardening: the interpreter resolution is the ONE
  // await before any child exists, and probeVersion has no timeout of its
  // own - a stalled probe is exactly the window where an abort used to go
  // unnoticed, because the old shape checked the signal only AFTER the await
  // settled (a stalled resolution hung the run with no rejection at all).
  // The stall is deterministic: a sitecustomize module on PYTHONPATH makes
  // the probe's interpreter loop until a marker file disappears, so the
  // abort below lands while resolvePython() is still pending and no child
  // was ever spawned.
  const dir = tempDirs[tempDirs.length - 1]
  const exeName = process.platform === "win32" ? "python.exe" : "python"
  const launcher = join(dir, process.platform === "win32" ? "vibe.exe" : "vibe")
  writeFileSync(launcher, "")
  chmodSync(launcher, 0o755)
  copyFileSync(vibePython(), join(dir, exeName))
  chmodSync(join(dir, exeName), 0o755)
  // The uv tool interpreter is a venv launcher: without its pyvenv.cfg (which
  // lives at the tool root, two levels up from the exe) the copy cannot find
  // its stdlib and exits instantly - copy the config alongside so the copy
  // is a working interpreter for the version probe. A bare interpreter has
  // no pyvenv.cfg and needs none.
  try {
    copyFileSync(join(dirname(dirname(vibePython())), "pyvenv.cfg"), join(dir, "pyvenv.cfg"))
  } catch {
    // no venv config: the interpreter is relocatable as-is
  }
  mkdirSync(join(dir, "stall-site"))
  writeFileSync(
    join(dir, "stall-site", "sitecustomize.py"),
    "import os, time\nwhile os.path.exists(os.environ['VIBE_TEST_STALL_MARKER']):\n    time.sleep(0.05)\n",
  )
  const marker = join(dir, "stall.marker")
  writeFileSync(marker, "")
  const { configure: configureRuntime } = await import("../src/runtime.ts")
  configureRuntime({ base: join(dir, "runtime") })
  configure({ config: resolveConfig({ vibePath: launcher }) })
  const previousPath = process.env.PYTHONPATH
  const previousMarker = process.env.VIBE_TEST_STALL_MARKER
  process.env.PYTHONPATH = join(dir, "stall-site")
  process.env.VIBE_TEST_STALL_MARKER = marker
  const controller = new AbortController()
  const reason = new Error("aborted while resolving")
  try {
    const settled = run({ type: "probe" }, collect().emit, controller.signal, accountA)
    // Let the run reach the stalled probe (interpreter startup + the
    // sitecustomize loop), then abort with no child in existence.
    await new Promise((resolve) => setTimeout(resolve, 1000))
    controller.abort(reason)
    const outcome = await Promise.race([
      settled.then(
        () => "resolved",
        () => "rejected",
      ),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 5000)),
    ])
    assert.notStrictEqual(
      outcome,
      "timeout",
      "an aborted run must settle even while the interpreter resolution is stalled and no child exists",
    )
    await assert.rejects(settled, (error) => error === reason, "the run rejects with the signal's REAL abort reason")
  } finally {
    // Release the stalled probe, then wait for its interpreter to exit: on
    // Windows the running copy in the temp dir is locked (its image), and the
    // shared afterEach would fail removing the temp dir otherwise. rmTree's
    // bounded EBUSY/EPERM retry removes it only once the interpreter exits.
    rmSync(marker, { force: true })
    await rmTree(join(dir, exeName))
    if (previousPath === undefined) delete process.env.PYTHONPATH
    else process.env.PYTHONPATH = previousPath
    if (previousMarker === undefined) delete process.env.VIBE_TEST_STALL_MARKER
    else process.env.VIBE_TEST_STALL_MARKER = previousMarker
    baseline()
    configureRuntime({ base: undefined })
  }
})

test("the warm-worker reuse swaps its stdout listener flow-safely (pause before detach)", () => {
  // The data-loss hazard - a stdout left flowing with no data listener
  // between the reuse detach and run()'s re-attach - cannot be constructed
  // through the public surface: the warm child emits NOTHING before a
  // request (the prewarm dropper exists for strays) and the detach ->
  // re-attach window is same-task with no awaits in between, so no chunk
  // can land inside it. The guard is therefore the repo's established
  // source-level pattern (like the no-request-dumping and the
  // no-hardcoded-ids pins): the reuse branch must PAUSE the stdout BEFORE
  // detaching the data listener, so the handover happens in paused mode -
  // bytes buffer; run()'s data listener resumes the flow (verified: node
  // delivers the buffered bytes) - instead of leaving correctness to
  // node's implicit listener-removal semantics.
  const source = _readFileSync(fileURLToPath(new URL("../src/process.ts", import.meta.url)), "utf8")
  const detach = source.indexOf('child.stdout.removeAllListeners("data")')
  assert.ok(detach > 0, "the reuse branch detaches the warm worker's old data listener")
  const pause = source.indexOf("child.stdout.pause()")
  assert.ok(pause > 0, "the reuse branch pauses the stdout before detaching")
  assert.ok(pause < detach, "the pause precedes the detach: the handover happens in paused mode")
})

test("changing the environment discards the warm worker", async () => {
  const previous = process.env.VIBE_TEST_ENV_MARKER
  process.env.VIBE_TEST_ENV_MARKER = "one"
  try {
    const one = collect()
    await run(generate(), one.emit, new AbortController().signal, accountA)
    const pidOne = readPid()

    process.env.VIBE_TEST_ENV_MARKER = "two"
    const two = collect()
    await run(generate(), two.emit, new AbortController().signal, accountA)
    assert.notEqual(readPid(), pidOne, "env change must prevent warm reuse")
  } finally {
    // Restore even when an assertion fails: the leftover marker would change
    // environment() for every later test in this file.
    if (previous === undefined) delete process.env.VIBE_TEST_ENV_MARKER
    else process.env.VIBE_TEST_ENV_MARKER = previous
  }
})

test("environment(account) reflects a changed environment", () => {
  const before = environment(accountA)
  const previous = process.env.VIBE_TEST_ENV_MARKER
  process.env.VIBE_TEST_ENV_MARKER = "changed"
  try {
    assert.notEqual(environment(accountA), before)
  } finally {
    if (previous === undefined) delete process.env.VIBE_TEST_ENV_MARKER
    else process.env.VIBE_TEST_ENV_MARKER = previous
  }
})

test("python() prefers the python option", async () => {
  assert.equal(await python(), vibePython())
})

test("python() resolves a sibling interpreter next to the vibe launcher", async () => {
  const dir = tempDirs[tempDirs.length - 1]
  const launcher = join(dir, "vibe")
  writeFileSync(launcher, "")
  configure({ config: resolveConfig({ vibePath: launcher }) })
  writeFileSync(join(dir, "python.exe"), "")
  try {
    // python() resolves the launcher through the native async realpath, which
    // expands 8.3 short path components (GitHub runners expose TMP as
    // C:\Users\RUNNER~1). The expectation must use the exact same resolver.
    const realDir = dirname(await realpath(launcher))
    assert.equal(await python(), join(realDir, "python.exe"))
  } finally {
    baseline()
  }
})

test("python() falls back to the interpreter in the shebang", async () => {
  const dir = tempDirs[tempDirs.length - 1]
  const launcher = join(dir, "vibe")
  writeFileSync(launcher, "#!/custom/python\n")
  configure({ config: resolveConfig({ vibePath: launcher }) })
  try {
    assert.equal(await python(), "/custom/python")
  } finally {
    baseline()
  }
})

test("python() tolerates a CRLF shebang line", async () => {
  const dir = tempDirs[tempDirs.length - 1]
  const launcher = join(dir, "vibe")
  // Windows tooling can write launchers with CRLF endings; the trailing \r
  // must not become part of the interpreter path (spawn would fail ENOENT).
  writeFileSync(launcher, "#!/custom/python\r\n")
  configure({ config: resolveConfig({ vibePath: launcher }) })
  try {
    assert.equal(await python(), "/custom/python")
  } finally {
    baseline()
  }
})

test("python() throws when no Vibe installation can be found", async () => {
  const previousPath = process.env.PATH
  // Discovery reads os.homedir(), which follows USERPROFILE on Windows and
  // HOME everywhere else - override BOTH so the isolation holds on any
  // platform (the old USERPROFILE-only override was Windows-only).
  const previousProfile = process.env.USERPROFILE
  const previousHome = process.env.HOME
  configure({ config: resolveConfig({}) })
  process.env.PATH = join(tempDirs[tempDirs.length - 1], "empty")
  mkdirSync(process.env.PATH, { recursive: true })
  const emptyHome = join(tempDirs[tempDirs.length - 1], "home")
  mkdirSync(emptyHome, { recursive: true })
  process.env.USERPROFILE = emptyHome
  process.env.HOME = emptyHome
  try {
    await assert.rejects(python(), (error) => /Python environment was not found/.test(error.message))
  } finally {
    baseline()
    process.env.PATH = previousPath
    process.env.USERPROFILE = previousProfile
    process.env.HOME = previousHome
  }
})

// --- prewarm pool (multi-account T3) ---

test("the prewarm pool keeps one worker per account with no cross-account reuse", async () => {
  const request = (pidFile) => ({ type: "generate", scenario: "stream", pidFile, messages: [], tools: [] })
  const pidOf = (path) => parseInt(writeRead(path), 10)
  const dir = tempDirs[tempDirs.length - 1]
  // One warm file per test, observed through waitForWarmPid: a one-shot read
  // raced the standby's boot and compared stale content (the CI flake).
  const warmPidFile = join(dir, "warm.pid")
  process.env.FAKE_BRIDGE_WARM_PID_FILE = warmPidFile
  try {
    // First run per account: cold spawn + that account's standby registers.
    await run(request(join(dir, "a1.pid")), collect().emit, new AbortController().signal, accountA)
    const standbyA = await waitForWarmPid(warmPidFile)
    await run(request(join(dir, "b1.pid")), collect().emit, new AbortController().signal, accountB)
    // Both accounts share this file; wait for the pid that is NOT A's standby.
    const standbyB = await waitForWarmPid(warmPidFile, standbyA)
    assert.notEqual(standbyA, standbyB, "each account gets its own standby worker")

    // Second run per account: must REUSE that account's own standby - not the
    // other account's, and not a fresh cold spawn.
    await run(request(join(dir, "a2.pid")), collect().emit, new AbortController().signal, accountA)
    assert.equal(pidOf(join(dir, "a2.pid")), standbyA, "account A reuses ITS standby")
    await run(request(join(dir, "b2.pid")), collect().emit, new AbortController().signal, accountB)
    assert.equal(pidOf(join(dir, "b2.pid")), standbyB, "account B reuses ITS standby")
  } finally {
    process.env.FAKE_BRIDGE_WARM_PID_FILE = warmFileDefault
  }
})

test("run() appends the wall-clock safe-again hint to a 429 carrying retry-after headers", async () => {
  const { emit } = collect()
  await assert.rejects(
    run(generate("bridge-error-headers"), emit, new AbortController().signal, accountA),
    (error) =>
      APICallError.isInstance(error) &&
      error.statusCode === 429 &&
      // retry-after-ms 5000 wins over retry-after: the hint names WHEN the
      // account is safe again in local wall-clock time plus the raw delay -
      // informational only; OpenCode's schedule reads the responseHeaders.
      /safe to use again around \d{2}:\d{2} \(retry-after 5s\)/.test(error.message),
  )
})

test("run() adds no hint to a 429 without a usable retry-after header", async () => {
  const { emit } = collect()
  await assert.rejects(
    run(generate("bridge-error-no-retry-after"), emit, new AbortController().signal, accountA),
    (error) =>
      APICallError.isInstance(error) &&
      error.statusCode === 429 &&
      !error.message.includes("safe to use again") &&
      !error.message.includes("retry-after"),
  )
})
