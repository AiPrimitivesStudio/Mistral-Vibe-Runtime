import assert from "node:assert/strict"
import { test } from "node:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { rmTree, vibePython } from "./helpers.mjs"

// The unit gate must run on any machine: the interpreter is derived from the
// uv tool layout (or OPENCODE_VIBE_PYTHON), never pinned to one developer's home.

test("vibePython() prefers an explicit OPENCODE_VIBE_PYTHON", () => {
  const previous = process.env.OPENCODE_VIBE_PYTHON
  process.env.OPENCODE_VIBE_PYTHON = "X:/somewhere/python.exe"
  try {
    assert.equal(vibePython(), "X:/somewhere/python.exe")
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_VIBE_PYTHON
    else process.env.OPENCODE_VIBE_PYTHON = previous
  }
})

test("vibePython() derives the interpreter from the uv tool layout, not a hardcoded home", () => {
  const previousPython = process.env.OPENCODE_VIBE_PYTHON
  const previousAppdata = process.env.APPDATA
  delete process.env.OPENCODE_VIBE_PYTHON
  process.env.APPDATA = join(tmpdir(), "no-such-uv-tools")
  try {
    assert.throws(() => vibePython(), /OPENCODE_VIBE_PYTHON/)
  } finally {
    if (previousPython !== undefined) process.env.OPENCODE_VIBE_PYTHON = previousPython
    process.env.APPDATA = previousAppdata
  }
})

test("vibePython() resolves an existing interpreter when the uv tool layout is present", () => {
  const resolved = vibePython()
  assert.ok(existsSync(resolved), `resolved interpreter must exist: ${resolved}`)
})

// --- rmTree: the Windows teardown-lock retry ----------------------------------
//
// A killed child releases its file handles asynchronously after child.kill()
// returns (TerminateProcess is not instantaneous), and Defender/AV briefly
// holds scan handles on freshly written files: an rmSync racing either fails
// with EBUSY/EPERM on windows-latest while passing on a dev machine. The
// cleanup paths that follow a kill must therefore retry those codes, bounded.

test("rmTree() removes a real directory tree", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibe-rmtree-"))
  mkdirSync(join(dir, "nested"))
  writeFileSync(join(dir, "nested", "file.txt"), "content")
  await rmTree(dir)
  assert.equal(existsSync(dir), false, "the tree must be gone")
})

test("rmTree() retries the transient Windows teardown locks until the path is removable", async () => {
  for (const code of ["EBUSY", "EPERM", "ENOTEMPTY"]) {
    const dir = mkdtempSync(join(tmpdir(), "vibe-rmtree-"))
    let calls = 0
    await rmTree(dir, {
      rm: (path, options) => {
        calls++
        if (calls <= 2) {
          const busy = new Error(`${code}: resource busy or locked, rm '${path}'`)
          busy.code = code
          throw busy
        }
        rmSync(path, options)
      },
    })
    assert.equal(calls, 3, `${code}: the removal must succeed on the third attempt`)
    assert.equal(existsSync(dir), false, `${code}: the tree must be gone`)
  }
})

test("rmTree() propagates a non-transient error immediately, without retrying", async () => {
  let calls = 0
  await assert.rejects(
    rmTree("X:/somewhere", {
      rm: () => {
        calls++
        const error = new Error("EIO: i/o error, write")
        error.code = "EIO"
        throw error
      },
    }),
    /EIO/,
  )
  assert.equal(calls, 1, "a non-transient error is never retried")
})

test("rmTree() gives up at the bound and throws the last lock error", async () => {
  let calls = 0
  await assert.rejects(
    rmTree("X:/somewhere", {
      timeoutMs: 100,
      firstDelayMs: 5,
      maxDelayMs: 5,
      rm: (path) => {
        calls++
        const error = new Error(`EPERM: operation not permitted, rm '${path}'`)
        error.code = "EPERM"
        throw error
      },
    }),
    /EPERM/,
  )
  assert.ok(calls >= 3, `the retry must be bounded but persistent, got ${calls} calls`)
})
