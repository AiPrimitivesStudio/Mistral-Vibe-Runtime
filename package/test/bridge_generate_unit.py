"""Unit tests for bridge.py's generate path adapter wiring. Run by unit.bridge-generate.test.mjs."""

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
    """Stand-in for the harness config classes: every kwarg becomes an attribute.

    LocalRuntimeAdapterConfig is THE capture point: the test reads the
    stream_idle_timeout_s attribute the bridge passed to it.
    """

    def __init__(self, **kwargs):
        self.__dict__.update(kwargs)


class _IdentityTypeAdapter:
    """Stand-in for pydantic's TypeAdapter: validate_python returns the value untouched."""

    def __init__(self, *args, **kwargs):
        self.spec = args

    def validate_python(self, value, **kwargs):
        return value


# Every import level main() touches on the generate path, parents included.
# The fake model_catalog carries a fetch_and_cache_model_catalog attribute so
# the 3.1.x catalog branch is taken and the 3.2.2 catalog imports are never
# reached - the test stays hermetic against the real runtime.
FAKE_MODULES = (
    "pydantic",
    "vibe",
    "vibe.core",
    "vibe.core.config",
    "vibe.core.config.harness_files",
    "vibe.core.config.layers",
    "vibe.core.config.layers.model_catalog",
    "vibe.core.model_catalog",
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


def install_fakes(holder):
    """Build the fake runtime, inject it into sys.modules and return the saved entries."""
    config = types.SimpleNamespace(
        # The 3.1.x refresh-on-miss path re-fetches through a model copy.
        model_copy=lambda **kwargs: config,
        # Deliberately NOT 120: proves the vibe config knob is no longer consulted.
        api_stream_idle_timeout=999,
        api_timeout=60,
        enable_system_trust_store=True,
        available_models=lambda: {"fake-model": holder["model"]},
        get_provider_for_model=lambda model: holder["provider"],
    )
    holder["config"] = config

    async def build_default_orchestrator():
        return types.SimpleNamespace(config=config)

    async def apply_model_catalog(orchestrator, catalog):
        return None

    async def resolve_snapshot(credentials, url):
        return types.SimpleNamespace(headers={"Authorization": "Bearer test-token"})

    def mistral_credentials(config, factory):
        return types.SimpleNamespace(credentials=object())

    def with_user_agent(headers, backend):
        return headers

    def _compile_reasoning(model, adapter):
        return types.SimpleNamespace(profile=types.SimpleNamespace(format=types.SimpleNamespace(reasoning="off")))

    def profile_thinking(compiled):
        return "off"

    class _PlatformCredentialRequired(Exception):
        pass

    captured = holder["captured"]

    async def execute_mistral_completion(messages, tools, adapter, snapshot, route, metadata=None, on_delta=None):
        captured["adapter"] = adapter
        return types.SimpleNamespace(
            model_dump=lambda **kwargs: {"finish_reason": "stop", "usage": {"input_tokens": 1, "output_tokens": 2}}
        )

    async def fetch_and_cache_model_catalog(config):
        # 3.1.x API: async, stores internally, answers the fresh catalog or None.
        return None

    model_catalog = fake_module(
        "vibe.core.model_catalog",
        load_cached_model_catalog=lambda config: types.SimpleNamespace(models=[]),
        fetch_and_cache_model_catalog=fetch_and_cache_model_catalog,
    )
    core_config = fake_module(
        "vibe.core.config",
        DEFAULT_ACTIVE_MODEL_CONFIG=types.SimpleNamespace(alias="legacy-model"),
        build_default_orchestrator=build_default_orchestrator,
        load_dotenv_values=lambda: None,
    )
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
    )
    fakes = {
        "pydantic": fake_module("pydantic", TypeAdapter=_IdentityTypeAdapter),
        "vibe": fake_module("vibe"),
        "vibe.core": core,
        "vibe.core.model_catalog": model_catalog,
        "vibe.core.config": core_config,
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
        "vibe.core.llm.completion": fake_module("vibe.core.llm.completion", _compile_reasoning=_compile_reasoning),
        "vibe.core.llm.reasoning": fake_module("vibe.core.llm.reasoning", profile_thinking=profile_thinking),
        "vibe.core.platform_auth": platform_auth,
        "vibe.core.platform_auth._mistral": platform_auth_mistral,
        "vibe.utils": fake_module("vibe.utils"),
        "vibe.utils.http": fake_module("vibe.utils.http", with_user_agent=with_user_agent),
        "mistralai_vibe_local_harness": fake_module("mistralai_vibe_local_harness"),
        "mistralai_vibe_local_harness.protocol": protocol,
        "mistralai_vibe_local_harness.vibe": harness_vibe,
        "mistralai_vibe_local_harness.vibe.adapters": adapters,
        "mistralai_vibe_local_harness.vibe.adapters.mistral": adapters_mistral,
    }
    # Parent links: `from parent import submodule` resolves the attribute on the parent first.
    fakes["vibe"].core = core
    fakes["vibe"].utils = fakes["vibe.utils"]
    core.config = core_config
    core.llm = fakes["vibe.core.llm"]
    core.platform_auth = platform_auth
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


def main():
    holder = {
        "captured": {},
        "model": types.SimpleNamespace(
            name="fake-model",
            temperature=0.7,
            top_p=1.0,
            thinking_levels=["low", "high"],
            max_output_tokens=100,
        ),
        "provider": types.SimpleNamespace(
            name="fake-provider",
            backend="mistral",
            api_base="https://api.mistral.ai",
            extra_headers={},
            emits_finish_reason=True,
        ),
    }
    saved = install_fakes(holder)
    request = '{"type": "generate", "model": "fake-model", "messages": [], "tools": []}\n'
    emitted = ""
    original_stdin = sys.stdin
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

    adapter = holder["captured"].get("adapter")
    check("the generate path builds an adapter", adapter is not None, holder["captured"])
    captured_bound = getattr(adapter, "stream_idle_timeout_s", None)
    check(
        "the generate call receives the bridge-owned 120s stream idle bound",
        captured_bound == 120,
        f"captured stream_idle_timeout_s={captured_bound}",
    )
    check("the result event reaches stdout", '"type":"result"' in emitted, emitted)
    check(
        "the vibe config knob is no longer consulted",
        not hasattr(holder["config"], "api_stream_idle_timeout") or captured_bound != 999,
        f"stream_idle_timeout_s={captured_bound} (the config carries api_stream_idle_timeout=999)",
    )

    if failures:
        print(f"FAILED: {len(failures)}")
        sys.exit(1)
    print("ALL PASS")


if __name__ == "__main__":
    main()
