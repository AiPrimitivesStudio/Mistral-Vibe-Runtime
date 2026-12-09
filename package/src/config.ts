import { homedir } from "node:os"
import { join } from "node:path"
import { z } from "zod"

// The ONLY configuration surface: opencode.json plugin options
// ("plugins": [{ "package": ..., "options": {...} }]), resolved once from
// context.options in setup(). Env variables are NOT supported - this module
// never reads the environment, and there are no overrides, aliases or
// compat shims for the removed environment variables
// (README's Configuration section carries the migration table).

export const PluginConfig = z.strictObject({
  /** Interpreter override: use this Python for the bridge (resolution first choice). */
  python: z.string().optional(),
  /** Path to the vibe launcher binary, when discovery should not scan. */
  vibePath: z.string().optional(),
  /** Keep a prewarmed bridge worker for the next request. Default: true. */
  prewarm: z.boolean().default(true),
  /** uv binary override for the managed-runtime bootstrap. */
  uv: z.string().optional(),
  /** Base Python for the managed-runtime venv installer. */
  basePython: z.string().optional(),
  /** Install the pinned runtime automatically when discovery fails. Default: true. */
  autoInstall: z.boolean().default(true),
  /** Check npm for plugin updates and notify. Default: true. */
  updateCheck: z.boolean().default(true),
  /**
   * Mistral Vibe accounts. Absent = the single default account (the original
   * `~/.vibe/file_keyring.json`, untouched). Each named account is one
   * provider with its own credential file (`~/.vibe/file_keyring.<slug>.json`);
   * at most one account may set `main: true` to use the ORIGINAL store.
   * When NO entry sets `main: true`, the default main account is PREPENDED to
   * the resolved list - configuring named accounts never drops the original
   * store's account. An unnamed non-main entry is a loud config error: either
   * name the account or mark it `main: true`.
   */
  accounts: z
    .array(
      z.strictObject({
        name: z.string().trim().min(1).optional(),
        main: z.boolean().default(false),
      }),
    )
    .min(1)
    .optional(),
  /**
   * The inactivity watchdog: a bridge request whose worker emits nothing for
   * this long is killed with a never-masked error; 0 disables.
   * Default: 120_000.
   */
  requestInactivityMs: z.number().min(0).default(120_000),
})

/** A normalized Mistral Vibe account: one provider, one credential store. */
export interface Account {
  /** Display name, exactly as configured. */
  readonly name: string
  /** The account's id: `mistral-vibe-<slug>` (a slug already prefixed is not double-prefixed); it keys the /connect card and the stored catalog. */
  readonly id: string
  /** True for THE account that uses the original `~/.vibe/file_keyring.json`. */
  readonly main: boolean
  /**
   * The account's model-id namespace: undefined for THE main account (its
   * model ids stay unprefixed), the slug for every named account
   * (`<namespace>/<rawId>`). Reserved namespace: "auto".
   */
  readonly namespace: string | undefined
  /** The account's credential file (`~/.vibe/file_keyring.<slug>.json`); undefined for the main account. */
  readonly credentials: string | undefined
}

/**
 * An account as a config edit would draft it: the shape the config-ux command
 * core (src/configux.ts) builds and validates before the edit exists. Same
 * contract as Account minus `main` - a draft with `credentials: undefined` IS
 * the main account (it uses the original store).
 */
export interface AccountDraft {
  /** Display name, exactly as the draft configures it. */
  readonly name: string
  /** The account's id: `mistral-vibe-<slug>` (a slug already prefixed is not double-prefixed); it keys the /connect card and the stored catalog. */
  readonly id: string
  /** The account's credential file (`~/.vibe/file_keyring.<slug>.json`); undefined for the main account. */
  readonly credentials: string | undefined
}

const DEFAULT_ACCOUNT: Account = {
  name: "Mistral Vibe",
  id: "mistral-vibe",
  main: true,
  namespace: undefined,
  credentials: undefined,
}

/** The reserved model-id namespace of the derived auto route. */
export const AUTO_NAMESPACE = "auto"

/** Slugify an account name: lowercase, non-alphanumeric runs collapse to single hyphens. */
export function accountSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

const accountId = (slug: string) => (slug.startsWith("mistral-vibe") ? slug : `mistral-vibe-${slug}`)

const credentialFile = (slug: string) => join(homedir(), ".vibe", `file_keyring.${slug}.json`)

function normalizeAccounts(input: { name?: string; main: boolean }[] | undefined): Account[] {
  // MERGE SEMANTICS: an accounts array never drops the original store's
  // account - when NO entry sets main: true, the default main account is
  // PREPENDED to the resolved list. An explicit main: true entry means the
  // user took over the main slot: no prepend.
  const entries: { name?: string | undefined; main: boolean }[] =
    input === undefined
      ? [DEFAULT_ACCOUNT]
      : input.some((account) => account.main)
        ? [...input]
        : [DEFAULT_ACCOUNT, ...input]
  // Name resolution comes FIRST so every later error can name its account:
  // an unnamed main: true entry IS the default main account; an unnamed
  // non-main entry is a loud config error with the real cause.
  const named: { name: string; main: boolean }[] = entries.map((account) => {
    if (account.name !== undefined) return { name: account.name, main: account.main }
    if (account.main) return { name: DEFAULT_ACCOUNT.name, main: true }
    throw new Error(
      'Every account needs a name - either name the account or mark it "main: true" to use the original ~/.vibe credential store.',
    )
  })
  const mains = named.filter((account) => account.main)
  if (mains.length > 1)
    throw new Error(
      `Only one account may set main: true (got ${mains.length}: "${mains.map((account) => account.name).join('", "')}"). ` +
        "The main account is the one that uses the original ~/.vibe credential store.",
    )
  const accounts: Account[] = named.map((account) => {
    const slug = accountSlug(account.name)
    return {
      name: account.name,
      id: accountId(slug),
      main: account.main,
      namespace: account.main ? undefined : slug,
      credentials: account.main ? undefined : credentialFile(slug),
    }
  })
  const seen = new Set<string>()
  for (const account of accounts) {
    if (account.namespace === AUTO_NAMESPACE)
      throw new Error(
        `The account name "${account.name}" derives the reserved namespace "auto" - that namespace belongs to the derived auto route. Rename the account.`,
      )
    if (seen.has(account.id))
      throw new Error(`Two accounts derive the same account id "${account.id}" - give them distinct names.`)
    seen.add(account.id)
  }
  return accounts
}

/**
 * Validate a NEW account name against the same rules normalizeAccounts
 * enforces at load time (the config-time rules): non-empty after trim, the
 * derived slug must not be the reserved auto namespace, no case-insensitive
 * duplicate name, no duplicate derived id. On success the draft carries the
 * derived id and the account's own credential-file path; a command-created
 * account is never the main account, so its credentials are always that path.
 * Never throws: the failure comes back as { ok: false, cause } with the real
 * reason, mirroring the normalizeAccounts error texts.
 */
export function validateNewAccountName(
  name: string,
  existing: readonly AccountDraft[],
): { ok: true; draft: AccountDraft } | { ok: false; cause: string } {
  const trimmed = name.trim()
  if (trimmed.length === 0)
    return { ok: false, cause: "The account name is empty after trimming - give the account a non-empty name." }
  const slug = accountSlug(trimmed)
  const id = accountId(slug)
  if (slug === AUTO_NAMESPACE)
    return {
      ok: false,
      cause: `The account name "${trimmed}" derives the reserved namespace "auto" - that namespace belongs to the derived auto route. Rename the account.`,
    }
  const duplicate = existing.find((account) => account.name.toLowerCase() === trimmed.toLowerCase())
  if (duplicate !== undefined)
    return {
      ok: false,
      cause: `An account named "${duplicate.name}" is already configured (names match case-insensitively) - pick a different name.`,
    }
  if (existing.some((account) => account.id === id))
    return { ok: false, cause: `Two accounts derive the same account id "${id}" - give them distinct names.` }
  return { ok: true, draft: { name: trimmed, id, credentials: credentialFile(slug) } }
}

export type ResolvedConfig = Readonly<
  Omit<z.infer<typeof PluginConfig>, "accounts"> & {
    accounts: readonly Account[]
    /** The derived auto route, present when 2+ accounts RESOLVE (a merged main counts). */
    auto: { readonly namespace: typeof AUTO_NAMESPACE } | undefined
  }
>

/**
 * The model id an account serves a catalog model under: the main account's
 * ids stay UNPREFIXED (they are the pre-namespace ids), every named account
 * prefixes its namespace - `<namespace>/<rawId>`. Pure and deterministic;
 * parseModelRef inverts it exactly.
 */
export function namespacedModelId(account: Account, rawId: string): string {
  return account.namespace === undefined ? rawId : `${account.namespace}/${rawId}`
}

/**
 * A parsed model reference: either a concrete account (with the raw catalog
 * model id) or the auto route (with the raw id the router offers on).
 */
export type ModelRef =
  | { readonly kind: "account"; readonly account: Account; readonly rawId: string }
  | { readonly kind: "auto"; readonly rawId: string }

/**
 * Parse a model reference against the RESOLVED account list. The routing
 * rule (deterministic, the inverse of namespacedModelId): the reference
 * splits at the FIRST "/" only; a head equal to a named account's namespace
 * routes to that account with the tail as the raw id; a head equal to the
 * auto namespace routes to the auto route when it is configured; anything
 * else (no slash, an unknown head, an auto head without the auto route) is
 * the MAIN account's reference with the WHOLE original string as the raw id
 * - never a silent drop. The main account must be present: pass
 * resolveConfig().accounts (it always carries one).
 */
export function parseModelRef(
  model: string,
  accounts: readonly Account[],
  auto: { readonly namespace: string } | undefined,
): ModelRef {
  const main = accounts.find((account) => account.main)
  if (!main)
    throw new Error(
      "parseModelRef requires the resolved account list with the main account present (resolveConfig().accounts).",
    )
  const slash = model.indexOf("/")
  if (slash === -1) return { kind: "account", account: main, rawId: model }
  const head = model.slice(0, slash)
  const rawId = model.slice(slash + 1)
  const named = accounts.find((account) => account.namespace === head)
  if (named) return { kind: "account", account: named, rawId }
  if (auto !== undefined && head === auto.namespace) return { kind: "auto", rawId }
  return { kind: "account", account: main, rawId: model }
}

/** Resolve the plugin configuration from opencode.json options alone. */
export function resolveConfig(options: unknown): ResolvedConfig {
  const parsed = PluginConfig.parse(options ?? {})
  const accounts = Object.freeze(normalizeAccounts(parsed.accounts))
  const auto: ResolvedConfig["auto"] = accounts.length >= 2 ? Object.freeze({ namespace: AUTO_NAMESPACE }) : undefined
  return Object.freeze({ ...parsed, accounts, auto })
}
