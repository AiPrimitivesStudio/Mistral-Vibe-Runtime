import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { AUTO_NAMESPACE, namespacedModelId, parseModelRef, resolveConfig } from "../src/config.ts"

// The ONLY configuration surface is opencode.json plugin options
// ("plugins": [{ "package": ..., "options": {...} }]) resolved from
// context.options. Env vars are not supported: no overrides, no aliases,
// no compat shims (plan-config-and-notifications.md).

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

// --- accounts schema (multi-account, plan-multi-account.md T2) ---

test("resolveConfig() with no accounts yields the single default account (bit-for-bit today)", () => {
  const config = resolveConfig({})
  assert.equal(config.accounts.length, 1)
  const [account] = config.accounts
  assert.equal(account.name, "Mistral Vibe")
  assert.equal(account.id, "mistral-vibe")
  assert.equal(account.main, true)
  assert.equal(account.credentials, undefined, "the default account uses the ORIGINAL store - no derived file")
})

test("resolveConfig() derives ids and credential files from account names", () => {
  const config = resolveConfig({ accounts: [{ name: "Mistral Vibe", main: true }, { name: "Mistral Vibe (Work)" }] })
  assert.equal(config.accounts.length, 2)
  const [main, work] = config.accounts
  assert.equal(main.id, "mistral-vibe")
  assert.equal(main.main, true)
  assert.equal(main.credentials, undefined)
  assert.equal(work.id, "mistral-vibe-work", "a slug already starting with mistral-vibe is not double-prefixed")
  assert.equal(work.main, false)
  assert.match(
    work.credentials,
    /[\\/]file_keyring\.mistral-vibe-work\.json$/,
    "credential file named by the slug, beside the original",
  )
  assert.ok(work.credentials.includes(".vibe"), "the credential file lives next to the original in ~/.vibe")
})

test("resolveConfig() prefixes short account names for the provider id", () => {
  const config = resolveConfig({ accounts: [{ name: "Work" }] })
  assert.equal(config.accounts.length, 2, "the default main account is merged in front of the named one")
  const work = config.accounts[1]
  assert.equal(work.id, "mistral-vibe-work")
  assert.match(work.credentials, /file_keyring\.work\.json$/)
})

// --- merge semantics (v2 single-provider plan slice 1) ---

test("accounts without an explicit main merge the default main account in front", () => {
  const config = resolveConfig({ accounts: [{ name: "Yellow" }] })
  assert.deepEqual(
    config.accounts.map((account) => [account.name, account.main, account.namespace]),
    [
      ["Mistral Vibe", true, undefined],
      ["Yellow", false, "yellow"],
    ],
  )
})

test("an accounts array REPLACES nothing: the implicit default is never lost to the merge", () => {
  // The footgun: `[{ name: "Yellow" }]` alone must never drop the original
  // ~/.vibe store's account from the resolution.
  const config = resolveConfig({ accounts: [{ name: "Yellow" }] })
  const main = config.accounts.find((account) => account.main)
  assert.ok(main, "the default main account survives the merge")
  assert.equal(main.credentials, undefined, "the merged main keeps the ORIGINAL store (no derived credential file)")
})

test("an explicit main: true entry means NO prepend - the explicit entry IS the main", () => {
  const config = resolveConfig({ accounts: [{ name: "Mistral Vibe", main: true }, { name: "Yellow" }] })
  assert.equal(config.accounts.length, 2, "exactly the configured entries, nothing prepended")
  assert.deepEqual(
    config.accounts.map((account) => account.name),
    ["Mistral Vibe", "Yellow"],
  )
  assert.equal(config.accounts.filter((account) => account.main).length, 1)
})

test("an unnamed main: true entry defaults its name to Mistral Vibe", () => {
  const config = resolveConfig({ accounts: [{ main: true }, { name: "Yellow" }] })
  const main = config.accounts.find((account) => account.main)
  assert.equal(main.name, "Mistral Vibe")
  assert.equal(main.id, "mistral-vibe")
  assert.equal(main.credentials, undefined)
  assert.equal(main.namespace, undefined)
})

test("an unnamed non-main account fails LOUDLY with the real cause", () => {
  assert.throws(
    () => resolveConfig({ accounts: [{ name: "Yellow" }, {}] }),
    (error) => /name/.test(error.message) && /main: true/.test(error.message),
  )
})

test("the namespace field: undefined for the main account, the slug for named accounts", () => {
  const config = resolveConfig({ accounts: [{ name: "Mistral Vibe", main: true }, { name: "Mistral Vibe (Work)" }] })
  assert.equal(config.accounts[0].namespace, undefined, "the main account has no namespace")
  assert.equal(config.accounts[1].namespace, "mistral-vibe-work")
  const merged = resolveConfig({ accounts: [{ name: "Yellow" }] })
  assert.equal(merged.accounts[0].namespace, undefined, "the merged default main has no namespace")
  assert.equal(merged.accounts[1].namespace, "yellow")
})

test("resolveConfig() rejects duplicate derived provider ids loudly", () => {
  assert.throws(
    () => resolveConfig({ accounts: [{ name: "Work" }, { name: "mistral vibe work" }] }),
    (error) => /mistral-vibe-work/.test(error.message),
  )
})

test("resolveConfig() rejects more than one main account loudly", () => {
  assert.throws(
    () =>
      resolveConfig({
        accounts: [
          { name: "A", main: true },
          { name: "B", main: true },
        ],
      }),
    (error) => /main/.test(error.message),
  )
})

test("resolveConfig() rejects an empty accounts list loudly", () => {
  assert.throws(() => resolveConfig({ accounts: [] }))
})

test("resolveConfig() rejects blank account names", () => {
  assert.throws(() => resolveConfig({ accounts: [{ name: "  " }] }))
})

// --- the derived auto route (v2 single-provider plan slice 1) ---

test("AUTO_NAMESPACE is the reserved auto namespace", async () => {
  const { AUTO_NAMESPACE: imported } = await import("../src/config.ts")
  assert.equal(imported, "auto")
  assert.equal(AUTO_NAMESPACE, "auto")
})

test("the auto route is absent with 0 accounts (the default single account)", () => {
  const config = resolveConfig({})
  assert.equal(config.accounts.length, 1)
  assert.equal(config.auto, undefined)
})

test("the auto route is absent with exactly 1 resolved account", () => {
  const config = resolveConfig({ accounts: [{ name: "Work", main: true }] })
  assert.equal(config.accounts.length, 1)
  assert.equal(config.auto, undefined)
})

test("the auto route appears with 2 resolved accounts, as the auto namespace", () => {
  const config = resolveConfig({ accounts: [{ name: "Mistral Vibe", main: true }, { name: "Work" }] })
  assert.deepEqual(config.auto, { namespace: "auto" })
  assert.equal(Object.isFrozen(config.auto), true)
})

test("the auto route stays present with 3 resolved accounts", () => {
  const config = resolveConfig({
    accounts: [{ name: "Mistral Vibe", main: true }, { name: "Work" }, { name: "Personal" }],
  })
  assert.deepEqual(config.auto, { namespace: "auto" })
})

test("the auto route derives from the RESOLVED list: a merged main counts", () => {
  const config = resolveConfig({ accounts: [{ name: "Work" }] })
  assert.equal(config.accounts.length, 2, "main merged + Work")
  assert.deepEqual(config.auto, { namespace: "auto" })
})

test("an account whose slug is auto is rejected loudly: the namespace is reserved for the auto route", () => {
  assert.throws(
    () => resolveConfig({ accounts: [{ name: "Mistral Vibe", main: true }, { name: "Auto" }] }),
    (error) => /reserved/.test(error.message) && /namespace "auto"/.test(error.message),
  )
  assert.throws(
    () => resolveConfig({ accounts: [{ name: "Auto" }] }),
    (error) => /reserved/.test(error.message) && /namespace "auto"/.test(error.message),
  )
})

test("an account literally named mistral-vibe-auto is allowed: its slug is not the reserved auto namespace", () => {
  const config = resolveConfig({ accounts: [{ name: "Mistral Vibe", main: true }, { name: "mistral-vibe-auto" }] })
  const named = config.accounts[1]
  assert.equal(named.id, "mistral-vibe-auto", "the id derivation keeps today's form")
  assert.equal(named.namespace, "mistral-vibe-auto")
})

test("the resolved config stays frozen with the auto route present", () => {
  const config = resolveConfig({ accounts: [{ name: "Mistral Vibe", main: true }, { name: "Work" }] })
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

// --- the routing helpers (v2 single-provider plan slice 1) ---

test("parseModelRef: the truth table", () => {
  const config = resolveConfig({ accounts: [{ name: "Mistral Vibe", main: true }, { name: "Yellow" }] })
  const accounts = config.accounts
  const main = accounts.find((account) => account.main)
  const yellow = accounts.find((account) => account.namespace === "yellow")
  // No slash: the main account, the whole string as the raw id.
  assert.deepEqual(parseModelRef("mistral-medium-3.5", accounts, config.auto), {
    kind: "account",
    account: main,
    rawId: "mistral-medium-3.5",
  })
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
  // The auto head WITHOUT the auto route configured: deterministic fallback to
  // the main account with the WHOLE original string (never a silent drop).
  assert.deepEqual(parseModelRef("auto/x", accounts, undefined), {
    kind: "account",
    account: main,
    rawId: "auto/x",
  })
  // A head matching no namespace: the main account, the whole string.
  assert.deepEqual(parseModelRef("ghost/mistral-medium-3.5", accounts, config.auto), {
    kind: "account",
    account: main,
    rawId: "ghost/mistral-medium-3.5",
  })
  // The split happens at the FIRST slash only; the tail is whatever follows.
  assert.deepEqual(parseModelRef("yellow/a/b", accounts, config.auto), {
    kind: "account",
    account: yellow,
    rawId: "a/b",
  })
})

test("parseModelRef requires the resolved account list (the main account must be present)", () => {
  assert.throws(() => parseModelRef("mistral-medium-3.5", [], undefined), /main/)
})

test("namespacedModelId: the main account's ids stay unprefixed, named accounts get namespace/rawId", () => {
  const config = resolveConfig({ accounts: [{ name: "Mistral Vibe", main: true }, { name: "Yellow" }] })
  const [main, yellow] = config.accounts
  assert.equal(namespacedModelId(main, "mistral-medium-3.5"), "mistral-medium-3.5")
  assert.equal(namespacedModelId(yellow, "mistral-medium-3.5"), "yellow/mistral-medium-3.5")
})

test("namespacedModelId and parseModelRef round-trip", () => {
  const config = resolveConfig({ accounts: [{ name: "Mistral Vibe", main: true }, { name: "Yellow" }] })
  const accounts = config.accounts
  const yellow = accounts.find((account) => account.namespace === "yellow")
  const parsed = parseModelRef(namespacedModelId(yellow, "mistral-medium-3.5"), accounts, config.auto)
  assert.deepEqual(parsed, { kind: "account", account: yellow, rawId: "mistral-medium-3.5" })
})
