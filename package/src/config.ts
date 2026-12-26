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
   * Mistral Vibe accounts, ALL named: every account is one provider with its
   * own credential file (`~/.vibe/file_keyring.<slug>.json`) and its own
   * model namespace (`<slug>/<model>`). Absent or empty = zero accounts: the
   * plugin serves no models until an account is added. The name "main" is
   * reserved and rejected - the main concept is gone.
   */
  accounts: z.array(z.strictObject({ name: z.string().trim().min(1) })).optional(),
  /** Show a toast when an account's Vibe credential dies with the reauthentication_required cause; default: true. */
  credentialToast: z.boolean().default(true),
})

/** A normalized Mistral Vibe account: one named provider, one credential store of its own. */
export interface Account {
  /** Display name, exactly as configured. */
  readonly name: string
  /** The account's id: `mistral-vibe-<slug>` (a slug already prefixed is not double-prefixed); it keys the /connect card and the stored catalog. */
  readonly id: string
  /**
   * The account's model-id namespace, ALWAYS the slug: every model id is
   * `<namespace>/<rawId>`. Reserved namespace: "auto".
   */
  readonly namespace: string
  /** The account's own credential file (`~/.vibe/file_keyring.<slug>.json`). */
  readonly credentials: string
}

/**
 * An account as a config edit would draft it: the shape the config-ux command
 * core (src/configux.ts) builds and validates before the edit exists. Same
 * contract as Account minus the namespace field - the draft always carries
 * the account's own credential-file path.
 */
export interface AccountDraft {
  /** Display name, exactly as the draft configures it. */
  readonly name: string
  /** The account's id: `mistral-vibe-<slug>` (a slug already prefixed is not double-prefixed); it keys the /connect card and the stored catalog. */
  readonly id: string
  /** The account's own credential file (`~/.vibe/file_keyring.<slug>.json`). */
  readonly credentials: string
}

/** The reserved model-id namespace of the derived auto route. */
export const AUTO_NAMESPACE = "auto"

/** The reserved account name: the main concept is gone, no account is ever called "main". */
const RESERVED_NAME = "main"

/** Slugify an account name: lowercase, non-alphanumeric runs collapse to single hyphens. */
export function accountSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

const accountId = (slug: string) => (slug.startsWith("mistral-vibe") ? slug : `mistral-vibe-${slug}`)

const credentialFile = (slug: string) => join(homedir(), ".vibe", `file_keyring.${slug}.json`)

/**
 * The account's own Vibe home (`~/.vibe/accounts/<slug>`, the same slug
 * derivation the credential store uses): injected as VIBE_HOME into every
 * bridge and login child so the account's OIDC SESSION slot
 * (`oidc_tokens.sealed.json` under the home) is isolated per account -
 * the per-account session isolation the store-level design intended. The
 * credential STORE stays under VIBE_FILE_KEYRING_PATH (an absolute path
 * FileKeyring never resolves through VIBE_HOME) and the crash dump stays at
 * the vibe CLI's hardcoded `~/.vibe` root (unaffected by VIBE_HOME), so this
 * home isolates exactly the session slot and nothing else.
 */
export const accountHome = (slug: string) => join(homedir(), ".vibe", "accounts", slug)

// The all-named migration errors, verbatim from the design: they name the
// removal AND the migration, never a generic mask.
const REJECT_MAIN_ERROR = `The "main" flag is removed: every account is a named account with its own credential store (~/.vibe/file_keyring.<slug>.json) and its own model namespace (<slug>/<model>). Remove "main": true from the entry and keep its name. The plugin never writes the original ~/.vibe/file_keyring.json - it reads it only to copy the sealing key into an account store that lacks it (the split-store repair), and otherwise that file stays the vibe CLI's own store.`

const UNNAMED_ENTRY_ERROR = `Every account entry needs a name - the unnamed main entry disappeared with the main concept. Name the account; the name derives its store file_keyring.<slug>.json and its <slug>/<model> namespace.`

const reservedNameError = (name: string): string =>
  `The account name "${name}" is reserved and rejected: the main concept is gone and every account is a named account with its own store. Choose a different name.`

/**
 * The all-named migration gate, run BEFORE PluginConfig.parse: a legacy
 * `main` own-property or an unnamed entry would otherwise die on zod's
 * generic "Unrecognized key" text, and stripping `main: true` would silently
 * re-mean a former main account as a named account whose own store does not
 * exist yet - so this check throws the migration-naming error instead.
 * Non-object entries and a non-array `accounts` are left to zod's validation.
 */
function rejectLegacyAccounts(options: unknown): void {
  const raw = typeof options === "object" && options !== null ? (options as { accounts?: unknown }).accounts : undefined
  if (!Array.isArray(raw)) return
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue
    const record = entry as Record<string, unknown>
    if (Object.hasOwn(record, "main")) throw new Error(REJECT_MAIN_ERROR)
    if (record.name === undefined) throw new Error(UNNAMED_ENTRY_ERROR)
    if (typeof record.name === "string" && accountSlug(record.name) === RESERVED_NAME)
      throw new Error(reservedNameError(record.name))
  }
}

function normalizeAccounts(input: { name: string }[] | undefined): Account[] {
  // ALL-NAMED: every entry maps to its own slug namespace and its own
  // credential store; nothing is ever prepended and no account is special.
  const accounts: Account[] = (input ?? []).map((account) => {
    const slug = accountSlug(account.name)
    return {
      name: account.name,
      id: accountId(slug),
      namespace: slug,
      credentials: credentialFile(slug),
    }
  })
  const seen = new Set<string>()
  for (const account of accounts) {
    if (account.namespace === AUTO_NAMESPACE)
      throw new Error(
        `The account name "${account.name}" derives the reserved namespace "auto" - that namespace belongs to the derived auto route. Rename the account.`,
      )
    if (account.namespace === RESERVED_NAME) throw new Error(reservedNameError(account.name))
    if (seen.has(account.id))
      throw new Error(`Two accounts derive the same account id "${account.id}" - give them distinct names.`)
    seen.add(account.id)
  }
  return accounts
}

/**
 * Validate a NEW account name against the same rules normalizeAccounts
 * enforces at load time (the config-time rules): non-empty after trim, the
 * derived slug must not be the reserved auto namespace or the reserved name
 * "main", no case-insensitive duplicate name, no duplicate derived id. On
 * success the draft carries the derived id and the account's own
 * credential-file path. Never throws: the failure comes back as
 * { ok: false, cause } with the real reason, mirroring the normalizeAccounts
 * error texts.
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
  if (slug === RESERVED_NAME) return { ok: false, cause: reservedNameError(trimmed) }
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
    /** The derived auto route, present when 2+ accounts are configured. */
    auto: { readonly namespace: typeof AUTO_NAMESPACE } | undefined
  }
>

/**
 * The model id an account serves a catalog model under: ALWAYS the account's
 * namespace-prefixed id - `<namespace>/<rawId>` (every account is named,
 * there is no unprefixed case). Pure and deterministic; parseModelRef
 * inverts it exactly.
 */
export function namespacedModelId(account: Account, rawId: string): string {
  return `${account.namespace}/${rawId}`
}

/**
 * A parsed model reference: either a concrete account (with the raw catalog
 * model id) or the auto route (with the raw id the router offers on).
 */
export type ModelRef =
  | { readonly kind: "account"; readonly account: Account; readonly rawId: string }
  | { readonly kind: "auto"; readonly rawId: string }

/** The configured namespaces rendered for the parseModelRef error texts; empty gets the add-first pointer. */
const namespacesRendered = (accounts: readonly Account[]): string =>
  accounts.length === 0
    ? "none - add an account first with /opencode-mistral-vibe:accounts add <name>"
    : accounts.map((account) => account.namespace).join(", ")

const unprefixedRefError = (model: string, accounts: readonly Account[]): string =>
  `Model reference "${model}" has no account namespace: the main account is gone and every account is named, so a reference must be <slug>/<model> (configured namespaces: ${namespacesRendered(accounts)}) or auto/<model> through the mistral-vibe-auto route when 2+ accounts are configured. Update the reference where it is written (the opencode.json model field, per-agent models, compaction model).`

const unknownNamespaceError = (model: string, head: string, accounts: readonly Account[]): string =>
  `Model reference "${model}" names the unknown account namespace "${head}": configured namespaces are ${namespacesRendered(accounts)} (plus auto when 2+ accounts are configured). Update the reference where it is written.`

const autoWithoutRouteError = (model: string, accounts: readonly Account[]): string =>
  `Model reference "${model}" uses the auto namespace, but the auto route needs 2+ configured accounts (currently ${accounts.length}). Add another account or use a <slug>/<model> reference.`

/**
 * Parse a model reference against the RESOLVED account list. The routing
 * rule (deterministic, the inverse of namespacedModelId): the reference
 * splits at the FIRST "/" only; a head equal to a configured account's
 * namespace routes to that account with the tail as the raw id; a head
 * equal to the auto namespace routes to the auto route when it is
 * configured, else the auto-without-route error; anything else (no slash,
 * an unknown head) is a LOUD error naming the configured namespaces and the
 * auto route - never a silent drop and never a fallback. An empty account
 * list is valid: every reference then fails loudly.
 */
export function parseModelRef(
  model: string,
  accounts: readonly Account[],
  auto: { readonly namespace: string } | undefined,
): ModelRef {
  const slash = model.indexOf("/")
  if (slash === -1) throw new Error(unprefixedRefError(model, accounts))
  const head = model.slice(0, slash)
  const rawId = model.slice(slash + 1)
  const named = accounts.find((account) => account.namespace === head)
  if (named) return { kind: "account", account: named, rawId }
  if (auto !== undefined && head === auto.namespace) return { kind: "auto", rawId }
  if (head === AUTO_NAMESPACE) throw new Error(autoWithoutRouteError(model, accounts))
  throw new Error(unknownNamespaceError(model, head, accounts))
}

/** Resolve the plugin configuration from opencode.json options alone. */
export function resolveConfig(options: unknown): ResolvedConfig {
  rejectLegacyAccounts(options)
  const parsed = PluginConfig.parse(options ?? {})
  const accounts = Object.freeze(normalizeAccounts(parsed.accounts))
  const auto: ResolvedConfig["auto"] = accounts.length >= 2 ? Object.freeze({ namespace: AUTO_NAMESPACE }) : undefined
  return Object.freeze({ ...parsed, accounts, auto })
}
