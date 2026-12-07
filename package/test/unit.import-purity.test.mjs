import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

// The runtime-bound module set's opencode-freedom, made permanent (the
// vibe-core-split plan T1, citing the findings A2.1 and the design D5 step
// S0): the seven modules that will move to the mistral-vibe-runtime package
// import NOTHING from @opencode/plugin, effect or solid-js, so the runtime
// package can stay free of opencode-server surfaces by construction. This
// is a PIN, not a fix: it passes against the current tree because the
// invariant already holds (the phase-1 import sweep verified it); it fails
// the moment someone adds an opencode import to a runtime-bound module -
// exactly the drift it exists to catch. The scan is source-level, the
// repo's established guard pattern (like the no-request-dumping and the
// no-hardcoded-ids guards), and covers every import FORM: static imports,
// re-exports, bare side-effect imports and dynamic import() calls
// (accounts.ts uses the dynamic form).

const MODULES = ["config", "auto", "efforts", "protocol", "runtime", "process", "accounts"]
const FORBIDDEN = ["@opencode/plugin", "effect", "solid-js"]

// Every module specifier the file mentions in an import position: the
// `from "x"` clause of a static import or re-export, a bare side-effect
// import's own string, and the argument of a dynamic import() call. The
// negated character classes cross line boundaries, so wrapped import
// statements are seen whole.
const specifiersOf = (source) => {
  const found = []
  for (const match of source.matchAll(/^\s*import\s[^;]*?from\s+["']([^"']+)["']/gm)) found.push(match[1])
  for (const match of source.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) found.push(match[1])
  for (const match of source.matchAll(/^\s*export\s[^;]*?from\s+["']([^"']+)["']/gm)) found.push(match[1])
  for (const match of source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) found.push(match[1])
  return found
}

test("the seven runtime-bound modules import nothing from opencode surfaces (the split pin)", () => {
  const sources = MODULES.map((name) => {
    // A renamed or missing module fails loudly here (the real cause), so the
    // pinned list can never silently rot into a shorter scan.
    const path = fileURLToPath(new URL(`../src/${name}.ts`, import.meta.url))
    return { name, source: readFileSync(path, "utf8") }
  })
  // Scanner sanity: the regexes must actually find the imports that exist,
  // so the pin can never degrade into a silent no-op. process.ts carries the
  // static forms (a package import and a relative import); accounts.ts
  // carries the dynamic form.
  const processSpecifiers = specifiersOf(sources.find((entry) => entry.name === "process").source)
  assert.ok(processSpecifiers.includes("@ai-sdk/provider"), "the scanner must see the package imports")
  assert.ok(processSpecifiers.includes("./runtime.js"), "the scanner must see the relative imports")
  const accountsSpecifiers = specifiersOf(sources.find((entry) => entry.name === "accounts").source)
  assert.ok(accountsSpecifiers.includes("./process.js"), "the scanner must see the dynamic import")
  for (const { name, source } of sources) {
    const specifiers = specifiersOf(source)
    for (const forbidden of FORBIDDEN) {
      assert.ok(
        !specifiers.some((specifier) => specifier === forbidden || specifier.startsWith(`${forbidden}/`)),
        `the runtime-bound module ${name}.ts must not import ${forbidden} - the module set moves to the ` +
          `mistral-vibe-runtime package, which stays free of opencode-server surfaces by construction ` +
          `(specifiers seen: ${specifiers.join(", ") || "none"})`,
      )
    }
  }
})
