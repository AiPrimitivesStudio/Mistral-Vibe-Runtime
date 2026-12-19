import assert from "node:assert/strict"
import { test } from "node:test"
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { environment } from "../src/process.ts"
import { runBridge, vibePython, bridgePath } from "./helpers.mjs"

// The bridge child must receive exactly the environment the plugin injects:
// these tests run bridge.py the way the opencode server does. All-named:
// environment() takes the account whose credential store the child binds to,
// and these tests exercise the machine's REAL login, which lives in the vibe
// CLI's own original store.
const directAccount = {
  name: "Direct",
  id: "mistral-vibe-direct",
  namespace: "direct",
  credentials: join(homedir(), ".vibe", "file_keyring.json"),
}
const bridgeEnv = () => JSON.parse(environment(directAccount))

test("the platform credential resolves through the injected environment", async () => {
  // The regression test for the "Mistral Vibe is not logged in" failure: the
  // credential session must be reachable through the injected environment.
  // 3.2.2: the OIDC marker is gone (resolve_api_key answers None in OIDC
  // mode), so the reachability contract is the keyring slot itself - the
  // service/username pair the platform credential resolves through.
  const output = await new Promise((resolve, reject) => {
    const child = spawn(
      vibePython(),
      [
        "-c",
        "import keyring; value = keyring.get_keyring().get_password(" +
          "'ai.mistral.vibe.oidc', 'cli-oidc:v1:tokens'); " +
          "print('CRED' if value else 'NONE')",
      ],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: bridgeEnv() },
    )
    let out = ""
    let err = ""
    child.stdout.on("data", (c) => (out += c))
    child.stderr.on("data", (c) => (err += c))
    child.on("close", (code) =>
      code === 0 ? resolve(out.trim()) : reject(new Error(`python exited ${code}: ${err.slice(0, 500)}`)),
    )
  })
  assert.equal(output, "CRED", `the platform credential must resolve under the plugin environment, got: ${output}`)
})

test("bridge probe returns the remote authenticated catalog", async () => {
  const { events } = await runBridge({ type: "probe" }, { env: bridgeEnv() })
  const catalog = events.find((event) => event.type === "catalog")
  assert.ok(catalog, "probe must emit a catalog event")
  assert.equal(catalog.source, "remote", "probe must fetch the catalog from the Vibe backend, not fall back to local")
  assert.ok(catalog.models.length >= 5, `expected the full model catalog, got ${catalog.models.length} models`)
  assert.ok(
    catalog.models.every((model) => model.authenticated),
    "every model in the probe catalog must be authenticated",
  )
  assert.ok(
    catalog.models.some((model) => model.id === "zai-glm-5-3-flash"),
    "catalog must include zai-glm-5-3-flash",
  )
})

test("bridge probe carries live prices that match the public price list right now", async () => {
  // The anti-staleness guard: the plugin ships NO static price table, and this
  // test fails loudly if the bridge stops attaching live prices (or attaches
  // ones that disagree with the public list the bridge just fetched).
  const { events } = await runBridge({ type: "probe" }, { env: bridgeEnv() })
  const catalog = events.find((event) => event.type === "catalog")
  assert.ok(catalog, "probe must emit a catalog event")
  assert.ok(
    catalog.prices_source === "remote" || catalog.prices_source === "cache",
    `prices must come from the live fetch or the last-good cache, got: ${catalog.prices_source}`,
  )
  const response = await fetch("https://models.dev/api.json")
  assert.ok(response.ok, `the public price list must be fetchable, got ${response.status}`)
  const dev = (await response.json()).mistral.models
  const costOf = (id) => dev[id]?.cost
  // Served ids that the price list keys directly.
  const direct = catalog.models.filter((model) => costOf(model.id))
  assert.ok(direct.length >= 4, `expected several directly-keyed priced models, got ${direct.length}`)
  for (const model of direct) {
    assert.ok(model.price, `${model.id} must carry a live price`)
    assert.equal(model.price.input, costOf(model.id).input, `${model.id} input price must match the live list`)
    assert.equal(model.price.output, costOf(model.id).output, `${model.id} output price must match the live list`)
  }
  // Alias-keyed served models (mistral-large-4-0 is priced as mistral-large-4).
  const large = catalog.models.find((model) => model.id === "mistral-large-4-0")
  assert.ok(large?.price, "mistral-large-4-0 must carry a price matched through its catalog alias")
  assert.equal(large.price.input, costOf("mistral-large-4").input)
  // The model that used to ship with a blank cost must now be priced live.
  const deepseek = catalog.models.find((model) => model.id === "deepseek-v4-1-flash-1017")
  assert.ok(deepseek?.price, "deepseek-v4-1-flash-1017 must carry its live price")
  assert.equal(deepseek.price.input, costOf("deepseek-v4-1-flash-1017").input)
})

test("bridge generate completes a chat against the Vibe plan", async () => {
  const { events } = await runBridge(
    {
      type: "generate",
      model: "zai-glm-5-3-flash",
      messages: [{ role: "user", content: [{ type: "text", text: "Reply with exactly OK" }] }],
      tools: [],
    },
    { env: bridgeEnv(), timeoutMs: 120_000 },
  )
  const result = events.find((event) => event.type === "result")
  assert.ok(result, "generate must emit a result event")
  assert.equal(result.finish_reason, "stop", `expected finish_reason stop, got ${result.finish_reason}`)
  const text = events
    .filter((event) => event.type === "text")
    .map((event) => event.text)
    .join("")
  assert.ok(text.trim().length > 0, "generate must produce non-empty text")
  for (const key of [
    "input_tokens",
    "output_tokens",
    "cached_input_tokens",
    "cache_write_tokens",
    "reasoning_tokens",
  ]) {
    assert.equal(typeof result.usage[key], "number", `usage.${key} must be a number`)
  }
})

test("bridge generate with an unknown model reports a clean error", async () => {
  const { events } = await runBridge(
    {
      type: "generate",
      model: "definitely-not-a-model",
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      tools: [],
    },
    { env: bridgeEnv() },
  )
  const error = events.find((event) => event.type === "error")
  assert.ok(error, "unknown model must emit an error event, not a crash")
  // The miss is honest and settled: it names the model and states what the
  // catalog refresh did, with a 404 the client must not retry.
  assert.match(error.message, /definitely-not-a-model is not in Vibe's model catalog/)
  assert.match(error.message, /refreshed just now|fresh fetch returned nothing/)
  assert.equal(error.status, 404)
})

test("bridge.py requests carry the vibe_code billing metadata (source contract)", async () => {
  // Mistral routes the request to the Vibe plan budget only when the completion
  // body carries call_source "vibe_code". Guard the wiring at source level.
  const source = readFileSync(bridgePath, "utf8")
  assert.match(source, /"call_source":\s*"vibe_code"/, "bridge must set metadata.call_source = vibe_code")
  assert.match(source, /call_type/, "bridge must send the vibe metadata block")
  assert.ok(source.includes("ProviderCredentialSnapshot"), "bridge must pass the OIDC credential snapshot")
})

test("bridge.py must not dump full requests to disk (privacy)", async () => {
  const source = readFileSync(bridgePath, "utf8")
  assert.ok(!source.includes("bridge-last-request"), "the bridge must not persist user prompts/requests to disk")
})
