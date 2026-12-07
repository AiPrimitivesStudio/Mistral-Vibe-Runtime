import assert from "node:assert/strict"
import { test } from "node:test"

// Pinned from OpenCode's provider-error.ts (anomalyco/opencode @ dev,
// 2026-11-29): the quota text patterns checked BEFORE the 429 RateLimit
// classification. A 429 body matching one of these would classify as
// QuotaExceededError, which is NOT retryable - OpenCode would stop
// retrying entirely. This fixture pins that Mistral's documented code-1300
// rate-limit phrasings (and the user's observed banner text) stay on the
// retryable RateLimit path, so a forwarded Retry-After is honored.
const QUOTA_TEXT =
  /insufficient[-_\s]?(?:quota|balance)|(?<!token_)quota[-_\s]?exceeded|budget exceeded|usage limit|(?<!rate[-_\s]?)limit exhausted|package has expired|plan does not yet include/i

// Mistral's error glossary for 429 code 1300 ("Rate limit exceeded") plus
// the observed session failure banner. None of these may match QUOTA_TEXT:
// status 429 + no quota match => RateLimitError => retryable, and OpenCode's
// model-retry then floors the retry delay at Mistral's Retry-After.
const RATE_LIMIT_BODIES = [
  'Status 429. Body: {"message":"Rate limit exceeded","code":"1300"}',
  'Status 429. Body: {"message":"Too many requests","code":"1300"}',
  "Status 429: rate limit exceeded for requests per minute",
  'SDKError: API error occurred: Status 429. Body: {"code":"1300"}',
]

test("Mistral 429 code-1300 bodies stay off the non-retryable quota path", () => {
  for (const body of RATE_LIMIT_BODIES) {
    assert.equal(QUOTA_TEXT.test(body), false, `must not classify as quota: ${body}`)
  }
})

test("the pinned quota pattern copy still catches genuine quota phrasing", () => {
  for (const quota of [
    "insufficient quota",
    "Usage limit reached",
    "budget exceeded",
    "Your plan does not yet include this model",
    "package has expired",
  ]) {
    assert.equal(QUOTA_TEXT.test(quota), true, `must classify as quota: ${quota}`)
  }
})
