// Unit tests for ensureSealingKey: an account store that holds sealed OIDC
// tokens must also hold the key that sealed them. The field failure this pins:
// the key lives in the vibe CLI's own store while the account store carries
// only `cli-oidc:v1:tokens`, so every probe unseals nothing, the bridge falls
// back to the local catalog (1 model, authenticated: false) and the model list
// silently collapses. The migration copies ONLY the missing key entry into the
// account store - the source store is read, never written.

import assert from "node:assert/strict"
import { test } from "node:test"
import { ensureSealingKey } from "../src/accounts.ts"

const SERVICE = "ai.mistral.vibe.oidc"
const KEY_ENTRY = "cli-oidc:v1:key"
const TOKENS_ENTRY = "cli-oidc:v1:tokens"

const storeWith = (entries) => JSON.stringify({ [SERVICE]: entries })

const fakeFs = ({ files, writes, renames, removals }) => ({
  exists: async (path) => Object.hasOwn(files, path),
  read: async (path) => Buffer.from(files[path] ?? "{}", "utf8"),
  write: async (path, bytes) => {
    writes.push({ path, text: bytes.toString("utf8") })
    files[path] = bytes.toString("utf8")
  },
  rename: async (from, to) => {
    renames.push({ from, to })
    files[to] = files[from]
    delete files[from]
  },
  remove: async (path) => {
    removals.push(path)
    delete files[path]
  },
})

test("an account store missing the sealing key gets it copied from the source", async () => {
  const files = {
    "/vibe/file_keyring.json": storeWith({ [KEY_ENTRY]: "KEY" }),
    "/vibe/file_keyring.gamma.json": storeWith({ [TOKENS_ENTRY]: "SEALED" }),
  }
  const writes = []
  const renames = []
  const removals = []
  const result = await ensureSealingKey("/vibe/file_keyring.gamma.json", {
    sourcePath: () => "/vibe/file_keyring.json",
    ...fakeFs({ files, writes, renames, removals }),
  })
  assert.equal(result.status, "copied")
  const saved = JSON.parse(files["/vibe/file_keyring.gamma.json"])
  assert.equal(saved[SERVICE][KEY_ENTRY], "KEY", "the key lands in the account store")
  assert.equal(saved[SERVICE][TOKENS_ENTRY], "SEALED", "the sealed tokens are preserved")
  assert.equal(writes.length, 1, "one atomic write")
  assert.equal(renames.length, 1, "temp renamed onto the target")
  assert.deepEqual(removals, [], "no failed-copy cleanup on the happy path")
  assert.equal(JSON.parse(files["/vibe/file_keyring.json"])[SERVICE][KEY_ENTRY], "KEY", "the source is untouched")
})

test("a store that already carries the key is left alone", async () => {
  const files = {
    "/vibe/file_keyring.json": storeWith({ [KEY_ENTRY]: "OTHER" }),
    "/vibe/file_keyring.gamma.json": storeWith({ [KEY_ENTRY]: "KEY", [TOKENS_ENTRY]: "SEALED" }),
  }
  const writes = []
  const result = await ensureSealingKey("/vibe/file_keyring.gamma.json", {
    sourcePath: () => "/vibe/file_keyring.json",
    ...fakeFs({ files, writes, renames: [], removals: [] }),
  })
  assert.equal(result.status, "present")
  assert.equal(writes.length, 0, "no write when the key is already there")
})

test("no source key means the account keeps its store and the verdict says so", async () => {
  const files = {
    "/vibe/file_keyring.json": storeWith({}),
    "/vibe/file_keyring.gamma.json": storeWith({ [TOKENS_ENTRY]: "SEALED" }),
  }
  const writes = []
  const result = await ensureSealingKey("/vibe/file_keyring.gamma.json", {
    sourcePath: () => "/vibe/file_keyring.json",
    ...fakeFs({ files, writes, renames: [], removals: [] }),
  })
  assert.equal(result.status, "no-source-key")
  assert.equal(writes.length, 0)
})

test("an absent source store never fails the account: it reports no-source-key", async () => {
  const files = { "/vibe/file_keyring.gamma.json": storeWith({ [TOKENS_ENTRY]: "SEALED" }) }
  const writes = []
  const result = await ensureSealingKey("/vibe/file_keyring.gamma.json", {
    sourcePath: () => "/vibe/file_keyring.json",
    ...fakeFs({ files, writes, renames: [], removals: [] }),
  })
  assert.equal(result.status, "no-source-key")
  assert.equal(writes.length, 0)
})

test("an unreadable account store surfaces the real parse cause", async () => {
  const files = {
    "/vibe/file_keyring.json": storeWith({ [KEY_ENTRY]: "KEY" }),
    "/vibe/file_keyring.gamma.json": "not json at all",
  }
  const writes = []
  await assert.rejects(
    ensureSealingKey("/vibe/file_keyring.gamma.json", {
      sourcePath: () => "/vibe/file_keyring.json",
      ...fakeFs({ files, writes, renames: [], removals: [] }),
    }),
    /not json at all|JSON/i,
  )
  assert.equal(writes.length, 0, "a corrupt store is never overwritten")
})

test("an absent account store reports no-store instead of creating one", async () => {
  const files = { "/vibe/file_keyring.json": storeWith({ [KEY_ENTRY]: "KEY" }) }
  const writes = []
  const result = await ensureSealingKey("/vibe/file_keyring.absent.json", {
    sourcePath: () => "/vibe/file_keyring.json",
    ...fakeFs({ files, writes, renames: [], removals: [] }),
  })
  assert.equal(result.status, "no-store")
  assert.equal(writes.length, 0, "a missing store is never conjured")
})

test("an unreadable source store surfaces the real parse cause and writes nothing", async () => {
  const files = {
    "/vibe/file_keyring.json": "{ broken",
    "/vibe/file_keyring.gamma.json": storeWith({ [TOKENS_ENTRY]: "SEALED" }),
  }
  const writes = []
  await assert.rejects(
    ensureSealingKey("/vibe/file_keyring.gamma.json", {
      sourcePath: () => "/vibe/file_keyring.json",
      ...fakeFs({ files, writes, renames: [], removals: [] }),
    }),
    /JSON|broken/i,
  )
  assert.equal(writes.length, 0, "a source parse failure happens before any write")
})

test("a failed rename removes the temp file and rethrows the real cause", async () => {
  const files = {
    "/vibe/file_keyring.json": storeWith({ [KEY_ENTRY]: "KEY" }),
    "/vibe/file_keyring.gamma.json": storeWith({ [TOKENS_ENTRY]: "SEALED" }),
  }
  const removals = []
  await assert.rejects(
    ensureSealingKey("/vibe/file_keyring.gamma.json", {
      sourcePath: () => "/vibe/file_keyring.json",
      exists: async (path) => Object.hasOwn(files, path) || path.includes(".tmp"),
      read: async (path) => Buffer.from(files[path] ?? "{}", "utf8"),
      write: async (path, bytes) => {
        files[path] = bytes.toString("utf8")
      },
      rename: async () => {
        throw new Error("EPERM: the account store is locked")
      },
      remove: async (path) => {
        removals.push(path)
        delete files[path]
      },
    }),
    /EPERM/,
  )
  assert.equal(removals.length, 1, "the temp file is cleaned up")
  assert.ok(!Object.keys(files).some((path) => path.includes(".tmp")), "no temp file survives")
})

test("onboardLogin heals a split store the moment the sign-in completes", async () => {
  // The completion path (the real-fs poll) plus the migration: a login that
  // lands the sealed tokens must leave the store whole. The migration's source
  // is redirected by its seam so no real ~/.vibe file is ever read.
  const { mkdtempSync, writeFileSync, readFileSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const { onboardLogin, _setLoginDeps, _setSealingKeyDeps } = await import("../src/accounts.ts")
  const dir = mkdtempSync(join(tmpdir(), "vibe-sealkey-"))
  const store = join(dir, "file_keyring.t.json")
  const source = join(dir, "file_keyring.json")
  writeFileSync(store, JSON.stringify({ [SERVICE]: { [TOKENS_ENTRY]: "OLD" } }))
  writeFileSync(source, JSON.stringify({ [SERVICE]: { [KEY_ENTRY]: "KEY" } }))
  _setSealingKeyDeps({ sourcePath: () => source })
  _setLoginDeps({
    pollMs: 1,
    timeoutMs: 2000,
    loginArgv: () => ["py", "driver.py"],
    launch: async () => {
      // The driver lands the new sealed tokens; the store poll sees the change.
      writeFileSync(store, JSON.stringify({ [SERVICE]: { [TOKENS_ENTRY]: "NEW" } }))
    },
  })
  try {
    // A whole account fixture (the all-named shape): onboardLogin derives the
    // per-account VIBE_HOME from the namespace, so the fixture must carry it.
    const result = await onboardLogin({ name: "T", id: "mistral-vibe-t", namespace: "t", credentials: store })
    assert.equal(result.status, "completed")
    const saved = JSON.parse(readFileSync(store, "utf8"))
    assert.equal(saved[SERVICE][TOKENS_ENTRY], "NEW", "the signed-in tokens stay")
    assert.equal(saved[SERVICE][KEY_ENTRY], "KEY", "the sealing key was added by the migration")
  } finally {
    _setLoginDeps(undefined)
    _setSealingKeyDeps(undefined)
  }
})
