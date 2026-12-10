import assert from "node:assert/strict"
import { test } from "node:test"
import { copyFileSync, mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { homedir, tmpdir } from "node:os"
import { environment } from "../src/process.ts"
import { runBridge } from "./helpers.mjs"

// NOT part of any default suite: a MANUAL diagnostic - run it (node --import ./test/loader.mjs --experimental-transform-types --test test/bridge.diagnose.test.mjs) when the local bridge suites (bridge.accounts, e2e.isolated) fail, to surface the real remote-chain cause.
//
// Never-mask by construction: the bridge's error event carries the actual
// HTTP status / OIDC diagnosis (redacted - no credential material), and it
// becomes this test's failure message, so the CI annotation states the real
// cause instead of a bare 'expected remote, got local'.

test("diagnose the remote chain (surfaces the REAL cause from this machine)", async () => {
  const fresh = join(tmpdir(), `vibe-diagnose-${process.pid}`)
  mkdirSync(fresh, { recursive: true })
  const store = join(fresh, "file_keyring.json")
  // homedir(), never process.env.USERPROFILE (Windows-only; that collapsed
  // to a relative path and ENOENT on the Linux runner - see bridge.accounts).
  copyFileSync(join(homedir(), ".vibe", "file_keyring.json"), store)
  // All-named: environment() needs an account; its credential store is
  // overridden right below with the copied fresh store, so the fixture only
  // has to carry the full Account shape with a plausible path.
  const diagnoseAccount = {
    name: "Diagnose",
    id: "mistral-vibe-diagnose",
    namespace: "diagnose",
    credentials: join(homedir(), ".vibe", "file_keyring.json"),
  }
  const env = { ...JSON.parse(environment(diagnoseAccount)), VIBE_FILE_KEYRING_PATH: store }
  try {
    const started = Date.now()
    const probe = await runBridge({ type: "probe" }, { env, timeoutMs: 120_000 })
    const catalog = probe.events.find((event) => event.type === "catalog")
    assert.ok(catalog, "the probe must emit a catalog")
    assert.ok(catalog.models.length > 0, "the catalog must offer models")
    const authenticated = catalog.models.filter((model) => model.authenticated).length
    console.log(
      `[diagnose] probe: source=${catalog.source} authenticated=${authenticated}/${catalog.models.length} (${Date.now() - started}ms)`,
    )
    const model = catalog.models[0].id
    const { events } = await runBridge(
      {
        type: "generate",
        model,
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        tools: [],
        maxTokens: 1,
      },
      { env, timeoutMs: 120_000 },
    )
    const error = events.find((event) => event.type === "error")
    // The REAL cause (HTTP status, OIDC diagnosis) becomes the failure text.
    assert.ok(!error, `remote chain broken - the real cause: ${error?.message}`)
  } finally {
    rmSync(fresh, { recursive: true, force: true })
  }
})
