import type { Account } from "./config.js"

// Auto-selection for the derived auto route (the mistral-vibe/auto/ model
// namespace inside the single provider; plan-auto-provider.md).
// The state store lives in-process, keyed by account id, and resetAutoState()
// wipes it so nothing leaks across plugin reloads. Selection itself is a pure
// function over a snapshot of that state, which makes the whole policy table
// testable offline.
//
// Never-mask discipline: budget failures are recorded with their real cause
// (message, HTTP status) and warned, but never break serving - an unknown
// budget is just the lowest priority. The no-model selection error names the
// model and every configured account.

/** One account's budget snapshot as recorded from a successful fetch. */
export interface AutoBudget {
  remaining: number
  fetchedAt: number
  resetAt?: number
  currency?: string
}

/** The real cause of a failed budget fetch (never masked). */
export interface AutoBudgetError {
  message: string
  status?: number
  at: number
}

/** The in-process state the auto route keeps per account. */
export interface AutoAccountState {
  budget?: AutoBudget
  budgetError?: AutoBudgetError
  budgetFailures: number
  cooldownUntil: number
  rateLimitCount: number
  rateLimitWindowStart: number
}

/** The per-account snapshot selectAccount ranks. */
export interface SelectInput {
  /** The account id. */
  id: string
  /** True for the account using the original ~/.vibe credential store. */
  main: boolean
  /** The account's position in the configured order (final tie-break). */
  index: number
  /** Whether the account's catalog offers the requested model (authenticated). */
  hasModel: boolean
  /** Remaining Vibe plan budget; undefined = unknown = lowest priority. */
  budgetRemaining?: number
  /** The 429 cooldown expiry (epoch ms); cooldownUntil <= now means viable. */
  cooldownUntil: number
  /** 429s within the rolling window. */
  rateLimitCount: number
}

/** The lazy budget refresh cadence: an older snapshot is refreshed on selection. */
export const BUDGET_TTL_MS = 5 * 60 * 1000
/** The rolling window that counts recent 429s per account. */
export const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000
/** Cooldown floor. */
export const MIN_COOLDOWN_MS = 1_000
/** Cooldown ceiling (a hostile huge Retry-After must not disable an account forever). */
export const MAX_COOLDOWN_MS = 15 * 60 * 1000
/** Cooldown when the 429 carries no usable Retry-After. */
export const DEFAULT_COOLDOWN_MS = 60_000
/** Rate limit for the refresh-on-missing-model trigger (busy failing sessions must not spam probes). */
export const MISSING_MODEL_REFRESH_COOLDOWN_MS = 60_000
/**
 * The idle re-evaluation window: a request arriving this long after the previous
 * one re-evaluates the binding (fresh budgets, re-rank). Every provider prompt
 * cache is cold by then, so the swap costs nothing cache-wise.
 */
export const IDLE_REEVALUATE_MS = 3 * 60 * 60 * 1000
/**
 * The forced re-evaluation window: the binding is re-evaluated at least this
 * often even under continuous use, so budget leadership can change hands at
 * most daily.
 */
export const FORCED_REEVALUATE_MS = 24 * 60 * 60 * 1000

// --- the in-process state store ---

const stateByAccount = new Map<string, AutoAccountState>()
/** In-flight budget fetches, deduped per account. */
const inflightBudgets = new Map<string, Promise<void>>()
/** The last refresh-on-missing-model trigger (epoch ms). */
let lastMissingRefresh = 0

const emptyState = (): AutoAccountState => ({
  budget: undefined,
  budgetError: undefined,
  budgetFailures: 0,
  cooldownUntil: 0,
  rateLimitCount: 0,
  rateLimitWindowStart: 0,
})

const EMPTY_STATE: Readonly<AutoAccountState> = Object.freeze(emptyState())

function stateFor(accountId: string): AutoAccountState {
  const existing = stateByAccount.get(accountId)
  if (existing) return existing
  const created = emptyState()
  stateByAccount.set(accountId, created)
  return created
}

/** Read one account's state (the empty state when the account was never touched). */
export function autoState(accountId: string): Readonly<AutoAccountState> {
  return stateByAccount.get(accountId) ?? EMPTY_STATE
}

/** Wipe every auto state: budgets, errors, cooldowns, windows, in-flight fetches. */
export function resetAutoState(): void {
  stateByAccount.clear()
  inflightBudgets.clear()
  lastMissingRefresh = 0
}

// --- budget records ---

/** The budget payload a fetch resolves with (remaining is computed by the caller). */
export interface BudgetFetch {
  remaining: number
  resetAt?: number
  currency?: string
}

export type BudgetFetcher = (account: Account) => Promise<BudgetFetch>

// Test seam (mirrors _setLatestFetcher on update.ts): substitute the
// production budget fetcher so tests stay offline. `undefined` restores.
let budgetFetcher: BudgetFetcher | undefined = undefined
export function _setBudgetFetcher(substitute: BudgetFetcher | undefined): void {
  budgetFetcher = substitute
}

/** Record a successful budget fetch; a later success supersedes a stale error. */
export function recordBudget(accountId: string, budget: BudgetFetch, now: number = Date.now()): void {
  const state = stateFor(accountId)
  state.budget = {
    remaining: budget.remaining,
    fetchedAt: now,
    ...(budget.resetAt !== undefined && { resetAt: budget.resetAt }),
    ...(budget.currency !== undefined && { currency: budget.currency }),
  }
  delete state.budgetError
}

const statusOf = (error: unknown): number | undefined => {
  const candidate = error as { statusCode?: unknown; status?: unknown } | null
  if (typeof candidate?.statusCode === "number") return candidate.statusCode
  if (typeof candidate?.status === "number") return candidate.status
  return undefined
}

/** Record a failed budget fetch with its real cause and warn it (never mask). */
export function recordBudgetError(accountId: string, error: unknown, now: number = Date.now()): void {
  const status = statusOf(error)
  const message = error instanceof Error ? error.message : String(error)
  const state = stateFor(accountId)
  state.budgetError = { message, ...(status !== undefined && { status }), at: now }
  state.budgetFailures += 1
  console.warn(
    `[mistral-vibe/auto] Could not fetch the Vibe plan budget for account "${accountId}"` +
      (status !== undefined ? ` (status ${status})` : "") +
      `: ${message} - selection continues without this account's budget.`,
  )
}

// --- 429 observation ---

const retryAfterMs = (headers: Record<string, string> | undefined): number => {
  const ms = headers?.["retry-after-ms"]
  if (ms !== undefined && ms.trim() !== "" && Number.isFinite(Number(ms))) return Number(ms)
  const seconds = headers?.["retry-after"]
  if (seconds !== undefined && seconds.trim() !== "" && Number.isFinite(Number(seconds))) {
    return Number(seconds) * 1000
  }
  return DEFAULT_COOLDOWN_MS
}

/**
 * Record a 429 for the account that served it: a cooldown of retry-after-ms,
 * else retry-after seconds, else the 60s default - clamped to [1s, 15min] -
 * plus a rolling 10-minute window count. Expiry is lazy (timestamp
 * comparison), no timers.
 */
export function noteRateLimit(
  accountId: string,
  headers: Record<string, string> | undefined,
  now: number = Date.now(),
): void {
  const state = stateFor(accountId)
  state.cooldownUntil = now + Math.min(Math.max(retryAfterMs(headers), MIN_COOLDOWN_MS), MAX_COOLDOWN_MS)
  if (state.rateLimitCount === 0 || now - state.rateLimitWindowStart >= RATE_LIMIT_WINDOW_MS) {
    state.rateLimitWindowStart = now
    state.rateLimitCount = 1
  } else {
    state.rateLimitCount += 1
  }
}

/**
 * Record a live 402 from the account that served it. On this bridge every
 * completion is plan-billed (call_source "vibe_code"), so a 402 means that
 * account's Vibe plan budget is exhausted right now: the snapshot is
 * overwritten (a live answer supersedes any stale fetch or error) so the
 * account sorts lowest on the very next selection instead of being re-picked
 * on stale data. Exhaustion is not a refusal and not a rate limit: no
 * cooldown is set, and when every account is exhausted the real 402 still
 * surfaces to the user (never masked).
 */
export function noteBudgetExhausted(accountId: string, now: number = Date.now()): void {
  const state = stateFor(accountId)
  state.budget = { remaining: 0, fetchedAt: now }
  delete state.budgetError
}

// --- the selection policy (pure) ---

const mainFirst = (a: SelectInput, b: SelectInput): number => (a.main === b.main ? 0 : a.main ? -1 : 1)

const byBudget = (a: SelectInput, b: SelectInput): number =>
  (b.budgetRemaining ?? Number.NEGATIVE_INFINITY) - (a.budgetRemaining ?? Number.NEGATIVE_INFINITY) ||
  a.rateLimitCount - b.rateLimitCount ||
  mainFirst(a, b) ||
  a.index - b.index

const byCooldown = (a: SelectInput, b: SelectInput): number =>
  a.cooldownUntil - b.cooldownUntil || mainFirst(a, b) || a.index - b.index

/**
 * The pure selection policy: rank by remaining budget (undefined last, as
 * -Infinity), then recent 429s asc, then main first, then config order.
 * Accounts in a 429 cooldown are skipped whenever another viable account
 * exists; when none is viable the soonest cooldown still serves - a recurring
 * real 429 surfaces unmasked. An exhausted (<= 0) budget stays eligible and
 * sorts lowest, so a real 402 surfaces to the user.
 */
export function selectAccount(inputs: readonly SelectInput[], modelId: string, now: number): SelectInput {
  const candidates = inputs.filter((input) => input.hasModel)
  if (candidates.length === 0)
    throw new Error(
      `No configured Mistral Vibe account offers model "${modelId}" for the auto route (mistral-vibe/auto/${modelId}). ` +
        `Configured accounts: ${inputs.map((input) => input.id).join(", ")}.`,
    )
  const viable = candidates.filter((input) => input.cooldownUntil <= now)
  const pool = viable.length > 0 ? [...viable].sort(byBudget) : [...candidates].sort(byCooldown)
  return pool[0]
}

// --- the router ---

export interface AutoRouterDeps {
  /** The configured accounts, in config order (the final tie-break). */
  accounts: readonly Account[]
  /** Whether the account's catalog offers the model with `authenticated === true`. */
  hasModel: (accountId: string, modelId: string) => boolean
  /** Fetches one account's budget; rejections are recorded with their real cause. */
  fetchBudget?: BudgetFetcher
  /** Refreshes every account's catalog; awaited once by the missing-model retry. */
  refreshCatalogs?: () => Promise<void>
  /** The clock (injected for deterministic tests). */
  now?: () => number
}

export interface AutoRouter {
  /**
   * Select the account that serves `modelId`, per the sticky policy: the
   * ranking above runs only at evaluation points - the cold start, an idle
   * gap over IDLE_REEVALUATE_MS, the FORCED_REEVALUATE_MS window, or a bound
   * account whose budget hit 0 (a live 402 records exactly that). Every other
   * request serves the binding untouched: a 429 never swaps (the real error
   * surfaces with its retry-after and the caller retries the same account -
   * cache and budget maximization over speed) and a mid-session budget flip
   * never swaps either. A model the binding does not offer falls back to the
   * ranking for that one request without rebinding.
   */
  select(modelId: string): Promise<Account>
  /**
   * Fetch the missing/stale budgets (allSettled; never rejects - failures are
   * recorded with their real cause). The first use awaits this; later calls
   * run non-blocking.
   */
  refreshBudgets(): Promise<void>
}

export function createAutoRouter(deps: AutoRouterDeps): AutoRouter {
  const { accounts, hasModel, refreshCatalogs } = deps
  const now = deps.now ?? Date.now

  const inputs = (modelId: string): SelectInput[] =>
    accounts.map((account, index) => {
      const state = autoState(account.id)
      return {
        id: account.id,
        main: account.main,
        index,
        hasModel: hasModel(account.id, modelId),
        budgetRemaining: state.budget?.remaining,
        cooldownUntil: state.cooldownUntil,
        rateLimitCount: state.rateLimitCount,
      }
    })

  const selectOnce = async (modelId: string): Promise<Account> => {
    const chosen = selectAccount(inputs(modelId), modelId, now())
    return accounts[chosen.index]
  }

  const ensureBudgetFetch = (account: Account): Promise<void> => {
    const inflight = inflightBudgets.get(account.id)
    if (inflight) return inflight
    // Read at call time so _setBudgetFetcher substitutions apply to routers
    // that were created before the seam was set - the seam wins over an
    // explicitly supplied fetchBudget too (substitute means substitute:
    // undefined restores the production fetcher).
    const fetcher = budgetFetcher ?? deps.fetchBudget
    if (!fetcher) return Promise.resolve()
    const registered: { promise?: Promise<void> } = {}
    const pending = (async () => {
      try {
        recordBudget(account.id, await fetcher(account), now())
      } catch (error) {
        recordBudgetError(account.id, error, now())
      } finally {
        // Delete only this fetch's own registration: resetAutoState() may have
        // registered a newer fetch for the same account while this one ran.
        if (inflightBudgets.get(account.id) === registered.promise) inflightBudgets.delete(account.id)
      }
    })()
    registered.promise = pending
    inflightBudgets.set(account.id, pending)
    return pending
  }

  const refreshBudgets = async (): Promise<void> => {
    const nowMs = now()
    const stale = accounts.filter((account) => {
      const budget = autoState(account.id).budget
      return budget === undefined || nowMs - budget.fetchedAt >= BUDGET_TTL_MS
    })
    await Promise.allSettled(stale.map(ensureBudgetFetch))
  }

  const selectWithCatalogRetry = async (modelId: string): Promise<Account> => {
    try {
      return await selectOnce(modelId)
    } catch (original) {
      if (!refreshCatalogs || now() - lastMissingRefresh < MISSING_MODEL_REFRESH_COOLDOWN_MS) throw original
      lastMissingRefresh = now()
      await refreshCatalogs()
      try {
        return await selectOnce(modelId)
      } catch {
        // Still missing everywhere: the original error surfaces, unmasked.
        throw original
      }
    }
  }

  // The sticky binding: EVALUATION (the ranking above) runs only at the cold
  // start, after the idle window, after the forced window, or when the bound
  // account's budget hit 0 (a live 402 records exactly that). Every other
  // request serves the binding untouched, maximizing prompt-cache warmth and
  // budget drain-order; the background refresh keeps the store fresh for the
  // status surfaces without ever swapping anything on its own.
  let bound: Account | undefined
  let lastEvaluateAt = 0
  let lastRequestAt = 0

  return {
    async select(modelId: string): Promise<Account> {
      const nowMs = now()
      const sticky = bound
      const evaluate =
        sticky === undefined ||
        nowMs - lastRequestAt > IDLE_REEVALUATE_MS ||
        nowMs - lastEvaluateAt > FORCED_REEVALUATE_MS ||
        autoState(sticky.id).budget?.remaining === 0
      const refreshing = refreshBudgets()
      if (evaluate) {
        await refreshing
        bound = await selectWithCatalogRetry(modelId)
        lastEvaluateAt = now()
        lastRequestAt = nowMs
        return bound
      }
      lastRequestAt = nowMs
      if (!hasModel(sticky.id, modelId)) return selectWithCatalogRetry(modelId)
      return sticky
    },
    refreshBudgets,
  }
}
