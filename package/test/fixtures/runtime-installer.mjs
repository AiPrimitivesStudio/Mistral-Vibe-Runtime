// Test seam for installRuntime(): fabricates the venv structure the real
// installer (uv/python -m venv) would produce, without any network access.
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const dir = process.argv[2]
if (!dir) {
  console.error("usage: node runtime-installer.mjs <dir>")
  process.exit(1)
}
const bin = process.platform === "win32" ? "Scripts" : "bin"
const exe = process.platform === "win32" ? "python.exe" : "python"
const vibe = process.platform === "win32" ? "vibe.exe" : "vibe"
mkdirSync(join(dir, bin), { recursive: true })
writeFileSync(join(dir, bin, exe), "")
// Console script: the venv tools bake the ABSOLUTE interpreter path of the
// install dir into it (POSIX shebang / Windows wrapper), exactly like uv/pip.
writeFileSync(
  join(dir, bin, vibe),
  `#!${join(dir, bin, exe)}\n# -*- coding: utf-8 -*-\nimport re, sys\nfrom mistral_vibe.cli import main\nif __name__ == "__main__":\n    sys.argv[0] = re.sub(r"(-script\\.pyw|\\.exe)?$", "", sys.argv[0])\n    sys.exit(main())\n`,
)
