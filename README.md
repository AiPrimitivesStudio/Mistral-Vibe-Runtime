# mistral-vibe-runtime

[![npm package](https://img.shields.io/npm/v/@aiprimitivesstudio/mistral-vibe-runtime?label=npm&logo=npm)](https://www.npmjs.com/package/@aiprimitivesstudio/mistral-vibe-runtime)
[![GitHub release](https://img.shields.io/github/v/release/AiPrimitivesStudio/mistral-vibe-runtime?label=release&logo=github)](https://github.com/AiPrimitivesStudio/mistral-vibe-runtime/releases)

The Mistral Vibe runtime library: the TypeScript and Python core that executes Mistral Vibe plan model calls, extracted from the [opencode plugin](https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe) so multiple hosts can share it. The opencode plugin and the [OpenAI server daemon](https://github.com/AiPrimitivesStudio/openai-mistral-vibe) both build on it; the library itself hosts nothing - it is consumed through npm.

## What it provides

- **The bridge**: `src/bridge.py`, a Python process speaking a small NDJSON protocol over stdio, which calls Mistral's API through Vibe's own completion adapter with the Vibe OIDC credential - so usage meters against the Vibe plan, never a raw API key budget. `process.ts` owns the process pool (one prewarmed worker per account, flow-safe reuse, unconditional aborts).
- **The account model**: `config.ts` - the all-named `accounts` configuration (every account named, each with its own per-account credential store), and the model-id namespaces (`<slug>/<model>`, `auto/<model>`).
- **The auto router**: `auto.ts` - per-request account selection by remaining Vibe plan budget, then 429 cooldowns, skipping any usage-limited account, with the refresh-on-missing-model retry. A usage-limit-class error (the 402 branch) enters that account's usage-limited state carrying the API's verbatim sentence and status, and the selector skips it; the state is entered by OBSERVED ERROR CLASS, never by a period name, so weekly, 5-hour, midnight and any future limit type all take the identical path. The state re-probes hourly: a lazy `nextProbeAt` timestamp evaluated wherever the budget refresh already runs (no new timers) re-fetches the zero-spend `billing/budget` GET and reads the payload's per-window figures (`name`, `counts_for`, `amount`, `used`, `usage_percentage`, `included`, `resets_at`) to decide LIFTED (every window below its limit), STILL LIMITED (any window at or over its limit) or PROBE FAILED (the real cause recorded); window names render verbatim, never interpreted. When every account offering the model is usage-limited, selection throws one honest all-limited error naming each account's verbatim recorded cause, its status, when it was observed and the next probe.
- **The runtime bootstrap**: `runtime.ts` - the pinned Python runtime (`mistral-vibe` 3.1.x) discovery, the plugin-managed install, and the compatibility gate.
- **The login machinery**: `accounts.ts` with `oidc_login.py`, the shipped headless OIDC sign-in driver that relays its authorization URL and writes the account's own credential store (the JSON-file keyring backend rides along: `vibe_file_keyring.py`).
- **The wire protocol and the effort table**: `protocol.ts` (the event schemas) and `efforts.ts` (the reasoning-effort mapping).

## The public surface

Per-module subpaths, each the compiled module under `dist/` (JavaScript with its `.d.ts` declaration and a source map; the package is built before every publish, so plain-node consumers load it without any type stripping - raw TypeScript never ships):

```json
{
  ".": "./src/index.ts",
  "./config": "./src/config.ts",
  "./auto": "./src/auto.ts",
  "./efforts": "./src/efforts.ts",
  "./protocol": "./src/protocol.ts",
  "./process": "./src/process.ts",
  "./runtime": "./src/runtime.ts",
  "./accounts": "./src/accounts.ts"
}
```

The root barrel re-exports everything (the two `configure` seams are disambiguated there as `configureProcess` and `configureRuntime`). The runtime library imports nothing from `@opencode/plugin`, `effect` or `solid-js` - pinned by a test, so it stays host-free by construction.

## The semver contract

Version 1.0.0 starts the semver surface, which covers the six contract items expressed as code: the NDJSON bridge protocol, the credential environment trio (`VIBE_CLI_OIDC_ENABLED`, the file-keyring backend, `VIBE_FILE_KEYRING_PATH`), the login driver protocol, the pinned runtime version, the account semantics (the merge rules, the namespaces, `parseModelRef`), and the auto selection policy. Consumers pin with a caret range and release in lockstep from the same workspaces tree; the runtime publishes to npm before any release that references it.

## Navigating the name

The npm package `@aiprimitivesstudio/mistral-vibe-runtime` (this library) and the managed runtime directory `~/.config/opencode/mistral-vibe-runtime` (the pinned Python venv that `runtime.ts` installs and probes) are distinct things that share a name on purpose: the library owns and manages that directory. The directory's name predates the package and stays.

## Development

```sh
cd package
npm install
npm run test:unit     # offline gate; no API spend
npm run typecheck
npm run build        # the compiled dist/ artifact (the publish surface)
npm run coverage:unit # c8 gate: >= 95% lines AND >= 90% branches
npm run test:e2e     # spends real Vibe tokens (the bridge suites), on demand
```

The suite needs the mistral-vibe Python interpreter (from `uv tool install mistral-vibe`, or set `OPENCODE_VIBE_PYTHON`). Bug reports and feature requests: [open an issue](https://github.com/AiPrimitivesStudio/mistral-vibe-runtime/issues).

## License

MIT. Vibe is installed separately and remains subject to its own license and service terms.
