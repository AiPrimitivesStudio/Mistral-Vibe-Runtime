import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  AUTO_NAMESPACE,
  namespacedModelId,
  parseModelRef,
  resolveConfig,
  validateNewAccountName,
} from "../src/config.ts"

// The ONLY configuration surface is opencode.json plugin options
// ("plugins": [{ "package": ..., "options": {...} }]) resolved from
// context.options. Env vars are not supported: no overrides, no aliases,
// no compat shims (plan-config-and-notifications.md).

// Verbatim error texts from the all-named design (sections 1-2), asserted
// byte-exact so a wording drift fails loudly. One rendering choice the
// design leaves open: the ${namespaces} list is the account namespaces,
// comma-joined plain (the empty-list rendering is pinned by the design).
const REJECT_MAIN = `The "main" flag is removed: every account is a named account with its own credential store (~/.vibe/file_keyring.<slug>.json) and its own model namespace (<slug>/<model>). Remove "main": true from the entry and keep its name. The plugin never writes the original ~/.vibe/file_keyring.json - it reads it only to copy the sealing key into an account store that lacks it (the split-store repair), and otherwise that file stays the vibe CLI's own store.`

const UNNAMED_ENTRY = `Every account entry needs a name - the unnamed main entry disappeared with the main concept. Name the account; the name derives its store file_keyring.<slug>.json and its <slug>/<model> namespace.`

const reservedNameError = (name) =>
  `The account name "${name}" is reserved and rejected: the main concept is gone and every account is a named account with its own store. Choose a different name.`

const unprefixedRefError = (model, namespaces) =>
  `Model reference "${model}" has no account namespace: the main account is gone and every account is named, so a reference must be <slug>/<model> (configured namespaces: ${namespaces}) or auto/<model> through the mistral-vibe-auto route when 2+ accounts are configured. Update the reference where it is written (the opencode.json model field, per-agent models, compaction model).`

const unknownNamespaceError = (model, head, namespaces) =>
  `Model reference "${model}" names the unknown account namespace "${head}": configured namespaces are ${namespaces} (plus auto when 2+ accounts are configured). Update the reference where it is written.`

const autoWithoutRouteError = (model, accounts) =>
  `Model reference "${model}" uses the auto namespace, but the auto route needs 2+ configured accounts (currently ${accounts.length}). Add another account or use a <slug>/<model> reference.`

const NONE_RENDERING = "none - add an account first with /opencode-mistral-vibe:accounts add <name>"

test("resolveConfig() applies the documented defaults", () => {
  const config = resolveConfig({})
  assert.equal(config.prewarm, true)
  assert.equal(config.autoInstall, true)
  assert.equal(config.updateCheck, true)
  assert.equal(config.python, undefined)
  assert.equal(config.vibePath, undefined)
  assert.equal(config.uv, undefined)
  assert.equal(config.basePython, undefined)
})

test("resolveConfig() honors explicit options over defaults", () => {
  const config = resolveConfig({
    python: "/custom/python",
    vibePath: "/custom/vibe",
    uv: "/custom/uv",
    basePython: "/custom/base-python",
    prewarm: false,
    autoInstall: false,
    updateCheck: false,
  })
  assert.equal(config.python, "/custom/python")
  assert.equal(config.vibePath, "/custom/vibe")
  assert.equal(config.uv, "/custom/uv")
  assert.equal(config.basePython, "/custom/base-python")
  assert.equal(config.prewarm, false)
  assert.equal(config.autoInstall, false)
  assert.equal(config.updateCheck, false)
})

test("resolveConfig() accepts missing input (setup may receive no options)", () => {
  assert.equal(resolveConfig(undefined).prewarm, true)
})

test("resolveConfig() rejects unknown option keys - no legacy aliases, no env shims", () => {
  // The removed env var names are NOT accepted as option aliases.
  assert.throws(
    () => resolveConfig({ OPENCODE_VIBE_PYTHON: "/x" }),
    (error) => error.issues?.some((issue) => issue.keys?.includes("OPENCODE_VIBE_PYTHON")),
  )
  assert.throws(() => resolveConfig({ bogus: true }))
})

test("resolveConfig() rejects wrong types", () => {
  assert.throws(() => resolveConfig({ prewarm: "yes" }))
  assert.throws(() => resolveConfig({ python: 3 }))
  assert.throws(() => resolveConfig({ autoInstall: "off" }))
})

test("resolveConfig() returns a frozen config", () => {
  const config = resolveConfig({})
  assert.equal(Object.isFrozen(config), true)
  assert.throws(() => {
    "use strict"
    config.prewarm = false
  })
})

test("config.ts never reads the environment - options and defaults are the only configuration path", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/config.ts", import.meta.url)), "utf8")
  assert.equal(/process\.env/.test(source), false)
})

// --- accounts schema (all-named: the accounts-own-stores design, section 1) ---

test("resolveConfig() with ABSENT accounts resolves zero accounts and no auto route", () => {
  const config = resolveConfig({})
  assert.deepEqual(config.accounts, [])
  assert.equal(Object.isFrozen(config.accounts), true)
  assert.equal(config.auto, undefined)
})

test("resolveConfig() with an EMPTY accounts list also resolves zero accounts and no auto route", () => {
  const config = resolveConfig({ accounts: [] })
  assert.deepEqual(config.accounts, [])
  assert.equal(Object.isFrozen(config.accounts), true)
  assert.equal(config.auto, undefined)
})

test("resolveConfig() rejects a main own-property with the migration-naming error, never a silent strip", () => {
  assert.throws(
    () => resolveConfig({ accounts: [{ name: "Green", main: true }, { name: "Yellow" }] }),
    (error) => error.message === REJECT_MAIN,
  )
  // Any main own-property is rejected, even main: false - the key itself is the legacy shape.
  assert.throws(
    () => resolveConfig({ accounts: [{ name: "Green", main: false }] }),
    (error) => error.message === REJECT_MAIN,
  )
})

test("an unnamed entry fails LOUDLY with the migration-naming error", () => {
  assert.throws(
    () => resolveConfig({ accounts: [{ name: "Yellow" }, {}] }),
    (error) => error.message === UNNAMED_ENTRY,
  )
  assert.throws(
    () => resolveConfig({ accounts: [{ name: undefined }] }),
    (error) => error.message === UNNAMED_ENTRY,
  )
})

test("the account name main is reserved and rejected at load time", () => {
  assert.throws(
    () => resolveConfig({ accounts: [{ name: "main" }, { name: "Work" }] }),
    (error) => error.message === reservedNameError("main"),
  )
  // Mirrors the reserved auto namespace: the check runs on the derived slug, so any casing that slugs to main is rejected too.
  assert.throws(
    () => resolveConfig({ accounts: [{ name: "Main" }] }),
    (error) => error.message === reservedNameError("Main"),
  )
})

test("resolveConfig() derives ids and credential files from account names", () => {
  const config = resolveConfig({ accounts: [{ name: "Mistral Vibe (Work)" }] })
  assert.equal(config.accounts.length, 1)
  const [work] = config.accounts
  assert.equal(work.id, "mistral-vibe-work", "a slug already starting with mistral-vibe is not double-prefixed")
  assert.equal(work.namespace, "mistral-vibe-work")
  assert.match(
    work.credentials,
    /[\\/]file_keyring\.mistral-vibe-work\.json$/,
    "credential file named by the slug, beside the original",
  )
  assert.ok(work.credentials.includes(".vibe"), "the credential file lives in ~/.vibe")
})

test("resolveConfig() prefixes short account names for the provider id - and prepends NOTHING", () => {
  const config = resolveConfig({ accounts: [{ name: "Work" }] })
  assert.equal(config.accounts.length, 1, "exactly the configured entries, nothing prepended - every account is named")
  const work = config.accounts[0]
  assert.equal(work.id, "mistral-vibe-work")
  assert.equal(work.namespace, "work")
  assert.match(work.credentials, /file_keyring\.work\.json$/)
})

// --- the normalized Account shape (all-named, no main field) ---

test("the normalized Account shape: every account carries its namespace and its own credential store, no main field", () => {
  const config = resolveConfig({ accounts: [{ name: "Green" }, { name: "Yellow" }] })
  assert.deepEqual(config.accounts, [
    {
      name: "Green",
      id: "mistral-vibe-green",
      namespace: "green",
      credentials: join(homedir(), ".vibe", "file_keyring.green.json"),
    },
    {
      name: "Yellow",
      id: "mistral-vibe-yellow",
      namespace: "yellow",
      credentials: join(homedir(), ".vibe", "file_keyring.yellow.json"),
    },
  ])
  for (const account of config.accounts) {
    assert.equal(typeof account.namespace, "string", "namespace is always defined (the slug)")
    assert.equal(typeof account.credentials, "string", "credentials is always defined (the account's own store)")
    assert.equal("main" in account, false, "the main field is gone from the Account shape")
    assert.equal(account.main, undefined)
  }
})

test("resolveConfig() rejects duplicate derived provider ids loudly", () => {
  assert.throws(
    () => resolveConfig({ accounts: [{ name: "Work" }, { name: "mistral vibe work" }] }),
    (error) => /mistral-vibe-work/.test(error.message),
  )
})

test("resolveConfig() rejects blank account names", () => {
  assert.throws(() => resolveConfig({ accounts: [{ name: "  " }] }))
})

// --- the derived auto route (2+ configured accounts) ---

test("AUTO_NAMESPACE is the reserved auto namespace", async () => {
  const { AUTO_NAMESPACE: imported } = await import("../src/config.ts")
  assert.equal(imported, "auto")
  assert.equal(AUTO_NAMESPACE, "auto")
})

test("the auto route is absent with exactly 1 resolved account", () => {
  const config = resolveConfig({ accounts: [{ name: "Work" }] })
  assert.equal(config.accounts.length, 1)
  assert.equal(config.auto, undefined)
})

test("the auto route appears with 2 resolved accounts, as the auto namespace", () => {
  const config = resolveConfig({ accounts: [{ name: "Work" }, { name: "Personal" }] })
  assert.deepEqual(config.auto, { namespace: "auto" })
  assert.equal(Object.isFrozen(config.auto), true)
})

test("the auto route stays present with 3 resolved accounts", () => {
  const config = resolveConfig({ accounts: [{ name: "Work" }, { name: "Personal" }, { name: "Gravity" }] })
  assert.deepEqual(config.auto, { namespace: "auto" })
})

test("an account whose slug is auto is rejected loudly: the namespace is reserved for the auto route", () => {
  assert.throws(
    () => resolveConfig({ accounts: [{ name: "Work" }, { name: "Auto" }] }),
    (error) => /reserved/.test(error.message) && /namespace "auto"/.test(error.message),
  )
  assert.throws(
    () => resolveConfig({ accounts: [{ name: "Auto" }] }),
    (error) => /reserved/.test(error.message) && /namespace "auto"/.test(error.message),
  )
})

test("an account literally named mistral-vibe-auto is allowed: its slug is not the reserved auto namespace", () => {
  const config = resolveConfig({ accounts: [{ name: "Work" }, { name: "mistral-vibe-auto" }] })
  const named = config.accounts[1]
  assert.equal(named.id, "mistral-vibe-auto", "the id derivation keeps today's form")
  assert.equal(named.namespace, "mistral-vibe-auto")
})

test("the resolved config stays frozen with the auto route present", () => {
  const config = resolveConfig({ accounts: [{ name: "Work" }, { name: "Personal" }] })
  assert.equal(Object.isFrozen(config), true)
  assert.throws(() => {
    "use strict"
    config.auto = undefined
  })
  assert.throws(() => {
    "use strict"
    config.accounts.push({ name: "sneaky" })
  })
})

// --- the routing helpers (all-named: the accounts-own-stores design, section 2) ---

test("parseModelRef: the truth table (every account is named, no fallbacks)", () => {
  const config = resolveConfig({ accounts: [{ name: "Green" }, { name: "Yellow" }] })
  const accounts = config.accounts
  const yellow = accounts.find((account) => account.namespace === "yellow")
  // A named namespace head routes to that account, the tail is the raw id.
  assert.deepEqual(parseModelRef("yellow/mistral-medium-3.5", accounts, config.auto), {
    kind: "account",
    account: yellow,
    rawId: "mistral-medium-3.5",
  })
  // The auto head with the auto route configured: the auto router.
  assert.deepEqual(parseModelRef("auto/mistral-medium-3.5", accounts, config.auto), {
    kind: "auto",
    rawId: "mistral-medium-3.5",
  })
  // The split happens at the FIRST slash only; the tail is whatever follows.
  assert.deepEqual(parseModelRef("yellow/a/b", accounts, config.auto), {
    kind: "account",
    account: yellow,
    rawId: "a/b",
  })
})

test("parseModelRef: a no-slash reference fails LOUDLY naming the configured namespaces", () => {
  const config = resolveConfig({ accounts: [{ name: "Green" }, { name: "Yellow" }] })
  assert.throws(
    () => parseModelRef("mistral-medium-3.5", config.accounts, config.auto),
    (error) => error.message === unprefixedRefError("mistral-medium-3.5", "green, yellow"),
  )
})

test("parseModelRef: an unknown namespace head fails LOUDLY, never an auto-route and never a fallback", () => {
  const config = resolveConfig({ accounts: [{ name: "Green" }, { name: "Yellow" }] })
  assert.throws(
    () => parseModelRef("ghost/mistral-medium-3.5", config.accounts, config.auto),
    (error) => error.message === unknownNamespaceError("ghost/mistral-medium-3.5", "ghost", "green, yellow"),
  )
})

test("parseModelRef: the auto head without the auto route fails LOUDLY naming the account count", () => {
  const two = resolveConfig({ accounts: [{ name: "Green" }, { name: "Yellow" }] })
  // The route exists at 2+ accounts; a caller passing auto: undefined still gets the loud error.
  assert.throws(
    () => parseModelRef("auto/x", two.accounts, undefined),
    (error) => error.message === autoWithoutRouteError("auto/x", two.accounts),
  )
  const one = resolveConfig({ accounts: [{ name: "Green" }] })
  assert.throws(
    () => parseModelRef("auto/x", one.accounts, one.auto),
    (error) => error.message === autoWithoutRouteError("auto/x", one.accounts),
  )
})

test("parseModelRef against an EMPTY account list fails LOUDLY with the add-first pointer", () => {
  // Zero accounts is a valid resolution; every reference then fails via the loud paths.
  assert.throws(
    () => parseModelRef("mistral-medium-3.5", [], undefined),
    (error) => error.message === unprefixedRefError("mistral-medium-3.5", NONE_RENDERING),
  )
  assert.throws(
    () => parseModelRef("ghost/mistral-medium-3.5", [], undefined),
    (error) => error.message === unknownNamespaceError("ghost/mistral-medium-3.5", "ghost", NONE_RENDERING),
  )
})

test("namespacedModelId: EVERY account's id is namespace-prefixed, <slug>/<rawId>", () => {
  const config = resolveConfig({ accounts: [{ name: "Green" }, { name: "Yellow" }] })
  for (const account of config.accounts) {
    assert.equal(namespacedModelId(account, "mistral-medium-3.5"), `${account.namespace}/mistral-medium-3.5`)
  }
  assert.equal(namespacedModelId(config.accounts[0], "mistral-medium-3.5"), "green/mistral-medium-3.5")
})

test("namespacedModelId and parseModelRef round-trip for every account", () => {
  const config = resolveConfig({ accounts: [{ name: "Green" }, { name: "Yellow" }] })
  for (const account of config.accounts) {
    const parsed = parseModelRef(namespacedModelId(account, "mistral-medium-3.5"), config.accounts, config.auto)
    assert.deepEqual(parsed, { kind: "account", account, rawId: "mistral-medium-3.5" })
  }
})

test("validateNewAccountName rejects the reserved name main on the command path too", () => {
  const result = validateNewAccountName("main", [])
  assert.equal(result.ok, false)
  assert.equal(result.cause, reservedNameError("main"))
  const cased = validateNewAccountName("Main", [])
  assert.equal(cased.ok, false)
  assert.equal(cased.cause, reservedNameError("Main"))
})
