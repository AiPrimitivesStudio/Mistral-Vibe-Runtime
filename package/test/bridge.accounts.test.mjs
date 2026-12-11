import assert from "node:assert/strict"
import { test } from "node:test"
import { copyFileSync, mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { homedir, tmpdir } from "node:os"
import { environment } from "../src/process.ts"
import { runBridge } from "./helpers.mjs"

// Multi-account e2e against the REAL bridge and REAL runtime (free: catalog
// probes and a no-credential generate never reach a completion, so no Vibe
// spend). This automates the premise verification (plan-multi-account.md):
// a redirected credential store ISOLATES, self-identifies, and a credential
// placed there fully authenticates - the per-account contract of
// VIBE_FILE_KEYRING_PATH end to end.

const bridgeEnv = (account) => JSON.parse(environment(account))

const namedAccount = (credentials) => ({
  name: "E2E Account",
  id: "mistral-vibe-e2e-account",
  // The full all-named Account shape: the namespace the account's models
  // serve under inside the one provider, and the account's OWN credential
  // store. The bridge itself is raw-id level (it never sees a namespace),
  // but the literal stays honest against config.ts's Account.
  namespace: "e2e-account",
  credentials,
})

test("a redirected empty store isolates the account (real bridge)", async () => {
  const fresh = join(tmpdir(), `vibe-e2e-empty-${process.pid}`)
  mkdirSync(fresh, { recursive: true })
  try {
    const env = bridgeEnv(namedAccount(join(fresh, "file_keyring.json")))
    const { events } = await runBridge({ type: "probe" }, { env, timeoutMs: 120_000 })
    const catalog = events.find((event) => event.type === "catalog")
    assert.ok(catalog, "the probe must emit a catalog even without a credential")
    const authenticated = catalog.models.filter((model) => model.authenticated).length
    assert.equal(
      authenticated,
      0,
      `an empty redirected store must not see any other store's login (got ${authenticated}/${catalog.models.length})`,
    )
  } finally {
    rmSync(fresh, { recursive: true, force: true })
  }
})

test("a generate against the empty store names THE account's store in the real error", async () => {
  const fresh = join(tmpdir(), `vibe-e2e-named-${process.pid}`)
  mkdirSync(fresh, { recursive: true })
  try {
    const account = namedAccount(join(fresh, "file_keyring.json"))
    const env = { ...JSON.parse(environment(account)) }
    // The model must exist in THIS store's (unauthenticated local) catalog -
    // the bridge checks the model before resolving credentials.
    const probe = await runBridge({ type: "probe" }, { env, timeoutMs: 120_000 })
    const model = probe.events.find((event) => event.type === "catalog")?.models[0]?.id
    assert.ok(model, "the fallback catalog must offer at least one model")
    const { events } = await runBridge(
      {
        type: "generate",
        model,
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: [],
        maxTokens: 1,
      },
      { env, timeoutMs: 120_000 },
    )
    const error = events.find((event) => event.type === "error")
    assert.ok(error, "without a credential the bridge must emit a real error, never a masked one")
    assert.ok(
      error.message.includes(account.credentials),
      `the error must name THIS account's store so the failed account self-identifies, got: ${error.message}`,
    )
  } finally {
    rmSync(fresh, { recursive: true, force: true })
  }
})

test("a credential placed in the redirected store fully authenticates (per-store selection)", async () => {
  const fresh = join(tmpdir(), `vibe-e2e-copy-${process.pid}`)
  mkdirSync(fresh, { recursive: true })
  // homedir(), never process.env.USERPROFILE: that variable only exists on
  // Windows, and its absence collapsed this to a relative ".vibe/..." path
  // (ENOENT) on the Linux e2e runner.
  const original = join(homedir(), ".vibe", "file_keyring.json")
  const store = join(fresh, "file_keyring.json")
  let ran = false
  try {
    copyFileSync(original, store)
    const env = bridgeEnv(namedAccount(store))
    const { events } = await runBridge({ type: "probe" }, { env, timeoutMs: 120_000 })
    const catalog = events.find((event) => event.type === "catalog")
    assert.ok(catalog, "the probe must emit a catalog")
    assert.equal(catalog.source, "remote", "a valid credential in the redirected store must fetch the REMOTE catalog")
    const authenticated = catalog.models.filter((model) => model.authenticated).length
    assert.ok(
      authenticated > 0,
      `the redirected store's credential must authenticate (got ${authenticated}/${catalog.models.length})`,
    )
    ran = true
  } finally {
    rmSync(fresh, { recursive: true, force: true })
  }
  assert.ok(ran)
})

test("an account's real budget resolves with finite figures (real bridge)", async () => {
  // A budget request never completes a model call, so this costs zero Vibe
  // spend; it proves the bridge serves the account's own billing figures.
  // Every bridge now runs on an account's OWN store (there is no default
  // store env), so the account's store here is a COPY of the existing
  // credential - the original stays the vibe CLI's estate.
  const fresh = join(tmpdir(), `vibe-e2e-budget-ok-${process.pid}`)
  mkdirSync(fresh, { recursive: true })
  const original = join(homedir(), ".vibe", "file_keyring.json")
  const store = join(fresh, "file_keyring.json")
  let ran = false
  try {
    copyFileSync(original, store)
    const { events } = await runBridge({ type: "budget" }, { env: bridgeEnv(namedAccount(store)), timeoutMs: 120_000 })
    const budget = events.find((event) => event.type === "budget")
    assert.ok(budget, "the bridge must answer a budget request with a budget event")
    assert.ok(Number.isFinite(budget.usage_percentage), "usage_percentage must be a finite number")
    assert.ok(Number.isFinite(budget.initial_budget), "initial_budget must be a finite number")
    ran = true
  } finally {
    rmSync(fresh, { recursive: true, force: true })
  }
  assert.ok(ran)
})

test("a budget request against an empty redirected store names THE account's store", async () => {
  const fresh = join(tmpdir(), `vibe-e2e-budget-${process.pid}`)
  mkdirSync(fresh, { recursive: true })
  try {
    const store = join(fresh, "file_keyring.json")
    const env = bridgeEnv(namedAccount(store))
    const { events } = await runBridge({ type: "budget" }, { env, timeoutMs: 120_000 })
    const error = events.find((event) => event.type === "error")
    assert.ok(error, "without a credential the budget request must emit a real error, never a masked one")
    assert.ok(
      error.message.includes(store),
      `the budget error must name THIS account's store so the failed account self-identifies, got: ${error.message}`,
    )
  } finally {
    rmSync(fresh, { recursive: true, force: true })
  }
})
