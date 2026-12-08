// The runtime library's public barrel: everything the consumers (the
// opencode plugin, the OpenAI server daemon) import from the per-module
// subpaths, re-exported from one root for convenience. The subpaths remain
// the primary surface - each import stays explicit and auditable; this
// barrel is the semver summary of the same exports.
//
// The two `configure` seams collide by name: process.ts and runtime.ts each
// export one (the bridge-process settings and the runtime-bootstrap
// settings). A star re-export would leave the ambiguous name silently
// unimportable, so those two modules are re-exported explicitly with their
// seams disambiguated as configureProcess and configureRuntime (the subpath
// exports keep the original names).

export * from "./config.js"
export * from "./auto.js"
export * from "./cache.js"
export * from "./efforts.js"
export * from "./protocol.js"
export * from "./accounts.js"

export {
  REQUIRED_VIBE_VERSION,
  MARKER,
  type RuntimeSettings,
  configure as configureRuntime,
  runtimeBase,
  vibeNextTo,
  isCompatible,
  managedRuntime,
  type ResolveOptions,
  resolveRuntimePython,
  _setProbedVersion,
  probeVersion,
  installRuntime,
} from "./runtime.js"

export {
  type ProcessSettings,
  configure as configureProcess,
  python,
  environment,
  shutdown,
  resolvePython,
  ensureRuntime,
  vibeLoginHint,
  run,
} from "./process.js"
