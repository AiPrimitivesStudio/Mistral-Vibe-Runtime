import { cpSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

// The compiled-artifact staging step (the build's second half):
// 1. process.ts resolves the three Python files RELATIVE TO ITSELF
//    (import.meta.url - ./bridge.py at the spawn, the keyring backend dir
//    on PYTHONPATH), so the compiled dist/process.js must find them at the
//    same relative position: copy them alongside the compiled JS.
// 2. README.md and LICENSE live at the REPO ROOT (the monorepo's
//    one-copy rule); the files whitelist declares them, so every pack
//    stages gitignored copies into the package dir (the same convention
//    the plugin's publish uses - the copies are never committed).

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)))
const repoRoot = dirname(packageDir)
for (const file of ["bridge.py", "oidc_login.py", "vibe_file_keyring.py"]) {
  cpSync(join(packageDir, "src", file), join(packageDir, "dist", file))
  console.log(`copied src/${file} -> dist/${file}`)
}
for (const file of ["README.md", "LICENSE"]) {
  cpSync(join(repoRoot, file), join(packageDir, file))
  console.log(`staged ${file} (gitignored copy)`)
}
