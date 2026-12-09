// Cache observation: log every completion's prompt-cache numbers (input,
// cached and output tokens per account and model) so cache resets are
// identifiable from the server logs alone. Pure observation only: nothing
// here feeds selection, blocks serving or masks errors - the routing logic
// is untouched by design.

/**
 * Mistral caches prompt prefixes in 64-token blocks: a prompt under this
 * cannot hit the cache at all, so it can never mark a reset.
 */
const CACHE_BLOCK_TOKENS = 64

/** The last observed cached-token count per `${accountId}~${modelId}`. */
const lastCached = new Map<string, number>()

/** Wipe the observation state (the test seam; mirrors resetAutoState). */
export function resetCacheObservation(): void {
  lastCached.clear()
}

/**
 * Log one completion's prompt-cache numbers. A CACHE RESET marker lands when
 * the same account+model previously answered with a real cached amount (at
 * least one cache block) and now answers with zero cached tokens on a
 * cacheable prompt: the warm prefix was dropped between the two requests
 * (TTL expiry, eviction, or a route switch away and back). The marker is
 * heuristic - the per-request numbers logged beside it are the ground truth.
 */
export function observeCacheHit(
  accountId: string,
  modelId: string,
  inputTokens: number,
  cachedTokens: number,
  outputTokens: number,
): void {
  const key = `${accountId}~${modelId}`
  const previous = lastCached.get(key)
  const percent = inputTokens > 0 ? Math.round((cachedTokens / inputTokens) * 100) : 0
  const line =
    `[mistral-vibe/cache] account "${accountId}" model "${modelId}" ` +
    `input ${inputTokens} cached ${cachedTokens} (${percent}% of input) output ${outputTokens}`
  if (
    previous !== undefined &&
    previous >= CACHE_BLOCK_TOKENS &&
    cachedTokens === 0 &&
    inputTokens >= CACHE_BLOCK_TOKENS
  ) {
    console.log(`${line} - CACHE RESET (previous request cached ${previous})`)
  } else {
    console.log(line)
  }
  lastCached.set(key, cachedTokens)
}
