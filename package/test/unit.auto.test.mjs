import assert from "node:assert/strict"
import { test, beforeEach } from "node:test"
import {
  _setBudgetFetcher,
  autoState,
  BUDGET_TTL_MS,
  createAutoRouter,
  DEFAULT_COOLDOWN_MS,
  MAX_COOLDOWN_MS,
  MIN_COOLDOWN_MS,
  MISSING_MODEL_REFRESH_COOLDOWN_MS,
  noteBudgetExhausted,
  noteRateLimit,
  RATE_LIMIT_WINDOW_MS,
  recordBudget,
  recordBudgetError,
  resetAutoState,
  selectAccount,
} from "../src/auto.ts"

// The auto provider's selection policy table (plan-auto-provider.md): ranking
// by remaining budget with 429 cooldowns, the never-masked no-model error, the
// budget cadence (first-use await, then non-blocking lazy refresh) and the
// refresh-on-missing-model retry with its 60s rate limit. Everything runs
// offline and deterministically: clocks are injected, fetches are deferred.

beforeEach(() => resetAutoState())

const account = (id, main = false) => ({ id, main })

const input = (over = {}) => ({
  id: "mistral-vibe",
  main: false,
  index: 0,
  hasModel: true,
  budgetRemaining: undefined,
  cooldownUntil: 0,
  rateLimitCount: 0,
  ...over,
})

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

async function withWarnings(run) {
  const warnings = []
  const original = console.warn
  console.warn = (...parts) => warnings.push(parts.map(String).join(" "))
  try {
    return await run(warnings)
  } finally {
    console.warn = original
  }
}

const baseNow = 1_000_000

// --- the pure selection policy ---

test("selectAccount filters out accounts that do not offer the model", () => {
  const chosen = selectAccount(
    [
      input({ id: "mistral-vibe", index: 0, hasModel: true, budgetRemaining: 10 }),
      input({ id: "mistral-vibe-alpha", index: 1, hasModel: false, budgetRemaining: 999 }),
    ],
    "kimi-k2",
    1000,
  )
  assert.equal(chosen.id, "mistral-vibe", "a bigger budget must not beat a missing model")
})

test("selectAccount ranks by remaining budget, undefined budget last", () => {
  const chosen = selectAccount(
    [
      input({ id: "a", index: 0, budgetRemaining: undefined }),
      input({ id: "b", index: 1, budgetRemaining: 0 }),
      input({ id: "c", index: 2, budgetRemaining: 100 }),
    ],
    "m",
    1000,
  )
  assert.equal(chosen.id, "c")
  const unknownVsExhausted = selectAccount(
    [input({ id: "a", index: 0, budgetRemaining: undefined }), input({ id: "b", index: 1, budgetRemaining: 0 })],
    "m",
    1000,
  )
  assert.equal(unknownVsExhausted.id, "b", "an unknown budget ranks below an exhausted one")
})

test("a zero budget stays eligible so a real 402 surfaces unmasked", () => {
  const chosen = selectAccount([input({ id: "a", budgetRemaining: 0 })], "m", 1000)
  assert.equal(chosen.id, "a")
})

test("selectAccount breaks budget ties by recent 429 count (fewer wins)", () => {
  const chosen = selectAccount(
    [
      input({ id: "a", index: 0, budgetRemaining: 100, rateLimitCount: 2 }),
      input({ id: "b", index: 1, budgetRemaining: 100, rateLimitCount: 0 }),
    ],
    "m",
    1000,
  )
  assert.equal(chosen.id, "b")
})

test("selectAccount breaks full ties main first, then by config order", () => {
  const mainWins = selectAccount([input({ id: "a", index: 0 }), input({ id: "b", index: 1, main: true })], "m", 1000)
  assert.equal(mainWins.id, "b")
  const orderWins = selectAccount([input({ id: "a", index: 0 }), input({ id: "b", index: 1 })], "m", 1000)
  assert.equal(orderWins.id, "a")
})

test("selectAccount falls back to the soonest cooldown when every candidate is cooling", () => {
  const chosen = selectAccount(
    [
      input({ id: "a", index: 0, cooldownUntil: 5000, budgetRemaining: 999 }),
      input({ id: "b", index: 1, cooldownUntil: 2000, budgetRemaining: 1 }),
    ],
    "m",
    1000,
  )
  assert.equal(chosen.id, "b", "never refuse: the soonest cooldown serves")
})

test("the cooldown fallback keeps the main-first and index tie-breaks", () => {
  const same = (over) => input({ cooldownUntil: 2000, ...over })
  const mainWins = selectAccount([same({ id: "a", index: 0 }), same({ id: "b", index: 1, main: true })], "m", 1000)
  assert.equal(mainWins.id, "b")
  const orderWins = selectAccount([same({ id: "a", index: 0 }), same({ id: "b", index: 1 })], "m", 1000)
  assert.equal(orderWins.id, "a")
})

test("viable means cooldownUntil <= now (lazy expiry, no timers)", () => {
  const atBoundary = selectAccount(
    [
      input({ id: "a", index: 0, cooldownUntil: 1000, budgetRemaining: 999 }),
      input({ id: "b", index: 1, cooldownUntil: 1001 }),
    ],
    "m",
    1000,
  )
  assert.equal(atBoundary.id, "a", "a cooldown that just expired (== now) no longer protects the other account")
  const cooling = selectAccount(
    [
      input({ id: "a", index: 0, cooldownUntil: 1000, budgetRemaining: 999 }),
      input({ id: "b", index: 1, cooldownUntil: 1001 }),
    ],
    "m",
    1000,
  )
  assert.equal(cooling.id, "a")
})

test("selectAccount throws the no-model error naming the model, the auto route and every configured account", () => {
  assert.throws(
    () =>
      selectAccount(
        [
          input({ id: "mistral-vibe", index: 0, hasModel: false }),
          input({ id: "mistral-vibe-alpha", index: 1, hasModel: false }),
        ],
        "kimi-k2",
        1000,
      ),
    (error) =>
      error.message ===
      'No configured Mistral Vibe account offers model "kimi-k2" for the auto route (mistral-vibe/auto/kimi-k2). Configured accounts: mistral-vibe, mistral-vibe-alpha.',
  )
})

// --- the per-account state store ---

test("the per-account store exposes exactly the fields the plan lists", () => {
  recordBudget("a", { remaining: 5 }, 1000)
  recordBudgetError("a", new Error("HTTP 403"), 1001)
  noteRateLimit("a", undefined, 1002)
  const state = autoState("a")
  assert.deepEqual(Object.keys(state).sort(), [
    "budget",
    "budgetError",
    "budgetFailures",
    "cooldownUntil",
    "rateLimitCount",
    "rateLimitWindowStart",
  ])
  assert.deepEqual(state.budget, { remaining: 5, fetchedAt: 1000 }, "a failure keeps the last good budget")
  assert.deepEqual(state.budgetError, { message: "HTTP 403", at: 1001 })
  assert.equal(state.budgetFailures, 1)
  assert.equal(state.cooldownUntil, 1002 + DEFAULT_COOLDOWN_MS)
  assert.equal(state.rateLimitCount, 1)
  assert.equal(state.rateLimitWindowStart, 1002)
})

test("an unread account reads as the empty state", () => {
  const state = autoState("never-touched")
  assert.equal(state.budget, undefined)
  assert.equal(state.budgetError, undefined)
  assert.equal(state.budgetFailures, 0)
  assert.equal(state.cooldownUntil, 0)
  assert.equal(state.rateLimitCount, 0)
  assert.equal(state.rateLimitWindowStart, 0)
})

test("recordBudget stamps fetchedAt and optional resetAt/currency; a later success clears a stale budgetError", () => {
  recordBudgetError("a", new Error("HTTP 500"), 900)
  recordBudget("a", { remaining: 42, resetAt: 5000, currency: "EUR" }, 1000)
  const state = autoState("a")
  assert.deepEqual(state.budget, { remaining: 42, fetchedAt: 1000, resetAt: 5000, currency: "EUR" })
  assert.equal(state.budgetError, undefined, "the fresh fetch supersedes the stale error")
  assert.equal(state.budgetFailures, 1, "the failure count stays for diagnostics")
  recordBudget("a", { remaining: 7 }, 2000)
  assert.deepEqual(autoState("a").budget, { remaining: 7, fetchedAt: 2000 }, "omitted optionals stay absent")
})

test("recordBudgetError captures the real cause: message, status, failure count and a warning", async () => {
  await withWarnings(async (warnings) => {
    recordBudgetError("a", Object.assign(new Error("HTTP 403 Forbidden"), { statusCode: 403 }), 1000)
    assert.deepEqual(autoState("a").budgetError, { message: "HTTP 403 Forbidden", status: 403, at: 1000 })
    recordBudgetError("a", "boom-string", 1001)
    assert.deepEqual(autoState("a").budgetError, { message: "boom-string", at: 1001 })
    recordBudgetError("a", new Error("plain"), 1002)
    assert.deepEqual(autoState("a").budgetError, { message: "plain", at: 1002 })
    assert.equal(autoState("a").budgetFailures, 3)
    assert.equal(warnings.length, 3, "every failure is warned, never swallowed silently")
    assert.ok(warnings[0].includes("403") && warnings[0].includes("HTTP 403 Forbidden"), warnings[0])
    assert.ok(warnings[1].includes("boom-string"), warnings[1])
  })
})

// --- 429 cooldowns and the rolling window ---

test("noteRateLimit clamps the cooldown into [1s, 15min]", () => {
  noteRateLimit("a", { "retry-after-ms": "100" }, 1000)
  assert.equal(autoState("a").cooldownUntil, 1000 + MIN_COOLDOWN_MS)
  noteRateLimit("b", { "retry-after-ms": String(MAX_COOLDOWN_MS * 100) }, 1000)
  assert.equal(autoState("b").cooldownUntil, 1000 + MAX_COOLDOWN_MS)
})

test("noteRateLimit honors retry-after seconds and the 60s default", () => {
  noteRateLimit("a", { "retry-after": "2" }, 1000)
  assert.equal(autoState("a").cooldownUntil, 3000)
  noteRateLimit("b", undefined, 1000)
  assert.equal(autoState("b").cooldownUntil, 1000 + DEFAULT_COOLDOWN_MS)
  noteRateLimit("c", { "retry-after": "Wed, 21 Oct 2015 07:28:00 GMT" }, 1000)
  assert.equal(
    autoState("c").cooldownUntil,
    1000 + DEFAULT_COOLDOWN_MS,
    "an HTTP-date retry-after falls back to the default",
  )
})

test("noteRateLimit counts 429s in a rolling 10-minute window", () => {
  noteRateLimit("a", undefined, 0)
  assert.equal(autoState("a").rateLimitCount, 1)
  noteRateLimit("a", undefined, RATE_LIMIT_WINDOW_MS / 2)
  assert.equal(autoState("a").rateLimitCount, 2)
  assert.equal(autoState("a").rateLimitWindowStart, 0, "the window is still the same one")
  noteRateLimit("a", undefined, RATE_LIMIT_WINDOW_MS)
  assert.equal(autoState("a").rateLimitCount, 1, "the window restarts after 10 minutes")
  assert.equal(autoState("a").rateLimitWindowStart, RATE_LIMIT_WINDOW_MS)
})

// --- 402 budget exhaustion ---

test("noteBudgetExhausted overwrites a stale snapshot with remaining 0 and clears the error", () => {
  recordBudget("a", { remaining: 500 }, 100)
  recordBudgetError("a", new Error("HTTP 403 Forbidden"), 200)
  noteBudgetExhausted("a", 300)
  const state = autoState("a")
  assert.deepEqual(state.budget, { remaining: 0, fetchedAt: 300 })
  assert.equal(state.budgetError, undefined, "a live 402 supersedes a stale fetch error")
  assert.equal(state.cooldownUntil, 0, "exhaustion is not a rate-limit cooldown")
})

test("selectAccount ranks an exhausted account below a funded one but never refuses it", () => {
  const chosen = selectAccount(
    [input({ id: "exhausted", index: 0, budgetRemaining: 0 }), input({ id: "funded", index: 1, budgetRemaining: 5 })],
    "m",
    1000,
  )
  assert.equal(chosen.id, "funded", "the funded account wins")
  const only = selectAccount([input({ id: "exhausted", index: 0, budgetRemaining: 0 })], "m", 1000)
  assert.equal(only.id, "exhausted", "never-mask: with only exhausted candidates the real 402 still surfaces")
})

test("a live 402 steers the next auto selection to a funded account", async () => {
  recordBudget("mistral-vibe", { remaining: 500 }, 0)
  recordBudget("mistral-vibe-alpha", { remaining: 10 }, 0)
  noteBudgetExhausted("mistral-vibe", 1000)
  const router = createAutoRouter({
    accounts: [account("mistral-vibe", true), account("mistral-vibe-alpha")],
    hasModel: () => true,
    fetchBudget: () => {
      throw new Error("must not fetch: both budgets are fresh")
    },
    now: () => 2000,
  })
  const chosen = await router.select("m")
  assert.equal(chosen.id, "mistral-vibe-alpha", "the account that just 402'd sorts lowest immediately")
})

test("resetAutoState wipes budgets, errors, failures, cooldowns, windows and in-flight fetches", async () => {
  recordBudget("a", { remaining: 5 }, 1000)
  recordBudgetError("a", new Error("HTTP 500"), 1000)
  noteRateLimit("a", undefined, 1000)
  resetAutoState()
  const state = autoState("a")
  assert.equal(state.budget, undefined)
  assert.equal(state.budgetError, undefined)
  assert.equal(state.budgetFailures, 0)
  assert.equal(state.cooldownUntil, 0)
  assert.equal(state.rateLimitCount, 0)
  assert.equal(state.rateLimitWindowStart, 0)

  // The wiped in-flight map must not dedupe across the reset.
  const d = deferred()
  const fetches = []
  const router = createAutoRouter({
    accounts: [account("mistral-vibe")],
    hasModel: () => true,
    fetchBudget: (acct) => {
      fetches.push(acct.id)
      return d.promise
    },
    now: () => 1000,
  })
  const first = router.select("m")
  resetAutoState()
  const second = router.select("m")
  d.resolve({ remaining: 3 })
  await Promise.allSettled([first, second])
  assert.deepEqual(fetches, ["mistral-vibe", "mistral-vibe"], "a reset drops the in-flight deduping too")
})

test("BUDGET_TTL_MS is the 5-minute lazy-refresh cadence", () => {
  assert.equal(BUDGET_TTL_MS, 300_000)
})

// --- the router: budget cadence ---

test("the first select awaits the budget fetches and ranks with them", async () => {
  const a = deferred()
  const b = deferred()
  const fetches = []
  const router = createAutoRouter({
    accounts: [account("mistral-vibe", true), account("mistral-vibe-alpha")],
    hasModel: () => true,
    fetchBudget: (acct) => {
      fetches.push(acct.id)
      return acct.id === "mistral-vibe" ? a.promise : b.promise
    },
    now: () => baseNow,
  })
  const pending = router.select("kimi-k2")
  assert.deepEqual(
    fetches.slice().sort(),
    ["mistral-vibe", "mistral-vibe-alpha"],
    "the first use fetches every account's budget",
  )
  a.resolve({ remaining: 10 })
  b.resolve({ remaining: 999 })
  const chosen = await pending
  assert.equal(chosen.id, "mistral-vibe-alpha", "the winner is only known once the awaited budgets land")
})

test("later selects never block on the budget refresh (lazy stale refresh)", async () => {
  recordBudget("mistral-vibe", { remaining: 100 }, 0)
  recordBudget("mistral-vibe-alpha", { remaining: 1 }, 0)
  const budgets = { "mistral-vibe": deferred(), "mistral-vibe-alpha": deferred() }
  const fetches = []
  const router = createAutoRouter({
    accounts: [account("mistral-vibe", true), account("mistral-vibe-alpha")],
    hasModel: () => true,
    fetchBudget: (acct) => {
      fetches.push(acct.id)
      return budgets[acct.id].promise
    },
    now: () => BUDGET_TTL_MS + 1, // both budgets are stale now
  })
  const pending = router.select("m")
  const chosen = await pending
  assert.equal(chosen.id, "mistral-vibe", "selection used the last good (stale) budgets without awaiting the refresh")
  budgets["mistral-vibe"].resolve({ remaining: 50 })
  budgets["mistral-vibe-alpha"].resolve({ remaining: 999 })
  await flush()
  assert.deepEqual(fetches, ["mistral-vibe", "mistral-vibe-alpha"], "the kicked-off refresh fetched both stale accounts")
  assert.equal(autoState("mistral-vibe").budget?.remaining, 50, "the kicked-off refresh landed for the next selection")
  assert.equal(autoState("mistral-vibe-alpha").budget?.remaining, 999)
  const next = await router.select("m")
  assert.equal(next.id, "mistral-vibe-alpha", "the refreshed budget wins for the next selection")
  assert.equal(fetches.length, 2, "the refreshed budgets are fresh, no further fetch happens")
})

test("concurrent selects dedupe the in-flight budget fetch per account", async () => {
  const d = deferred()
  const fetches = []
  const router = createAutoRouter({
    accounts: [account("mistral-vibe")],
    hasModel: () => true,
    fetchBudget: (acct) => {
      fetches.push(acct.id)
      return d.promise
    },
    now: () => baseNow,
  })
  const first = router.select("m")
  const second = router.select("m")
  d.resolve({ remaining: 5 })
  const [firstChosen, secondChosen] = await Promise.all([first, second])
  assert.deepEqual(fetches, ["mistral-vibe"], "two overlapping selects must fetch once")
  assert.equal(firstChosen.id, "mistral-vibe")
  assert.equal(secondChosen.id, "mistral-vibe")
})

test("a failed budget fetch is logged with its real cause and selection continues", async () => {
  await withWarnings(async (warnings) => {
    const router = createAutoRouter({
      accounts: [account("mistral-vibe", true), account("mistral-vibe-alpha")],
      hasModel: () => true,
      fetchBudget: (acct) =>
        acct.id === "mistral-vibe"
          ? Promise.reject(Object.assign(new Error("HTTP 403 Forbidden"), { statusCode: 403 }))
          : Promise.resolve({ remaining: 10 }),
      now: () => baseNow,
    })
    const chosen = await router.select("m")
    assert.equal(chosen.id, "mistral-vibe-alpha", "an unknown budget is the lowest priority, not a refusal")
    const state = autoState("mistral-vibe")
    assert.deepEqual(state.budgetError, { message: "HTTP 403 Forbidden", status: 403, at: baseNow })
    assert.equal(state.budgetFailures, 1)
    assert.ok(
      warnings.some((line) => line.includes("403") && line.includes("HTTP 403 Forbidden")),
      `the real cause must be observable, got: ${warnings.join(" | ")}`,
    )
  })
})

// --- the router: 429 cooldowns in selection ---

test("an account in a 429 cooldown is skipped while another is viable", async () => {
  recordBudget("mistral-vibe", { remaining: 1000 }, 0)
  recordBudget("mistral-vibe-alpha", { remaining: 10 }, 0)
  const router = createAutoRouter({
    accounts: [account("mistral-vibe", true), account("mistral-vibe-alpha")],
    hasModel: () => true,
    fetchBudget: () => {
      throw new Error("must not fetch: both budgets are fresh")
    },
    now: () => 1000,
  })
  noteRateLimit("mistral-vibe", undefined, 999)
  const chosen = await router.select("m")
  assert.equal(chosen.id, "mistral-vibe-alpha", "the cooling account is skipped despite the bigger budget")
})

test("when every account is cooling, the soonest cooldown still serves", async () => {
  recordBudget("mistral-vibe", { remaining: 1000 }, 0)
  recordBudget("mistral-vibe-alpha", { remaining: 10 }, 0)
  const router = createAutoRouter({
    accounts: [account("mistral-vibe", true), account("mistral-vibe-alpha")],
    hasModel: () => true,
    fetchBudget: () => Promise.resolve({ remaining: 1 }),
    now: () => 1000,
  })
  noteRateLimit("mistral-vibe", { "retry-after-ms": "1500" }, 500)
  noteRateLimit("mistral-vibe-alpha", { "retry-after-ms": String(MAX_COOLDOWN_MS * 100) }, 600)
  const chosen = await router.select("m")
  assert.equal(chosen.id, "mistral-vibe", "the soonest cooldown serves; a recurring real 429 surfaces unmasked")
})

test("a cooldown expires lazily: after it passes the account competes again", async () => {
  recordBudget("mistral-vibe", { remaining: 1000 }, 0)
  recordBudget("mistral-vibe-alpha", { remaining: 10 }, 0)
  let now = 1000
  const router = createAutoRouter({
    accounts: [account("mistral-vibe", true), account("mistral-vibe-alpha")],
    hasModel: () => true,
    fetchBudget: () => Promise.resolve({ remaining: 1 }),
    now: () => now,
  })
  noteRateLimit("mistral-vibe", undefined, 999)
  assert.equal((await router.select("m")).id, "mistral-vibe-alpha")
  now = 999 + DEFAULT_COOLDOWN_MS
  assert.equal((await router.select("m")).id, "mistral-vibe", "cooldownUntil <= now is viable again")
})

// --- the router: refresh-on-missing-model ---

test("the missing-model retry refreshes catalogs once and re-selects with the fresh catalog", async () => {
  let refreshed = 0
  let modelExists = false
  const router = createAutoRouter({
    accounts: [account("mistral-vibe", true), account("mistral-vibe-alpha")],
    hasModel: () => modelExists,
    fetchBudget: () => Promise.resolve({ remaining: 5 }),
    refreshCatalogs: async () => {
      refreshed += 1
      modelExists = true
    },
    now: () => baseNow,
  })
  const chosen = await router.select("kimi-k2")
  assert.equal(chosen.id, "mistral-vibe", "main first once the refreshed catalog offers the model")
  assert.equal(refreshed, 1, "exactly one refresh, one retry")
})

test("the missing-model retry surfaces the original unmasked error when the model exists nowhere", async () => {
  let refreshed = 0
  const router = createAutoRouter({
    accounts: [account("mistral-vibe", true), account("mistral-vibe-alpha")],
    hasModel: () => false,
    fetchBudget: () => Promise.resolve({ remaining: 5 }),
    refreshCatalogs: async () => {
      refreshed += 1
    },
    now: () => baseNow,
  })
  await assert.rejects(
    router.select("kimi-k2"),
    (error) =>
      error.message ===
      'No configured Mistral Vibe account offers model "kimi-k2" for the auto route (mistral-vibe/auto/kimi-k2). Configured accounts: mistral-vibe, mistral-vibe-alpha.',
  )
  assert.equal(refreshed, 1, "exactly one refresh before the error surfaces")
})

test("the missing-model refresh is rate-limited to one attempt per 60s", async () => {
  let refreshed = 0
  let now = baseNow
  const router = createAutoRouter({
    accounts: [account("mistral-vibe")],
    hasModel: () => false,
    fetchBudget: () => Promise.resolve({ remaining: 5 }),
    refreshCatalogs: async () => {
      refreshed += 1
    },
    now: () => now,
  })
  await assert.rejects(router.select("kimi-k2"))
  assert.equal(refreshed, 1)
  now = baseNow + MISSING_MODEL_REFRESH_COOLDOWN_MS - 1
  await assert.rejects(router.select("kimi-k2"))
  assert.equal(refreshed, 1, "inside the 60s window no refresh is attempted")
  now = baseNow + MISSING_MODEL_REFRESH_COOLDOWN_MS
  await assert.rejects(router.select("kimi-k2"))
  assert.equal(refreshed, 2, "the window reopens after 60s")
})

test("without a refreshCatalogs callback the no-model error surfaces immediately", async () => {
  const router = createAutoRouter({
    accounts: [account("mistral-vibe")],
    hasModel: () => false,
    fetchBudget: () => Promise.resolve({ remaining: 5 }),
    now: () => baseNow,
  })
  await assert.rejects(router.select("kimi-k2"), /No configured Mistral Vibe account offers model/)
})

// --- the module budget-fetcher seam ---

test("_setBudgetFetcher substitutes the module budget fetcher; undefined restores it", async () => {
  const fetches = []
  _setBudgetFetcher(async (acct) => {
    fetches.push(acct.id)
    return { remaining: 7 }
  })
  try {
    const router = createAutoRouter({
      accounts: [account("mistral-vibe", true), account("mistral-vibe-alpha")],
      hasModel: () => true,
      now: () => 1000,
    })
    const chosen = await router.select("m")
    assert.equal(chosen.id, "mistral-vibe", "equal budgets tie-break main first")
    assert.equal(autoState("mistral-vibe").budget?.remaining, 7)
    assert.deepEqual(fetches.slice().sort(), ["mistral-vibe", "mistral-vibe-alpha"])
  } finally {
    _setBudgetFetcher(undefined)
  }
  recordBudget("mistral-vibe", { remaining: 1 }, 1000)
  const stale = createAutoRouter({
    accounts: [account("mistral-vibe", true)],
    hasModel: () => true,
    now: () => 1000 + BUDGET_TTL_MS,
  })
  const chosen = await stale.select("m")
  assert.equal(chosen.id, "mistral-vibe", "selection continues without any fetcher wired")
  assert.equal(autoState("mistral-vibe").budget?.fetchedAt, 1000, "no fetcher: the stale budget is left untouched")
})
