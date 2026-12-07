import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

// THE PACKAGE-SHAPE PIN (the compiled-artifact guard): the published
// runtime must ship COMPILED JS + .d.ts under dist/ - never raw TypeScript.
// Node refuses to type-strip files under node_modules
// (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING), so a raw-.ts artifact
// breaks every plain-node consumer the moment npm materializes the package
// as a real directory (the runtime 1.0.0 flaw, caught by the consumer CI).
// The pin asserts the manifest's shape: the exports point at dist/*.js with
// the types condition, the files whitelist carries dist (and not src), and
// the Python files - which process.ts resolves relative to itself and which
// the build copies alongside the compiled output - are on the ship list.

const manifest = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"))

test("the exports map points at the compiled dist output with the types condition", () => {
  const subpaths = ["config", "auto", "efforts", "protocol", "process", "runtime", "accounts"]
  // The root export: a types condition plus the compiled entrypoint.
  assert.equal(manifest.exports["."].types, "./dist/index.d.ts", "the root export must declare its types")
  assert.equal(manifest.exports["."].default, "./dist/index.js", "the root export must point at the compiled JS")
  for (const name of subpaths) {
    const entry = manifest.exports[`./${name}`]
    assert.ok(entry, `the ./${name} subpath must exist`)
    assert.equal(entry.types, `./dist/${name}.d.ts`, `./${name} must declare its types`)
    assert.equal(entry.default, `./dist/${name}.js`, `./${name} must point at the compiled JS`)
  }
})

test("the files whitelist ships dist (with the Python files) and never raw src", () => {
  assert.ok(manifest.files.includes("dist"), "the whitelist must ship the compiled dist output")
  assert.ok(!manifest.files.includes("src"), "raw TypeScript must never ship")
  assert.equal(manifest.main, "./dist/index.js", "main must point at the compiled entrypoint")
})

test("the build compiles TS and stages the Python files alongside the output", () => {
  // The build script compiles TS into dist/ (tsc -p tsconfig.build.json)
  // and then runs the staging step; the staging script names all three
  // Python files (which process.ts resolves relative to itself in the
  // compiled artifact: dist/bridge.py next to dist/process.js) and the
  // two root files the whitelist declares (README.md, LICENSE - staged as
  // gitignored copies per the monorepo's one-copy rule).
  const build = manifest.scripts.build ?? ""
  assert.ok(build.includes("tsc"), "the build must run tsc")
  assert.ok(build.includes("stage-artifact"), "the build must run the artifact staging step")
  const stage = readFileSync(fileURLToPath(new URL("../scripts/stage-artifact.mjs", import.meta.url)), "utf8")
  for (const file of ["bridge.py", "oidc_login.py", "vibe_file_keyring.py", "README.md", "LICENSE"]) {
    assert.ok(stage.includes(file), `the staging step must ship ${file}`)
  }
  assert.ok(
    (manifest.scripts.prepack ?? "").includes("build"),
    "prepack must run the build so every pack (local or CD) ships the compiled artifact",
  )
})
