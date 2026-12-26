import assert from "node:assert/strict"
import { test } from "node:test"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { vibePython } from "./helpers.mjs"

// Offline unit tests for bridge.py's display identity: the fabricated-JWT
// decode, the per-token decode cache over the CLI's own stored-session read,
// and the budget event carrying the identity verbatim (bridge_identity_unit.py).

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

test("bridge display identity: decode, cache, API-key absence, malformed fails loud", async () => {
  const output = await pythonRun(join(fileURLToPath(new URL(".", import.meta.url)), "bridge_identity_unit.py"))
  assert.ok(output.includes("ALL PASS"), `unit checks failed:\n${output}`)
})
