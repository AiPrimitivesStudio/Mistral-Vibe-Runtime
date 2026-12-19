"""Unit tests for the generate-path catalog refresh on a model miss.

Run by unit.bridge-refresh.test.mjs. The fakes mirror the 3.2.2 catalog shape
(no fetch_and_cache_model_catalog), so main() takes the live branch: a stale
on-disk catalog must not answer "model gone" before one fresh fetch re-checks.
"""

import asyncio
import contextlib
import importlib.util
import io
import os
import sys
import types

HERE = os.path.dirname(os.path.abspath(__file__))
BRIDGE = os.path.normpath(os.path.join(HERE, "..", "src", "bridge.py"))

failures = []


def check(name, condition, detail=""):
    status = "PASS" if condition else "FAIL"
    print(f"{status} {name}" + ("" if condition or detail == "" else f": {detail}"))
    if not condition:
        failures.append(name)


class _StoresKwargs:
    def __init__(self, **kwargs):
        self.__dict__.update(kwargs)


class _IdentityTypeAdapter:
    def __init__(self, *args, **kwargs):
        self.spec = args

    def validate_python(self, value, **kwargs):
        return value


FAKE_MODULES = (
    "pydantic",
    "vibe",
    "vibe.core",
    "vibe.core.config",
    "vibe.core.config._defaults",
    "vibe.core.config.harness_files",
    "vibe.core.config.layers",
    "vibe.core.config.layers.model_catalog",
    "vibe.core.model_catalog",
    "vibe.core.model_catalog.client",
    "vibe.core.model_catalog.models",
    "vibe.core.llm",
    "vibe.core.llm.completion",
    "vibe.core.llm.reasoning",
    "vibe.core.platform_auth",
    "vibe.core.platform_auth._mistral",
    "vibe.utils",
    "vibe.utils.http",
    "mistralai_vibe_local_harness",
    "mistralai_vibe_local_harness.protocol",
    "mistralai_vibe_local_harness.vibe",
    "mistralai_vibe_local_harness.vibe.adapters",
    "mistralai_vibe_local_harness.vibe.adapters.mistral",
)


def fake_module(name, **attrs):
    module = types.ModuleType(name)
    for key, value in attrs.items():
        setattr(module, key, value)
    return module


def model_for(name):
    return types.SimpleNamespace(
        name=name,
        temperature=0.7,
        top_p=1.0,
        thinking_levels=[],
        max_output_tokens=100,
    )


def install_fakes(holder):
    """Build the fake 3.2.2 runtime; holder carries the scenario and the call log."""
    applied = holder.setdefault("applied", [])
    calls = holder.setdefault("calls", {"fetch": 0, "store": 0})
    catalog_models = lambda ids: [types.SimpleNamespace(id=value) for value in ids]  # noqa: E731

    config = types.SimpleNamespace(
        api_timeout=60,
        enable_system_trust_store=True,
        available_models=lambda: {name: model_for(name) for name in ["fake-model", *applied]},
        get_provider_for_model=lambda model: holder["provider"],
    )
    holder["config"] = config

    async def build_default_orchestrator():
        return types.SimpleNamespace(config=config)

    async def apply_model_catalog(orchestrator, catalog):
        applied[:] = [entry.id for entry in catalog.models]

    async def resolve_snapshot(credentials, url):
        return types.SimpleNamespace(headers={"Authorization": "Bearer test-token"})

    async def resolve_principal(mistral):
        return "account-principal"

    def mistral_credentials(config_arg, factory):
        return types.SimpleNamespace(
            credentials=object(),
            provider=types.SimpleNamespace(api_base="https://api.mistral.ai"),
        )

    def load_cached_model_catalog(disk_key):
        return (types.SimpleNamespace(models=catalog_models(holder["cached_ids"])), None)

    def store_cached_model_catalog(disk_key, catalog):
        calls["store"] += 1

    async def fetch_model_catalog(api_base, credential):
        calls["fetch"] += 1
        return types.SimpleNamespace(models=catalog_models(holder["fresh_ids"]))

    def parse_model_catalog_response(payload):
        return None

    class ModelCatalogResponse:
        def __init__(self, models):
            self.models = models

    class _PlatformCredentialRequired(Exception):
        pass

    async def execute_mistral_completion(messages, tools, adapter, snapshot, route, metadata=None, on_delta=None):
        holder["adapter"] = adapter
        return types.SimpleNamespace(
            model_dump=lambda **kwargs: {
                "finish_reason": "stop",
                "usage": {"input_tokens": 1, "output_tokens": 2},
            }
        )

    model_catalog = fake_module(
        "vibe.core.model_catalog",
        load_cached_model_catalog=load_cached_model_catalog,
        store_cached_model_catalog=store_cached_model_catalog,
    )
    catalog_client = fake_module("vibe.core.model_catalog.client", fetch_model_catalog=fetch_model_catalog)
    catalog_models_module = fake_module(
        "vibe.core.model_catalog.models",
        ModelCatalogResponse=ModelCatalogResponse,
        parse_model_catalog_response=parse_model_catalog_response,
    )
    core_config = fake_module(
        "vibe.core.config",
        DEFAULT_ACTIVE_MODEL_CONFIG=types.SimpleNamespace(alias="legacy-model"),
        build_default_orchestrator=build_default_orchestrator,
        load_dotenv_values=lambda: None,
    )
    defaults = fake_module("vibe.core.config._defaults", DEFAULT_MISTRAL_API_BASE="https://api.mistral.ai")
    harness_vibe = fake_module(
        "mistralai_vibe_local_harness.vibe",
        LocalRuntimeAdapterConfig=_StoresKwargs,
        LocalModelRoute=_StoresKwargs,
        ProviderCredentialSnapshot=_StoresKwargs,
    )
    protocol = fake_module(
        "mistralai_vibe_local_harness.protocol",
        RustMessage=object(),
        RustToolDefinition=object(),
    )
    adapters = fake_module("mistralai_vibe_local_harness.vibe.adapters")
    adapters_mistral = fake_module(
        "mistralai_vibe_local_harness.vibe.adapters.mistral",
        execute_mistral_completion=execute_mistral_completion,
    )
    core = fake_module("vibe.core", model_catalog=model_catalog)
    platform_auth = fake_module("vibe.core.platform_auth", PlatformCredentialRequired=_PlatformCredentialRequired)
    platform_auth_mistral = fake_module(
        "vibe.core.platform_auth._mistral",
        mistral_credentials=mistral_credentials,
        resolve_snapshot=resolve_snapshot,
        resolve_principal=resolve_principal,
    )
    fakes = {
        "pydantic": fake_module("pydantic", TypeAdapter=_IdentityTypeAdapter),
        "vibe": fake_module("vibe"),
        "vibe.core": core,
        "vibe.core.model_catalog": model_catalog,
        "vibe.core.model_catalog.client": catalog_client,
        "vibe.core.model_catalog.models": catalog_models_module,
        "vibe.core.config": core_config,
        "vibe.core.config._defaults": defaults,
        "vibe.core.config.harness_files": fake_module(
            "vibe.core.config.harness_files",
            init_harness_files_manager=lambda mode: None,
        ),
        "vibe.core.config.layers": fake_module("vibe.core.config.layers"),
        "vibe.core.config.layers.model_catalog": fake_module(
            "vibe.core.config.layers.model_catalog",
            apply_model_catalog=apply_model_catalog,
        ),
        "vibe.core.llm": fake_module("vibe.core.llm"),
        "vibe.core.llm.completion": fake_module(
            "vibe.core.llm.completion",
            _compile_reasoning=lambda model, adapter: types.SimpleNamespace(
                profile=types.SimpleNamespace(format=types.SimpleNamespace(reasoning="off"))
            ),
        ),
        "vibe.core.llm.reasoning": fake_module("vibe.core.llm.reasoning", profile_thinking=lambda compiled: "off"),
        "vibe.core.platform_auth": platform_auth,
        "vibe.core.platform_auth._mistral": platform_auth_mistral,
        "vibe.utils": fake_module("vibe.utils"),
        "vibe.utils.http": fake_module("vibe.utils.http", with_user_agent=lambda headers, backend: headers),
        "mistralai_vibe_local_harness": fake_module("mistralai_vibe_local_harness"),
        "mistralai_vibe_local_harness.protocol": protocol,
        "mistralai_vibe_local_harness.vibe": harness_vibe,
        "mistralai_vibe_local_harness.vibe.adapters": adapters,
        "mistralai_vibe_local_harness.vibe.adapters.mistral": adapters_mistral,
    }
    fakes["vibe"].core = core
    fakes["vibe"].utils = fakes["vibe.utils"]
    core.config = core_config
    core.llm = fakes["vibe.core.llm"]
    core.platform_auth = platform_auth
    core_config._defaults = defaults
    core_model_catalog = model_catalog
    core_model_catalog.client = catalog_client
    core_model_catalog.models = catalog_models_module
    core_config.harness_files = fakes["vibe.core.config.harness_files"]
    core_config.layers = fakes["vibe.core.config.layers"]
    fakes["vibe.core.config.layers"].model_catalog = fakes["vibe.core.config.layers.model_catalog"]
    fakes["vibe.core.llm"].completion = fakes["vibe.core.llm.completion"]
    fakes["vibe.core.llm"].reasoning = fakes["vibe.core.llm.reasoning"]
    platform_auth._mistral = platform_auth_mistral
    fakes["vibe.utils"].http = fakes["vibe.utils.http"]
    fakes["mistralai_vibe_local_harness"].protocol = protocol
    fakes["mistralai_vibe_local_harness"].vibe = harness_vibe
    harness_vibe.adapters = adapters
    adapters.mistral = adapters_mistral

    saved = {name: sys.modules.get(name) for name in FAKE_MODULES}
    sys.modules.update(fakes)
    return saved


def restore_modules(saved):
    for name, original in saved.items():
        if original is None:
            sys.modules.pop(name, None)
        else:
            sys.modules[name] = original


def run_scenario(request_model, cached_ids, fresh_ids):
    """Run one generate request through bridge.main() and return its emitted events."""
    holder = {
        "provider": types.SimpleNamespace(
            name="fake-provider",
            backend="mistral",
            api_base="https://api.mistral.ai",
            extra_headers={},
            emits_finish_reason=True,
        ),
        "cached_ids": cached_ids,
        "fresh_ids": fresh_ids,
    }
    saved = install_fakes(holder)
    request = '{"type": "generate", "model": "' + request_model + '", "messages": [], "tools": []}\n'
    original_stdin = sys.stdin
    emitted = ""
    try:
        spec = importlib.util.spec_from_file_location("bridge_under_test", BRIDGE)
        bridge = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(bridge)
        bridge.version = lambda name: "3.2.2"
        out = io.StringIO()
        sys.stdin = io.StringIO(request)
        try:
            with contextlib.redirect_stdout(out):
                asyncio.run(bridge.main())
        finally:
            sys.stdin = original_stdin
        emitted = out.getvalue()
    finally:
        restore_modules(saved)
    events = [line for line in emitted.splitlines() if line.strip()]
    return holder, events


def main():
    # A stale catalog misses the requested model: one fresh fetch re-checks and
    # the request completes without any reconnect.
    holder, events = run_scenario("new-model", ["fake-model"], ["fake-model", "new-model"])
    check(
        "a generate miss triggers exactly one fresh catalog fetch",
        holder["calls"]["fetch"] == 1,
        f"fetch calls={holder['calls']['fetch']}",
    )
    check(
        "the fresh catalog is stored for the next request",
        holder["calls"]["store"] == 1,
        f"store calls={holder['calls']['store']}",
    )
    check(
        "the refreshed model list completes the request",
        any('"type":"result"' in line.replace(" ", "") for line in events),
        "".join(events)[:400],
    )

    # Present in the cache: no fetch, no added latency.
    holder, events = run_scenario("fake-model", ["fake-model"], ["fake-model", "unused-model"])
    check(
        "a cached hit never fetches",
        holder["calls"]["fetch"] == 0,
        f"fetch calls={holder['calls']['fetch']}",
    )
    check(
        "the cached hit completes",
        any('"type":"result"' in line.replace(" ", "") for line in events),
        "".join(events)[:400],
    )

    # Missing after a fresh fetch: the error is honest and non-retryable.
    holder, events = run_scenario("gone-model", ["fake-model"], ["fake-model"])
    check(
        "a true miss still fetches once before answering",
        holder["calls"]["fetch"] == 1,
        f"fetch calls={holder['calls']['fetch']}",
    )
    error_events = [line for line in events if '"type":"error"' in line.replace(" ", "")]
    check("a true miss emits an error event", len(error_events) == 1, "".join(events)[:400])
    if error_events:
        error = error_events[0]
        check(
            "the miss names the model",
            "gone-model" in error,
            error,
        )
        check(
            "the miss says the catalog was refreshed, not 'reconnect'",
            "refreshed" in error and "Reconnect Mistral Vibe" not in error,
            error,
        )
        check(
            "the miss carries a 404 status so OpenCode does not retry it",
            '"status": 404' in error.replace(" ", "").replace('"status":404', '"status": 404'),
            error,
        )

    if failures:
        print(f"FAILED: {len(failures)}")
        sys.exit(1)
    print("ALL PASS")


if __name__ == "__main__":
    main()
