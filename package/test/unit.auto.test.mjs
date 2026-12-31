import assert from "node:assert/strict"
import { test, beforeEach } from "node:test"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  _setBudgetFetcher,
  autoState,
  budgetShowsHeadroom,
  BUDGET_TTL_MS,
  clearUsageLimited,
  createAutoRouter,
  DEFAULT_COOLDOWN_MS,
  FORCED_REEVALUATE_MS,
  IDLE_REEVALUATE_MS,
  MAX_COOLDOWN_MS,
  MIN_COOLDOWN_MS,
  MISSING_MODEL_REFRESH_COOLDOWN_MS,
  noteRateLimit,
  noteUsageLimited,
  RATE_LIMIT_WINDOW_MS,
  recordBudget,
  recordBudgetError,
  resetAutoState,
  selectAccount,
  USAGE_LIMIT_PROBE_MS,
} from "../src/auto.ts"

// The auto provider's selection policy table (plan-auto-provider.md): ranking
// by remaining budget with 429 cooldowns, the never-masked no-model error, the
// budget cadence (first-use await, then non-blocking lazy refresh) and the
// refresh-on-missing-model retry with its 60s rate limit. Everything runs
// offline and deterministically: clocks are injected, fetches are deferred.

beforeEach(() => resetAutoState())

const account = (id) => ({ id })

const input = (over = {}) => ({
  id: "mistral-vibe",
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

test("selectAccount breaks full ties by CONFIG ORDER, in the budget path and the cooldown path", () => {
  // The budget path: all candidates viable, equal budgetRemaining and equal rateLimitCount.
  const budgetTie = selectAccount([input({ id: "b", index: 1 }), input({ id: "a", index: 0 })], "m", 1000)
  assert.equal(budgetTie.id, "a", "the account EARLIER in the configured accounts array wins the full tie")
  // The tie-break is the configured index, not the array position.
  const arrayOrder = selectAccount([input({ id: "a", index: 0 }), input({ id: "b", index: 1 })], "m", 1000)
  assert.equal(arrayOrder.id, "a")
  // The cooldown path: every candidate cooling, equal cooldownUntil (and equal budget/count).
  const cooling = (over) => input({ cooldownUntil: 2000, ...over })
  const cooldownTie = selectAccount([cooling({ id: "b", index: 1 }), cooling({ id: "a", index: 0 })], "m", 1000)
  assert.equal(cooldownTie.id, "a", "config order is also the cooldown comparator's final tie-break")
  const cooldownArrayOrder = selectAccount([cooling({ id: "a", index: 0 }), cooling({ id: "b", index: 1 })], "m", 1000)
  assert.equal(cooldownArrayOrder.id, "a")
})

test("byBudget: higher remaining budget wins, then lower rateLimitCount, then config order", () => {
  const budget = selectAccount(
    [input({ id: "a", index: 0, budgetRemaining: 5 }), input({ id: "b", index: 1, budgetRemaining: 100 })],
    "m",
    1000,
  )
  assert.equal(budget.id, "b", "the higher remaining budget wins")
  const count = selectAccount(
    [
      input({ id: "a", index: 0, budgetRemaining: 100, rateLimitCount: 3 }),
      input({ id: "b", index: 1, budgetRemaining: 100, rateLimitCount: 1 }),
    ],
    "m",
    1000,
  )
  assert.equal(count.id, "b", "the lower recent-429 count wins the budget tie")
  const order = selectAccount(
    [
      input({ id: "b", index: 1, budgetRemaining: 100, rateLimitCount: 1 }),
      input({ id: "a", index: 0, budgetRemaining: 100, rateLimitCount: 1 }),
    ],
    "m",
    1000,
  )
  assert.equal(order.id, "a", "the remaining full tie falls through to config order")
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

test("the cooldown fallback ranks by the earlier cooldownUntil, then config order", () => {
  const same = (over) => input({ cooldownUntil: 2000, ...over })
  const soonerWins = selectAccount(
    [input({ id: "a", index: 0, cooldownUntil: 5000 }), input({ id: "b", index: 1, cooldownUntil: 2000 })],
    "m",
    1000,
  )
  assert.equal(soonerWins.id, "b", "the earlier cooldownUntil wins inside the all-cooling fallback")
  const tie = selectAccount([same({ id: "b", index: 1 }), same({ id: "a", index: 0 })], "m", 1000)
  assert.equal(tie.id, "a", "equal cooldowns fall through to config order")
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

test("auto.ts carries no main identifier outside comments (source guard: no ranking consults a main flag)", () => {
  const autoSource = readFileSync(fileURLToPath(new URL("../src/auto.ts", import.meta.url)), "utf8")
  // Strip block and line comments (auto.ts carries no "://" string, so a
  // whitespace-anchored line-comment strip is exact here): the guard is about
  // identifiers, not prose.
  const stripped = autoSource.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|\s)\/\/[^\n]*/g, "$1")
  // Scanner sanity: the stripper must keep the live code, so this pin cannot rot into a silent no-op.
  assert.match(stripped, /selectAccount/)
  assert.match(stripped, /cooldownUntil/)
  assert.doesNotMatch(
    stripped,
    /\bmain\b/,
    "SelectInput has no main field and no comparator consults one: the ranking is budget, then recent 429s, then config order (accounts-own-stores R5)",
  )
})

test("no runtime src file carries a mainFirst comparator (source guard: config order is the tie-break)", () => {
  const srcDir = fileURLToPath(new URL("../src/", import.meta.url))
  for (const name of readdirSync(srcDir)) {
    if (!name.endsWith(".ts")) continue
    const source = readFileSync(join(srcDir, name), "utf8")
    assert.doesNotMatch(
      source,
      /\bmainFirst\b/,
      `${name} must not carry a mainFirst comparator - remaining budget, recent 429s and config order are the only ranking signals`,
    )
  }
})

// --- the per-account state store ---

test("the per-account store exposes exactly the fields the plan lists", () => {
  recordBudget("a", { remaining: 5 }, 1000)
  recordBudgetError("a", new Error("HTTP 403"), 1001)
  noteRateLimit("a", undefined, 1002)
  noteUsageLimited("a", { message: "Vibe budget exhausted. Wait for your included usage to reset.", status: 402 }, 1003)
  const state = autoState("a")
  assert.deepEqual(Object.keys(state).sort(), [
    "budget",
    "budgetError",
    "budgetFailures",
    "cooldownUntil",
    "rateLimitCount",
    "rateLimitWindowStart",
    "usageLimited",
  ])
  assert.deepEqual(state.budget, { remaining: 5, fetchedAt: 1000 }, "a failure keeps the last good budget")
  assert.deepEqual(state.budgetError, { message: "HTTP 403", at: 1001 })
  assert.equal(state.budgetFailures, 1)
  assert.equal(state.cooldownUntil, 1002 + DEFAULT_COOLDOWN_MS)
  assert.equal(state.rateLimitCount, 1)
  assert.equal(state.rateLimitWindowStart, 1002)
  assert.ok(state.usageLimited, "the usage-limited entry is recorded on the same store")
})

test("an unread account reads as the empty state", () => {
  const state = autoState("never-touched")
  assert.equal(state.budget, undefined)
  assert.equal(state.budgetError, undefined)
  assert.equal(state.budgetFailures, 0)
  assert.equal(state.cooldownUntil, 0)
  assert.equal(state.rateLimitCount, 0)
  assert.equal(state.rateLimitWindowStart, 0)
  assert.equal(state.usageLimited, undefined)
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

// --- the usage-limited state (entry by observed error class, never a period name) ---

test("USAGE_LIMIT_PROBE_MS is the 60-minute hourly re-probe cadence", () => {
  assert.equal(USAGE_LIMIT_PROBE_MS, 60 * 60 * 1000)
})

test("noteUsageLimited stores the verbatim message, status and the entry bookkeeping", () => {
  noteUsageLimited("a", { message: "Vibe budget exhausted. Wait for your included usage to reset.", status: 402 }, 1000)
  assert.deepEqual(autoState("a").usageLimited, {
    message: "Vibe budget exhausted. Wait for your included usage to reset.",
    status: 402,
    at: 1000,
    nextProbeAt: 1000 + USAGE_LIMIT_PROBE_MS,
    probes: 0,
  })
})

test("noteUsageLimited never touches the budget snapshot and sets no cooldown", () => {
  recordBudget("a", { remaining: 500 }, 100)
  recordBudgetError("a", new Error("HTTP 403 Forbidden"), 200)
  noteUsageLimited("a", { message: "limited", status: 402 }, 300)
  const state = autoState("a")
  assert.deepEqual(state.budget, { remaining: 500, fetchedAt: 100 }, "the state is NOT the remaining=0 fake")
  assert.deepEqual(state.budgetError, { message: "HTTP 403 Forbidden", at: 200 }, "a stale fetch error is kept")
  assert.equal(state.cooldownUntil, 0, "a usage limit is not a rate-limit cooldown")
})

test("a re-entry refreshes at/nextProbeAt, keeps the newest real message and restarts probes", () => {
  noteUsageLimited("a", { message: "first real sentence", status: 402 }, 1000)
  noteUsageLimited(
    "a",
    { message: "You've used your weekly included Vibe usage · resets Mon 09:00 UTC.", status: 402 },
    5000,
  )
  const limited = autoState("a").usageLimited
  assert.equal(limited.message, "You've used your weekly included Vibe usage · resets Mon 09:00 UTC.")
  assert.equal(limited.status, 402)
  assert.equal(limited.at, 5000)
  assert.equal(limited.nextProbeAt, 5000 + USAGE_LIMIT_PROBE_MS)
  assert.equal(limited.probes, 0)
})

test("clearUsageLimited clears the state and nothing else", () => {
  recordBudget("a", { remaining: 5 }, 1000)
  noteUsageLimited("a", { message: "limited", status: 402 }, 1000)
  clearUsageLimited("a")
  const state = autoState("a")
  assert.equal(state.usageLimited, undefined)
  assert.deepEqual(state.budget, { remaining: 5, fetchedAt: 1000 }, "the budget snapshot survives the clear")
  clearUsageLimited("a")
  assert.equal(autoState("a").usageLimited, undefined, "clearing an absent state is a no-op")
})

// --- the usage-limited state feeding selection, probe and binding (the design's D1 wiring) ---

const limitedState = (over = {}) => ({
  message: "Vibe budget exhausted. Wait for your included usage to reset.",
  status: 402,
  at: 1000,
  nextProbeAt: 1000 + USAGE_LIMIT_PROBE_MS,
  probes: 0,
  ...over,
})

test("a usage-limited account is skipped when a viable sibling exists", () => {
  const chosen = selectAccount(
    [
      input({ id: "limited", index: 0, budgetRemaining: 999, usageLimited: limitedState() }),
      input({ id: "healthy", index: 1, budgetRemaining: 1 }),
    ],
    "m",
    2000,
  )
  assert.equal(chosen.id, "healthy", "the limited account is skipped despite the bigger budget")
})

test("a cooling-and-limited mix serves the soonest-cooling non-limited one", () => {
  const chosen = selectAccount(
    [
      input({
        id: "limited-cooling",
        index: 0,
        budgetRemaining: 999,
        cooldownUntil: 1500,
        usageLimited: limitedState(),
      }),
      input({ id: "cooling-soon", index: 1, cooldownUntil: 2000, budgetRemaining: 5 }),
      input({ id: "cooling-late", index: 2, cooldownUntil: 9000, budgetRemaining: 5 }),
    ],
    "m",
    1000,
  )
  assert.equal(chosen.id, "cooling-soon", "the byCooldown fallback still serves, never a limited account")
})

test("all candidates usage-limited throws the design's exact composed error", () => {
  const atAlpha = Date.UTC(2027, 4, 17, 6, 52, 10)
  const atBeta = Date.UTC(2027, 4, 17, 6, 36, 5)
  const now = atAlpha + 1_127_000 // = atBeta + 2_092_000: both probe durations land exactly
  const alphaMessage = "Vibe budget exhausted. Wait for your included usage to reset."
  const betaMessage = "You have used your included weekly usage. It resets Monday 09:00 UTC."
  assert.throws(
    () =>
      selectAccount(
        [
          input({
            id: "alpha",
            index: 0,
            usageLimited: limitedState({ at: atAlpha, nextProbeAt: atAlpha + USAGE_LIMIT_PROBE_MS }),
          }),
          input({
            id: "beta",
            index: 1,
            usageLimited: limitedState({
              message: betaMessage,
              at: atBeta,
              nextProbeAt: atBeta + USAGE_LIMIT_PROBE_MS,
            }),
          }),
        ],
        "mistral-large",
        now,
      ),
    (error) =>
      error.message ===
      `All Mistral Vibe accounts are usage-limited for model "mistral-large" (mistral-vibe/auto/mistral-large): ` +
        `account "alpha": ${alphaMessage} (status 402, observed 2027-05-17T06:52:10.000Z, hourly probe in 41m 13s); ` +
        `account "beta": ${betaMessage} (status 402, observed 2027-05-17T06:36:05.000Z, hourly probe in 25m 8s)`,
    "the error carries each account's verbatim recorded API sentence, status, observation time and probe duration",
  )
})

test("the router skips a usage-limited account and serves the viable sibling", async () => {
  recordBudget("mistral-vibe", { remaining: 999 }, baseNow)
  recordBudget("mistral-vibe-alpha", { remaining: 1 }, baseNow)
  noteUsageLimited("mistral-vibe", { message: "Vibe budget exhausted.", status: 402 }, baseNow)
  const router = createAutoRouter({
    accounts: [account("mistral-vibe"), account("mistral-vibe-alpha")],
    hasModel: () => true,
    fetchBudget: () => {
      throw new Error("must not fetch: both budgets are fresh")
    },
    now: () => baseNow,
  })
  assert.equal((await router.select("m")).id, "mistral-vibe-alpha", "inputs() maps the state into selection")
})

test("the router throws the honest all-limited error when every account is limited", async () => {
  recordBudget("mistral-vibe", { remaining: 5 }, baseNow)
  recordBudget("mistral-vibe-alpha", { remaining: 5 }, baseNow)
  noteUsageLimited("mistral-vibe", { message: "first real sentence", status: 402 }, baseNow)
  noteUsageLimited("mistral-vibe-alpha", { message: "second real sentence", status: 402 }, baseNow)
  const router = createAutoRouter({
    accounts: [account("mistral-vibe"), account("mistral-vibe-alpha")],
    hasModel: () => true,
    fetchBudget: () => {
      throw new Error("must not fetch: both budgets are fresh")
    },
    now: () => baseNow,
  })
  await assert.rejects(
    router.select("m"),
    (error) => error.message.includes("first real sentence") && error.message.includes("second real sentence"),
    "no request is sent: the thrown error carries the recorded real texts",
  )
})

// --- the hourly lazy probe (due-check inside refreshBudgets) ---

test("refreshBudgets refetches a limited account only when the hourly probe is due", async () => {
  recordBudget("mistral-vibe", { remaining: 5 }, 1000)
  noteUsageLimited("mistral-vibe", { message: "Vibe budget exhausted.", status: 402 }, 1000)
  let nowMs = 2000
  const fetches = []
  const router = createAutoRouter({
    accounts: [account("mistral-vibe")],
    hasModel: () => true,
    fetchBudget: (acct) => {
      fetches.push(acct.id)
      return Promise.resolve({ remaining: 7 })
    },
    now: () => nowMs,
  })
  await router.refreshBudgets()
  assert.deepEqual(fetches, [], "a fresh-budget limited account is NOT refetched before the hour")
  nowMs = 1000 + USAGE_LIMIT_PROBE_MS
  await router.refreshBudgets()
  assert.deepEqual(fetches, ["mistral-vibe"], "the lazy nextProbeAt due-check refetches the limited account")
})

test("refreshBudgets still refetches a limited account whose budget went stale (the TTL filter is unchanged)", async () => {
  recordBudget("mistral-vibe", { remaining: 5 }, 1000)
  noteUsageLimited("mistral-vibe", { message: "Vibe budget exhausted.", status: 402 }, 1000)
  const fetches = []
  const router = createAutoRouter({
    accounts: [account("mistral-vibe")],
    hasModel: () => true,
    fetchBudget: (acct) => {
      fetches.push(acct.id)
      return Promise.resolve({ remaining: 7 })
    },
    now: () => 1000 + BUDGET_TTL_MS,
  })
  await router.refreshBudgets()
  assert.deepEqual(fetches, ["mistral-vibe"], "staleness still refetches even before the probe is due")
})

// --- the probe outcome truth table (pure) ---

test("budgetShowsHeadroom: every reported figure below its limit lifts; anything at or over keeps", () => {
  // windows all below 100 with used under amount: headroom.
  assert.equal(
    budgetShowsHeadroom({
      remaining: 256.02,
      windows: [{ name: "month", amount: 300, usage_percentage: 14.66, used: 43.98 }],
    }),
    true,
  )
  // multiple windows, all below: headroom.
  assert.equal(
    budgetShowsHeadroom({
      remaining: 256.02,
      windows: [
        { name: "month", amount: 300, usage_percentage: 14.66, used: 43.98 },
        { name: "week", amount: 50, usage_percentage: 61.2, used: 30.6 },
      ],
    }),
    true,
  )
  // any window at 100: no headroom.
  assert.equal(
    budgetShowsHeadroom({
      remaining: 0,
      windows: [
        { name: "month", amount: 300, usage_percentage: 14.66, used: 43.98 },
        { name: "week", amount: 50, usage_percentage: 100 },
      ],
    }),
    false,
  )
  // any window over 100: no headroom.
  assert.equal(
    budgetShowsHeadroom({ remaining: 0, windows: [{ name: "week", amount: 50, usage_percentage: 100.4 }] }),
    false,
  )
  // used >= amount keeps even when the percentage is below 100.
  assert.equal(
    budgetShowsHeadroom({ remaining: 19.4, windows: [{ name: "week", amount: 50, usage_percentage: 61.2, used: 50 }] }),
    false,
  )
  // used under amount with the percentage below 100: headroom.
  assert.equal(
    budgetShowsHeadroom({
      remaining: 19.4,
      windows: [{ name: "week", amount: 50, usage_percentage: 61.2, used: 30.6 }],
    }),
    true,
  )
  // a window without used reads only its percentage.
  assert.equal(
    budgetShowsHeadroom({ remaining: 5, windows: [{ name: "week", amount: 50, usage_percentage: 99.9 }] }),
    true,
  )
  assert.equal(
    budgetShowsHeadroom({ remaining: 5, windows: [{ name: "week", amount: 50, usage_percentage: 100 }] }),
    false,
  )
  // a null-amount window (issue #47) is judged on usage_percentage alone: the
  // used-vs-amount comparison applies only to a numeric amount (a null amount
  // neither fakes headroom nor proves exhaustion), so < 100 shows headroom...
  assert.equal(
    budgetShowsHeadroom({
      remaining: 0,
      windows: [
        { name: "month", amount: 100, usage_percentage: 0, included: true },
        { name: "week", amount: null, usage_percentage: 0, included: true },
      ],
    }),
    true,
  )
  assert.equal(
    budgetShowsHeadroom({
      remaining: 0,
      windows: [{ name: "week", amount: null, usage_percentage: 61.2, used: 30.6 }],
    }),
    true,
  )
  // ...and >= 100 keeps it limited, even with used present.
  assert.equal(
    budgetShowsHeadroom({
      remaining: 0,
      windows: [
        { name: "month", amount: 100, usage_percentage: 0 },
        { name: "week", amount: null, usage_percentage: 100, used: 42 },
      ],
    }),
    false,
  )
  // no windows: the top-level figure decides (remaining > 0 means usage below 100).
  assert.equal(budgetShowsHeadroom({ remaining: 0.01 }), true)
  assert.equal(budgetShowsHeadroom({ remaining: 0 }), false)
})

// --- the probe outcome applied on fetch completion ---

test("the probe outcome: LIFTED clears the state when every window shows headroom", async () => {
  noteUsageLimited("mistral-vibe", { message: "Vibe budget exhausted.", status: 402 }, 1000)
  const router = createAutoRouter({
    accounts: [account("mistral-vibe")],
    hasModel: () => true,
    fetchBudget: () =>
      Promise.resolve({ remaining: 19.4, windows: [{ name: "week", amount: 50, usage_percentage: 61.2, used: 30.6 }] }),
    now: () => 1000 + USAGE_LIMIT_PROBE_MS,
  })
  await router.refreshBudgets()
  assert.equal(autoState("mistral-vibe").usageLimited, undefined, "the freshest data says the usage lifted")
})

test("the probe outcome: a no-windows payload lifts on the top-level figure", async () => {
  noteUsageLimited("mistral-vibe", { message: "Vibe budget exhausted.", status: 402 }, 1000)
  const router = createAutoRouter({
    accounts: [account("mistral-vibe")],
    hasModel: () => true,
    fetchBudget: () => Promise.resolve({ remaining: 5 }),
    now: () => 1000 + USAGE_LIMIT_PROBE_MS,
  })
  await router.refreshBudgets()
  assert.equal(
    autoState("mistral-vibe").usageLimited,
    undefined,
    "the legacy single-figure shape lifts on remaining > 0",
  )
})

test("the probe outcome: STILL LIMITED keeps the state and advances the probe bookkeeping", async () => {
  noteUsageLimited("mistral-vibe", { message: "Vibe budget exhausted.", status: 402 }, 1000)
  const nowMs = 1000 + USAGE_LIMIT_PROBE_MS
  const router = createAutoRouter({
    accounts: [account("mistral-vibe")],
    hasModel: () => true,
    fetchBudget: () =>
      Promise.resolve({ remaining: 0, windows: [{ name: "week", amount: 50, usage_percentage: 100, used: 50 }] }),
    now: () => nowMs,
  })
  await router.refreshBudgets()
  const limited = autoState("mistral-vibe").usageLimited
  assert.ok(limited, "a window at its limit keeps the state")
  assert.equal(
    limited.message,
    "Vibe budget exhausted.",
    "the entry message is kept: the payload carries no error text",
  )
  assert.equal(limited.status, 402)
  assert.equal(limited.at, 1000, "at stays the observation time of the real error")
  assert.equal(limited.probes, 1, "the probe count is honest")
  assert.equal(limited.nextProbeAt, nowMs + USAGE_LIMIT_PROBE_MS, "the next probe is due an hour after this one")
})

test("the probe outcome: PROBE FAILED keeps the state and records the fresh real cause", async () => {
  noteUsageLimited("mistral-vibe", { message: "Vibe budget exhausted.", status: 402 }, 1000)
  const nowMs = 1000 + USAGE_LIMIT_PROBE_MS
  const router = createAutoRouter({
    accounts: [account("mistral-vibe")],
    hasModel: () => true,
    fetchBudget: () => Promise.reject(Object.assign(new Error("HTTP 503 Service Unavailable"), { statusCode: 503 })),
    now: () => nowMs,
  })
  await withWarnings(async (warnings) => {
    await router.refreshBudgets()
    const limited = autoState("mistral-vibe").usageLimited
    assert.ok(limited, "a failed probe keeps the state")
    assert.equal(limited.probes, 1)
    assert.equal(limited.nextProbeAt, nowMs + USAGE_LIMIT_PROBE_MS)
    assert.equal(limited.message, "Vibe budget exhausted.", "the entry message is kept")
    assert.deepEqual(
      autoState("mistral-vibe").budgetError,
      { message: "HTTP 503 Service Unavailable", status: 503, at: nowMs },
      "recordBudgetError keeps its never-mask behavior",
    )
    assert.ok(
      warnings.some((line) => line.includes("503")),
      "the fresh real cause is warned",
    )
  })
})

test("a budget fetch that fails with a 402 enters the usage-limited state with the same real cause", async () => {
  const router = createAutoRouter({
    accounts: [account("mistral-vibe")],
    hasModel: () => true,
    fetchBudget: () =>
      Promise.reject(
        Object.assign(new Error("Vibe budget exhausted. Wait for your included usage to reset."), { statusCode: 402 }),
      ),
    now: () => 1000,
  })
  await withWarnings(async () => {
    await router.refreshBudgets()
    const limited = autoState("mistral-vibe").usageLimited
    assert.ok(limited, "the budget-fetch 402 enters the state")
    assert.equal(limited.message, "Vibe budget exhausted. Wait for your included usage to reset.")
    assert.equal(limited.status, 402)
    assert.equal(limited.at, 1000)
    assert.equal(limited.nextProbeAt, 1000 + USAGE_LIMIT_PROBE_MS)
    assert.equal(limited.probes, 0, "a fresh entry restarts the probe count")
    assert.deepEqual(
      autoState("mistral-vibe").budgetError,
      { message: "Vibe budget exhausted. Wait for your included usage to reset.", status: 402, at: 1000 },
      "recordBudgetError still records the same real cause (never-mask unchanged)",
    )
  })
})

// --- the sticky binding's limited trigger ---

test("a bound account that becomes usage-limited re-evaluates and the healthy sibling serves", async () => {
  recordBudget("mistral-vibe", { remaining: 500 }, baseNow)
  recordBudget("mistral-vibe-alpha", { remaining: 10 }, baseNow)
  const router = createAutoRouter({
    accounts: [account("mistral-vibe"), account("mistral-vibe-alpha")],
    hasModel: () => true,
    fetchBudget: () => {
      throw new Error("must not fetch: both budgets are fresh")
    },
    now: () => baseNow,
  })
  assert.equal((await router.select("m")).id, "mistral-vibe", "the leader binds on the first select")
  noteUsageLimited("mistral-vibe", { message: "Vibe budget exhausted.", status: 402 }, baseNow)
  assert.equal(
    (await router.select("m")).id,
    "mistral-vibe-alpha",
    "the bound-account-limited trigger re-evaluates on the next select and the healthy sibling serves",
  )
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

test("resetAutoState wipes budgets, errors, failures, cooldowns, usage-limited state and in-flight fetches", async () => {
  recordBudget("a", { remaining: 5 }, 1000)
  recordBudgetError("a", new Error("HTTP 500"), 1000)
  noteRateLimit("a", undefined, 1000)
  noteUsageLimited("a", { message: "limited", status: 402 }, 1000)
  resetAutoState()
  const state = autoState("a")
  assert.equal(state.budget, undefined)
  assert.equal(state.budgetError, undefined)
  assert.equal(state.budgetFailures, 0)
  assert.equal(state.cooldownUntil, 0)
  assert.equal(state.rateLimitCount, 0)
  assert.equal(state.rateLimitWindowStart, 0)
  assert.equal(state.usageLimited, undefined, "the usage-limited state is in-process truth, wiped with the rest")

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
    accounts: [account("mistral-vibe"), account("mistral-vibe-alpha")],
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

test("later selects never block on the budget refresh (the sticky binding serves immediately)", async () => {
  recordBudget("mistral-vibe", { remaining: 100 }, baseNow)
  recordBudget("mistral-vibe-alpha", { remaining: 1 }, baseNow)
  const budgets = { "mistral-vibe": deferred(), "mistral-vibe-alpha": deferred() }
  const fetches = []
  let nowMs = baseNow
  const router = createAutoRouter({
    accounts: [account("mistral-vibe"), account("mistral-vibe-alpha")],
    hasModel: () => true,
    fetchBudget: (acct) => {
      fetches.push(acct.id)
      return budgets[acct.id].promise
    },
    now: () => nowMs,
  })
  const chosen = await router.select("m")
  assert.equal(chosen.id, "mistral-vibe", "the first select ranks with the fresh budgets and binds")
  // Both budgets are stale now, but the sticky path serves the binding
  // without awaiting anything.
  nowMs = baseNow + BUDGET_TTL_MS + 1
  assert.equal((await router.select("m")).id, "mistral-vibe", "the sticky select never awaits the refresh")
  assert.deepEqual(
    fetches.slice().sort(),
    ["mistral-vibe", "mistral-vibe-alpha"],
    "the kicked-off background refresh fetched both stale accounts",
  )
  budgets["mistral-vibe"].resolve({ remaining: 5 })
  budgets["mistral-vibe-alpha"].resolve({ remaining: 999 })
  await flush()
  assert.equal(
    (await router.select("m")).id,
    "mistral-vibe",
    "even freshly refreshed budgets do not swap the binding inside the window",
  )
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
      accounts: [account("mistral-vibe"), account("mistral-vibe-alpha")],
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
    accounts: [account("mistral-vibe"), account("mistral-vibe-alpha")],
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
    accounts: [account("mistral-vibe"), account("mistral-vibe-alpha")],
    hasModel: () => true,
    fetchBudget: () => Promise.resolve({ remaining: 1 }),
    now: () => 1000,
  })
  noteRateLimit("mistral-vibe", { "retry-after-ms": "1500" }, 500)
  noteRateLimit("mistral-vibe-alpha", { "retry-after-ms": String(MAX_COOLDOWN_MS * 100) }, 600)
  const chosen = await router.select("m")
  assert.equal(chosen.id, "mistral-vibe", "the soonest cooldown serves; a recurring real 429 surfaces unmasked")
})

// --- the router: the sticky binding (idle/forced re-evaluation, 402-only swap) ---

test("the binding survives mid-session budget flips (no per-request re-ranking)", async () => {
  recordBudget("mistral-vibe", { remaining: 500 }, baseNow)
  recordBudget("mistral-vibe-alpha", { remaining: 10 }, baseNow)
  const router = createAutoRouter({
    accounts: [account("mistral-vibe"), account("mistral-vibe-alpha")],
    hasModel: () => true,
    fetchBudget: () => {
      throw new Error("must not fetch: both budgets are fresh")
    },
    now: () => baseNow,
  })
  assert.equal((await router.select("m")).id, "mistral-vibe", "the leader binds on the first select")
  // A mid-session budget flip never swaps the binding - the alternation killer.
  recordBudget("mistral-vibe-alpha", { remaining: 900 }, baseNow)
  assert.equal((await router.select("m")).id, "mistral-vibe", "a budget flip never swaps the binding")
  assert.equal((await router.select("m")).id, "mistral-vibe")
})

test("an idle gap over 3 hours re-evaluates with fresh budgets and rebinds", async () => {
  recordBudget("mistral-vibe", { remaining: 500 }, 0)
  recordBudget("mistral-vibe-alpha", { remaining: 10 }, 0)
  let nowMs = 1_000
  const router = createAutoRouter({
    accounts: [account("mistral-vibe"), account("mistral-vibe-alpha")],
    hasModel: () => true,
    fetchBudget: (acct) => Promise.resolve(acct.id === "mistral-vibe-alpha" ? { remaining: 900 } : { remaining: 5 }),
    now: () => nowMs,
  })
  assert.equal((await router.select("m")).id, "mistral-vibe", "binds the leader")
  nowMs += IDLE_REEVALUATE_MS + 1
  assert.equal(
    (await router.select("m")).id,
    "mistral-vibe-alpha",
    "the idle wake-up re-evaluates and rebinds to the fresh leader",
  )
})

test("the forced 24h re-evaluation rebinds even under continuous use", async () => {
  recordBudget("mistral-vibe", { remaining: 500 }, 0)
  recordBudget("mistral-vibe-alpha", { remaining: 10 }, 0)
  let nowMs = 1_000
  const router = createAutoRouter({
    accounts: [account("mistral-vibe"), account("mistral-vibe-alpha")],
    hasModel: () => true,
    fetchBudget: (acct) => Promise.resolve(acct.id === "mistral-vibe-alpha" ? { remaining: 900 } : { remaining: 5 }),
    now: () => nowMs,
  })
  assert.equal((await router.select("m")).id, "mistral-vibe")
  // Continuous use: every request well inside the idle window, the binding holds.
  nowMs += 60_000
  assert.equal((await router.select("m")).id, "mistral-vibe", "still bound under continuous use")
  // Past the forced window the next request re-evaluates and rebinds.
  nowMs += FORCED_REEVALUATE_MS + 1
  assert.equal((await router.select("m")).id, "mistral-vibe-alpha", "the forced window rebinds to the fresh leader")
})

test("a payload-zero budget on the bound account swaps the binding to the funded account", async () => {
  recordBudget("mistral-vibe", { remaining: 500 }, baseNow)
  recordBudget("mistral-vibe-alpha", { remaining: 10 }, baseNow)
  const router = createAutoRouter({
    accounts: [account("mistral-vibe"), account("mistral-vibe-alpha")],
    hasModel: () => true,
    fetchBudget: () => {
      throw new Error("must not fetch: both budgets are fresh")
    },
    now: () => baseNow,
  })
  assert.equal((await router.select("m")).id, "mistral-vibe")
  recordBudget("mistral-vibe", { remaining: 0 }, baseNow)
  assert.equal(
    (await router.select("m")).id,
    "mistral-vibe-alpha",
    "a genuinely-zero figure from the payload re-evaluates and swaps to the funded account",
  )
})

test("a 429 never swaps the binding (cache and budget maximization over speed)", async () => {
  recordBudget("mistral-vibe", { remaining: 500 }, baseNow)
  recordBudget("mistral-vibe-alpha", { remaining: 10 }, baseNow)
  const router = createAutoRouter({
    accounts: [account("mistral-vibe"), account("mistral-vibe-alpha")],
    hasModel: () => true,
    fetchBudget: () => {
      throw new Error("must not fetch: both budgets are fresh")
    },
    now: () => baseNow,
  })
  assert.equal((await router.select("m")).id, "mistral-vibe")
  noteRateLimit("mistral-vibe", { "retry-after-ms": "600000" }, baseNow)
  assert.equal(
    (await router.select("m")).id,
    "mistral-vibe",
    "the cooldown does not swap: the real 429 surfaces and OpenCode retries on the same account",
  )
})

test("a model the binding does not offer falls back for that request without rebinding", async () => {
  recordBudget("mistral-vibe", { remaining: 500 }, baseNow)
  recordBudget("mistral-vibe-alpha", { remaining: 10 }, baseNow)
  const router = createAutoRouter({
    accounts: [account("mistral-vibe"), account("mistral-vibe-alpha")],
    hasModel: (id, model) => model !== "x" || id === "mistral-vibe-alpha",
    fetchBudget: () => {
      throw new Error("must not fetch: both budgets are fresh")
    },
    now: () => baseNow,
  })
  assert.equal((await router.select("m")).id, "mistral-vibe", "binds the leader")
  assert.equal((await router.select("x")).id, "mistral-vibe-alpha", "the missing model falls back to the ranking")
  assert.equal((await router.select("m")).id, "mistral-vibe", "the binding is untouched by the fallback")
})

test("with every account exhausted the binding still serves (never-mask)", async () => {
  recordBudget("mistral-vibe", { remaining: 0 }, baseNow)
  recordBudget("mistral-vibe-alpha", { remaining: 0 }, baseNow)
  const router = createAutoRouter({
    accounts: [account("mistral-vibe"), account("mistral-vibe-alpha")],
    hasModel: () => true,
    fetchBudget: () => {
      throw new Error("must not fetch: both budgets are fresh")
    },
    now: () => baseNow,
  })
  assert.equal((await router.select("m")).id, "mistral-vibe", "all-exhausted still serves, ranked by config order")
  assert.equal(
    (await router.select("m")).id,
    "mistral-vibe",
    "the binding keeps serving - a real 402 surfaces unmasked",
  )
})

test("IDLE_REEVALUATE_MS is 3 hours and FORCED_REEVALUATE_MS is 24 hours", () => {
  assert.equal(IDLE_REEVALUATE_MS, 3 * 60 * 60 * 1000)
  assert.equal(FORCED_REEVALUATE_MS, 24 * 60 * 60 * 1000)
})

// --- the router: refresh-on-missing-model ---

test("the missing-model retry refreshes catalogs once and re-selects with the fresh catalog", async () => {
  let refreshed = 0
  let modelExists = false
  const router = createAutoRouter({
    accounts: [account("mistral-vibe"), account("mistral-vibe-alpha")],
    hasModel: () => modelExists,
    fetchBudget: () => Promise.resolve({ remaining: 5 }),
    refreshCatalogs: async () => {
      refreshed += 1
      modelExists = true
    },
    now: () => baseNow,
  })
  const chosen = await router.select("kimi-k2")
  assert.equal(
    chosen.id,
    "mistral-vibe",
    "the first configured account serves once the refreshed catalog offers the model",
  )
  assert.equal(refreshed, 1, "exactly one refresh, one retry")
})

test("the missing-model retry surfaces the original unmasked error when the model exists nowhere", async () => {
  let refreshed = 0
  const router = createAutoRouter({
    accounts: [account("mistral-vibe"), account("mistral-vibe-alpha")],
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

test("recordBudget stores the fetch's windows array (via the _setBudgetFetcher seam)", async () => {
  _setBudgetFetcher(async () => ({
    remaining: 256.02,
    windows: [
      {
        name: "month",
        amount: 300,
        used: 43.98,
        usage_percentage: 14.66,
        resets_at: "2026-12-26T00:00:00Z",
      },
    ],
  }))
  try {
    const router = createAutoRouter({
      accounts: [account("mistral-vibe")],
      hasModel: () => true,
      now: () => 1000,
    })
    await router.select("m")
    assert.deepEqual(autoState("mistral-vibe").budget, {
      remaining: 256.02,
      fetchedAt: 1000,
      windows: [
        { name: "month", amount: 300, used: 43.98, usage_percentage: 14.66, resets_at: "2026-12-26T00:00:00Z" },
      ],
    })
  } finally {
    _setBudgetFetcher(undefined)
  }
  recordBudget("b", { remaining: 5 }, 1000)
  assert.equal(autoState("b").budget.windows, undefined, "a fetch without windows stores none")
})

test("_setBudgetFetcher substitutes the module budget fetcher; undefined restores it", async () => {
  const fetches = []
  _setBudgetFetcher(async (acct) => {
    fetches.push(acct.id)
    return { remaining: 7 }
  })
  try {
    const router = createAutoRouter({
      accounts: [account("mistral-vibe"), account("mistral-vibe-alpha")],
      hasModel: () => true,
      now: () => 1000,
    })
    const chosen = await router.select("m")
    assert.equal(chosen.id, "mistral-vibe", "equal budgets tie-break by config order")
    assert.equal(autoState("mistral-vibe").budget?.remaining, 7)
    assert.deepEqual(fetches.slice().sort(), ["mistral-vibe", "mistral-vibe-alpha"])
  } finally {
    _setBudgetFetcher(undefined)
  }
  recordBudget("mistral-vibe", { remaining: 1 }, 1000)
  const stale = createAutoRouter({
    accounts: [account("mistral-vibe")],
    hasModel: () => true,
    now: () => 1000 + BUDGET_TTL_MS,
  })
  const chosen = await stale.select("m")
  assert.equal(chosen.id, "mistral-vibe", "selection continues without any fetcher wired")
  assert.equal(autoState("mistral-vibe").budget?.fetchedAt, 1000, "no fetcher: the stale budget is left untouched")
})
