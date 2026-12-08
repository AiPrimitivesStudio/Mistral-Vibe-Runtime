import assert from "node:assert/strict"
import { test, beforeEach } from "node:test"
import { observeCacheHit, resetCacheObservation } from "../src/cache.ts"

// Cache observation (pure logging): every completion's prompt-cache numbers
// (input, cached, output tokens per account and model) land in the server log
// with a CACHE RESET marker when a warm prefix goes cold, so cache resets are
// identifiable from the logs alone. Pure observation only: selection and
// serving never read it, no behavior changes.

const lines = []

beforeEach(() => {
  lines.length = 0
  resetCacheObservation()
})

const capture = () => {
  const original = console.log
  console.log = (...parts) => lines.push(parts.map(String).join(" "))
  return () => {
    console.log = original
  }
}

test("every completion logs its account, model and token numbers", () => {
  const restore = capture()
  try {
    observeCacheHit("mistral-vibe-green", "zai-glm-5-3", 1000, 900, 42)
  } finally {
    restore()
  }
  assert.equal(
    lines[0],
    '[mistral-vibe/cache] account "mistral-vibe-green" model "zai-glm-5-3" input 1000 cached 900 (90% of input) output 42',
  )
})

test("a warm prefix going cold on a cacheable prompt logs the CACHE RESET marker", () => {
  const restore = capture()
  try {
    observeCacheHit("a", "m", 2000, 1500, 10)
    observeCacheHit("a", "m", 2100, 0, 10)
  } finally {
    restore()
  }
  assert.match(lines[1], /CACHE RESET/, "the warm-to-cold drop is marked")
  assert.match(lines[1], /previous request cached 1500/)
})

test("prompt growth without a reset never logs the marker", () => {
  const restore = capture()
  try {
    observeCacheHit("a", "m", 2000, 1500, 10)
    // Same cached amount on a longer prompt: the ratio drops, nothing reset.
    observeCacheHit("a", "m", 5000, 1500, 10)
  } finally {
    restore()
  }
  assert.ok(!lines[1].includes("CACHE RESET"))
})

test("a cold prompt under the 64-token cache block never logs the marker", () => {
  const restore = capture()
  try {
    observeCacheHit("a", "m", 500, 400, 10)
    // Too short to cache at all: not a reset.
    observeCacheHit("a", "m", 50, 0, 10)
  } finally {
    restore()
  }
  assert.ok(!lines[1].includes("CACHE RESET"))
})

test("the observation is per account and model", () => {
  const restore = capture()
  try {
    observeCacheHit("a", "m", 2000, 1500, 10)
    // A different account's cold start is no reset of account a's cache.
    observeCacheHit("b", "m", 2100, 0, 10)
  } finally {
    restore()
  }
  assert.ok(!lines[1].includes("CACHE RESET"))
})

test("resetCacheObservation wipes the previous-request state", () => {
  const restore = capture()
  try {
    observeCacheHit("a", "m", 2000, 1500, 10)
    resetCacheObservation()
    observeCacheHit("a", "m", 2100, 0, 10)
  } finally {
    restore()
  }
  assert.ok(!lines[1].includes("CACHE RESET"), "no reset is inferred across the wipe")
})
