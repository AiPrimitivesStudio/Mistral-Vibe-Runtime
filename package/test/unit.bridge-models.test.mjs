import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { vibePython } from "./helpers.mjs"

// Offline unit tests for bridge.py's account-models merge: the pure
// merge_account_models (denylist, coverage, conservative fields, curated flag,
// price attachment) and the fail-open /v1/models fetch. The bridge's direct
// behaviour is covered separately in bridge.direct.test.mjs.

function pythonRun(script) {
  return new Promise((resolve, reject) => {
    const child = spawn(vibePython(), ["-u", script], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: process.env,
    })
    let out = ""
    let err = ""
    child.stdout.on("data", (c) => (out += c))
    child.stderr.on("data", (c) => (err += c))
    child.on("close", (code) =>
      code === 0 ? resolve(out) : reject(new Error(`python exited ${code}: ${err.slice(0, 800)}`)),
    )
    child.on("error", reject)
  })
}

test("merge_account_models: the account-models merge suite", async () => {
  const output = await pythonRun(join(fileURLToPath(new URL(".", import.meta.url)), "bridge_models_unit.py"))
  assert.ok(output.includes("ALL PASS"), `unit checks failed:\n${output}`)
})

test("the account-models fetch reuses the catalog's credential machinery", () => {
  const source = readFileSync(join(fileURLToPath(new URL(".", import.meta.url)), "..", "src", "bridge.py"), "utf8")
  // Never a new auth path: the pinned credential goes through the same
  // credential_request call fetch_model_catalog's client makes.
  assert.ok(source.includes("credential_request(credential"), "the /v1/models fetch must reuse credential_request")
})

test("the merge seeds the config: merged before stored and applied, tagged at emit", () => {
  const source = readFileSync(join(fileURLToPath(new URL(".", import.meta.url)), "..", "src", "bridge.py"), "utf8")
  // The merge must run BEFORE the catalog is stored and applied: the entries
  // ride the catalog object that seeds Vibe's config, so the surfaced models
  // complete instead of only being listed (the completion path re-reads the
  // stored catalog from the cache).
  const mergeCall = source.search(/merge_account_models\(\n\s+latest\.models,/)
  const store = source.indexOf("store_cached_model_catalog(disk_key, latest)")
  const apply = source.indexOf("apply_model_catalog(orchestrator, catalog)")
  assert.ok(mergeCall >= 0, "the probe must merge the account ids into the fetched catalog")
  assert.ok(store >= 0 && mergeCall < store, "the merged catalog must be what gets stored for the re-read")
  assert.ok(apply >= 0 && mergeCall < apply, "the merged catalog must be what apply_model_catalog seeds")
  // The emit tags the merged ids curated: false - the catalog shape has no
  // field to carry the flag through the apply, so the emit-side mapping does.
  assert.ok(
    source.includes('**({"curated": False} if alias in merged_ids else {})'),
    "the emit must tag merged ids curated: false",
  )
  // The old direct-array merge is gone: the event's models come from the config.
  assert.ok(!source.includes("] + merged"), "the emit must not append a merged array")
})
