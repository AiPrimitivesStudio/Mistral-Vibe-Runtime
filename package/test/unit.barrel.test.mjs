import assert from "node:assert/strict"
import { test } from "node:test"

// The barrel is the runtime library's public surface summary: every
// per-module subpath export re-exported from one root, with the two
// colliding `configure` seams disambiguated (configureProcess from
// process.ts, configureRuntime from runtime.ts - a star re-export would
// leave the ambiguous name silently unimportable). This pins the surface's
// existence and shape; each module's deep behavior is covered by its own
// moved suite, and the subpaths stay the primary import surface.

const barrel = await import("../src/index.ts")

test("the barrel re-exports every module's public surface", () => {
  for (const name of [
    // config
    "PluginConfig",
    "AUTO_NAMESPACE",
    "accountSlug",
    "validateNewAccountName",
    "namespacedModelId",
    "parseModelRef",
    "resolveConfig",
    // auto
    "autoState",
    "resetAutoState",
    "recordBudget",
    "recordBudgetError",
    "noteRateLimit",
    "noteUsageLimited",
    "clearUsageLimited",
    "budgetShowsHeadroom",
    "selectAccount",
    "createAutoRouter",
    "BUDGET_TTL_MS",
    "USAGE_LIMIT_PROBE_MS",
    "IDLE_REEVALUATE_MS",
    "FORCED_REEVALUATE_MS",
    // cache
    "observeCacheHit",
    "resetCacheObservation",
    // efforts
    "offered",
    "effective",
    // protocol
    "Catalog",
    "Event",
    // accounts
    "originalStorePath",
    "oidcLoginDriver",
    "onboardLogin",
    "copyOriginalStoreOnce",
    // runtime (its configure seam disambiguated)
    "REQUIRED_VIBE_VERSION",
    "runtimeBase",
    "isCompatible",
    "managedRuntime",
    "resolveRuntimePython",
    "probeVersion",
    "installRuntime",
    "configureRuntime",
    // process (its configure seam disambiguated)
    "python",
    "environment",
    "shutdown",
    "resolvePython",
    "ensureRuntime",
    "vibeLoginHint",
    "run",
    "configureProcess",
  ]) {
    assert.ok(name in barrel, `the barrel must re-export ${name}`)
  }
})

test("the colliding configure seams are disambiguated, never ambiguous", () => {
  assert.equal("configure" in barrel, false, "the ambiguous name must not be exported under its bare form")
  assert.notEqual(barrel.configureProcess, barrel.configureRuntime, "the two seams are distinct functions")
})
