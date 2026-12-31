import assert from "node:assert/strict"
import { test } from "node:test"
import { Catalog, Event } from "../src/protocol.ts"

const sampleCatalog = {
  type: "catalog",
  version: "3.1.3",
  source: "remote",
  models: [
    {
      id: "zai-glm-5-3-flash",
      name: "GLM 5.3 Flash",
      context: 200000,
      output: 65536,
      images: false,
      efforts: [],
      authenticated: true,
    },
  ],
}

test("Catalog parses a well-formed probe response", () => {
  const parsed = Catalog.parse(sampleCatalog)
  assert.equal(parsed.source, "remote")
  assert.equal(parsed.models[0].id, "zai-glm-5-3-flash")
  assert.equal(parsed.models[0].authenticated, true)
})

test("Catalog carries the optional curated flag on merged entries", () => {
  const merged = { ...sampleCatalog.models[0], curated: false }
  const parsed = Catalog.parse({ ...sampleCatalog, models: [merged] })
  // The flag must survive the parse, not just be tolerated.
  assert.equal(parsed.models[0].curated, false)
  // The plan's curated entries carry no flag at all.
  assert.equal(Catalog.parse(sampleCatalog).models[0].curated, undefined)
  // The flag is boolean when present.
  assert.equal(
    Catalog.safeParse({ ...sampleCatalog, models: [{ ...sampleCatalog.models[0], curated: "no" }] }).success,
    false,
  )
})

test("Catalog accepts hidden flag and rejects negative context", () => {
  assert.ok(Catalog.safeParse({ ...sampleCatalog, models: [{ ...sampleCatalog.models[0], hidden: true }] }).success)
  assert.equal(
    Catalog.safeParse({ ...sampleCatalog, models: [{ ...sampleCatalog.models[0], context: -1 }] }).success,
    false,
  )
})

test("Event discriminates text, error and result payloads", () => {
  assert.equal(Event.parse({ type: "text", text: "WORKING" }).type, "text")
  assert.equal(Event.parse({ type: "reasoning", text: "thinking..." }).type, "reasoning")
  const error = Event.parse({ type: "error", message: "boom", status: 402 })
  assert.equal(error.status, 402)
  const result = Event.parse({
    type: "result",
    parts: [{ type: "text", text: "OK" }],
    finish_reason: "stop",
    usage: { input_tokens: 1, output_tokens: 2, cached_input_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0 },
  })
  assert.equal(result.finish_reason, "stop")
  assert.equal(Event.safeParse({ type: "nonsense" }).success, false)
})

test("error event carries forwarded rate-limit headers and the request url", () => {
  const error = Event.parse({
    type: "error",
    message: "SDKError: API error occurred: Status 429. Body: {'code': '1300'}",
    status: 429,
    headers: { "retry-after": "5", "retry-after-ms": "5000", "x-ratelimit-remaining-req-minute": "0" },
    url: "https://api.mistral.ai/v1/chat/completions",
  })
  assert.equal(error.status, 429)
  assert.equal(error.headers["retry-after"], "5")
  assert.equal(error.headers["retry-after-ms"], "5000")
  assert.equal(error.headers["x-ratelimit-remaining-req-minute"], "0")
  assert.equal(error.url, "https://api.mistral.ai/v1/chat/completions")
  // Absent fields stay valid: not every failure comes from an HTTP response.
  assert.equal(Event.safeParse({ type: "error", message: "boom" }).success, true)
})

test("error event header values must be strings", () => {
  assert.equal(
    Event.safeParse({ type: "error", message: "m", status: 429, headers: { "retry-after": 5 } }).success,
    false,
  )
})

test("budget event carries the optional windows array; malformed window entries fail the parse", () => {
  const window = {
    name: "month",
    counts_for: "customer",
    amount: 300,
    used: 43.98,
    usage_percentage: 14.66,
    included: true,
    resets_at: "2026-12-26T00:00:00Z",
  }
  const withWindows = Event.parse({ type: "budget", usage_percentage: 14.66, initial_budget: 300, windows: [window] })
  assert.equal(withWindows.type, "budget")
  assert.deepEqual(withWindows.windows, [window], "valid windows parse through verbatim")
  // The minimal window: only the required three fields.
  const minimal = Event.parse({
    type: "budget",
    usage_percentage: 1,
    initial_budget: 2,
    windows: [{ name: "week", amount: 50, usage_percentage: 5 }],
  })
  assert.deepEqual(minimal.windows, [{ name: "week", amount: 50, usage_percentage: 5 }])
  // Without windows the event still parses: pre-windows bridges and stored events.
  assert.equal(Event.parse({ type: "budget", usage_percentage: 1, initial_budget: 2 }).windows, undefined)
  // A null amount is the API's unavailable-limit semantics, carried through verbatim
  // (issue #47): the schema accepts it beside a numeric sibling, never inventing a limit.
  const nullAmount = Event.parse({
    type: "budget",
    usage_percentage: 0,
    initial_budget: 100,
    windows: [
      { name: "month", amount: 100, usage_percentage: 0, included: true },
      { name: "week", amount: null, usage_percentage: 0, included: true },
    ],
  })
  assert.deepEqual(nullAmount.windows, [
    { name: "month", amount: 100, usage_percentage: 0, included: true },
    { name: "week", amount: null, usage_percentage: 0, included: true },
  ])
  // Malformed variants fail the parse (strict, never a silent drop).
  assert.equal(
    Event.safeParse({ type: "budget", usage_percentage: 1, initial_budget: 2, windows: "month" }).success,
    false,
  )
  assert.equal(
    Event.safeParse({
      type: "budget",
      usage_percentage: 1,
      initial_budget: 2,
      windows: [{ amount: 50, usage_percentage: 5 }],
    }).success,
    false,
  )
  assert.equal(
    Event.safeParse({
      type: "budget",
      usage_percentage: 1,
      initial_budget: 2,
      windows: [{ name: "w", amount: "50", usage_percentage: 5 }],
    }).success,
    false,
  )
  assert.equal(
    Event.safeParse({
      type: "budget",
      usage_percentage: 1,
      initial_budget: 2,
      windows: [{ name: "w", amount: 50, usage_percentage: "5" }],
    }).success,
    false,
  )
  assert.equal(
    Event.safeParse({
      type: "budget",
      usage_percentage: 1,
      initial_budget: 2,
      windows: [{ name: "w", amount: 50, usage_percentage: 5, used: "44" }],
    }).success,
    false,
  )
  assert.equal(
    Event.safeParse({
      type: "budget",
      usage_percentage: 1,
      initial_budget: 2,
      windows: [{ name: "w", amount: 50, usage_percentage: 5, included: "yes" }],
    }).success,
    false,
  )
  assert.equal(
    Event.safeParse({
      type: "budget",
      usage_percentage: 1,
      initial_budget: 2,
      windows: [{ name: "w", amount: 50, usage_percentage: 5, resets_at: true }],
    }).success,
    false,
  )
})

test("budget event carries the optional display identity; a malformed identity fails the parse", () => {
  const identity = { email: "fixture@example.invalid", name: "Fixture Name" }
  // With the identity the event parses and carries it verbatim.
  const withIdentity = Event.parse({ type: "budget", usage_percentage: 42.5, initial_budget: 10, identity })
  assert.equal(withIdentity.type, "budget")
  assert.deepEqual(withIdentity.identity, identity, "the identity parses through verbatim")
  assert.equal(withIdentity.identity?.email, "fixture@example.invalid")
  // Both fields are optional: an email-only identity, a name-only identity, and
  // an empty identity object all parse (the honest shapes an ID token can yield).
  assert.deepEqual(
    Event.parse({ type: "budget", usage_percentage: 1, initial_budget: 2, identity: { email: "a@b.c" } }).identity,
    {
      email: "a@b.c",
    },
  )
  assert.deepEqual(
    Event.parse({ type: "budget", usage_percentage: 1, initial_budget: 2, identity: { name: "A B" } }).identity,
    { name: "A B" },
  )
  assert.deepEqual(Event.parse({ type: "budget", usage_percentage: 1, initial_budget: 2, identity: {} }).identity, {})
  // Without identity the event still parses: pre-identity bridges and API-key
  // accounts (which have no ID token).
  assert.equal(Event.parse({ type: "budget", usage_percentage: 1, initial_budget: 2 }).identity, undefined)
  // Malformed variants fail the parse (strict, never a silent drop).
  assert.equal(
    Event.safeParse({ type: "budget", usage_percentage: 1, initial_budget: 2, identity: "fixture@example.invalid" })
      .success,
    false,
  )
  assert.equal(
    Event.safeParse({ type: "budget", usage_percentage: 1, initial_budget: 2, identity: { email: 42 } }).success,
    false,
  )
  assert.equal(
    Event.safeParse({ type: "budget", usage_percentage: 1, initial_budget: 2, identity: { name: 42 } }).success,
    false,
  )
  assert.equal(
    Event.safeParse({ type: "budget", usage_percentage: 1, initial_budget: 2, identity: { email: null } }).success,
    false,
  )
})

test("Event parses the terminal budget event with optional fields", () => {
  const budget = Event.parse({ type: "budget", usage_percentage: 42.5, initial_budget: 10 })
  assert.equal(budget.type, "budget")
  assert.equal(budget.usage_percentage, 42.5)
  assert.equal(budget.initial_budget, 10)
  assert.equal(budget.currency, undefined)
  assert.equal(budget.reset_at, undefined)
  // Optional fields pass through verbatim: a numeric or textual reset_at.
  const full = Event.parse({
    type: "budget",
    usage_percentage: 0,
    initial_budget: 5,
    currency: "USD",
    reset_at: 1798761599,
  })
  assert.equal(full.currency, "USD")
  assert.equal(full.reset_at, 1798761599)
  assert.equal(
    Event.parse({ type: "budget", usage_percentage: 1, initial_budget: 5, reset_at: "2026-12-31T23:59:59Z" }).reset_at,
    "2026-12-31T23:59:59Z",
  )
  // usage_percentage and initial_budget are required numbers.
  assert.equal(Event.safeParse({ type: "budget", usage_percentage: "42", initial_budget: 10 }).success, false)
  assert.equal(Event.safeParse({ type: "budget", usage_percentage: 42 }).success, false)
})
