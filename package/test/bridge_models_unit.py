"""Unit tests for bridge.py's account-models merge. Run by unit.bridge-models.test.mjs.

Self-contained (the unit suite must run on any machine): the vibe catalog shapes the merge interacts with are mirrored locally below, pinned to vibe 3.1.x - CI's bare setup-python has no vibe package to import. Drift between the mirrors and the real runtime is caught by the source-level call-order tests and the live bridge.direct guard, both green on CI. The bridge module itself (the code under test) is imported for real: its top level pulls no vibe, so it loads bare.
"""

import asyncio
import importlib.util
import logging
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
BRIDGE = os.path.normpath(os.path.join(HERE, "..", "src", "bridge.py"))

# ---------------------------------------------------------------------------
# Local mirrors of the vibe 3.1.x catalog shapes (vibe.core.model_catalog.models:
# ModelCatalogCapabilities, ModelCatalogParameters, ModelCatalogEntry,
# ModelCatalogResponse, parse_model_catalog_response). Only the identity
# (id, label) is required; every other field keeps the runtime's safe default,
# unknown fields are ignored and one malformed entry is skipped instead of
# failing the payload (the catalog's own tolerance). The parse also folds in
# the downstream validation the bridge's call site relies on: the config layer
# maps an entry into a ModelConfig whose max_context_length is ge=1 and drops
# entries without function calling, so an entry violating either never seeds a
# runnable model - it is skipped here too. The conservative merged shape
# (max_context_length None, function_calling True) satisfies both.
# ---------------------------------------------------------------------------

_MIRROR_LOGGER = logging.getLogger("vibe")


class ModelCatalogCapabilities:
    """Mirrors the runtime's capabilities: three booleans, all default False."""

    def __init__(self, completion_chat=False, function_calling=False, vision=False):
        self.completion_chat = completion_chat
        self.function_calling = function_calling
        self.vision = vision

    def model_dump(self, mode="json"):
        return {
            "completion_chat": self.completion_chat,
            "function_calling": self.function_calling,
            "vision": self.vision,
        }


class ModelCatalogParameters:
    """Mirrors the runtime's parameters; null means the client decides."""

    def __init__(self, temperature=None, reasoning=None, auto_compact_threshold=None):
        self.temperature = temperature
        self.reasoning = reasoning
        self.auto_compact_threshold = auto_compact_threshold

    def model_dump(self, mode="json"):
        return {
            "temperature": self.temperature,
            "reasoning": self.reasoning,
            "auto_compact_threshold": self.auto_compact_threshold,
        }


class ModelCatalogEntry:
    """Mirrors the runtime's entry: identity required, everything else defaults."""

    def __init__(self, id, label, aliases=None, max_context_length=None, parameters=None, capabilities=None):
        self.id = id
        self.label = label
        self.aliases = list(aliases) if aliases is not None else []
        self.max_context_length = max_context_length
        self.parameters = parameters if parameters is not None else ModelCatalogParameters()
        self.capabilities = capabilities if capabilities is not None else ModelCatalogCapabilities()

    def model_dump(self, mode="json"):
        return {
            "id": self.id,
            "label": self.label,
            "aliases": list(self.aliases),
            "max_context_length": self.max_context_length,
            "parameters": self.parameters.model_dump(mode=mode),
            "capabilities": self.capabilities.model_dump(mode=mode),
        }


class ModelCatalogResponse:
    """Mirrors the runtime's response: the parsed models list."""

    def __init__(self, models=None):
        self.models = list(models) if models is not None else []

    def model_dump(self, mode="json"):
        return {"models": [entry.model_dump(mode=mode) for entry in self.models]}


def _is_int(value):
    """True for a plain int (bools never count)."""
    return isinstance(value, int) and not isinstance(value, bool)


def _parse_catalog_entry(raw):
    """One entry, or None when it cannot parse (the mirrored entry tolerance)."""
    if not isinstance(raw, dict):
        return None
    entry_id = raw.get("id")
    label = raw.get("label")
    if not isinstance(entry_id, str) or not entry_id or not isinstance(label, str) or not label:
        return None
    aliases = raw.get("aliases")
    if aliases is not None and not isinstance(aliases, list):
        return None
    max_context_length = raw.get("max_context_length")
    if max_context_length is not None and (not _is_int(max_context_length) or max_context_length < 1):
        return None  # the mapped ModelConfig takes max_context_length ge=1
    parameters = ModelCatalogParameters()
    raw_parameters = raw.get("parameters")
    if raw_parameters is not None:
        if not isinstance(raw_parameters, dict):
            return None
        temperature = raw_parameters.get("temperature")
        if temperature is not None and (isinstance(temperature, bool) or not isinstance(temperature, (int, float))):
            return None
        reasoning = raw_parameters.get("reasoning")
        if reasoning is not None and (
            not isinstance(reasoning, list) or not all(isinstance(level, str) for level in reasoning)
        ):
            return None
        threshold = raw_parameters.get("auto_compact_threshold")
        if threshold is not None and (not _is_int(threshold) or threshold < 1):
            threshold = None  # dropped, the entry kept (the runtime's validator)
        parameters = ModelCatalogParameters(
            temperature=temperature,
            reasoning=list(reasoning) if reasoning is not None else None,
            auto_compact_threshold=threshold,
        )
    capabilities = ModelCatalogCapabilities()
    raw_capabilities = raw.get("capabilities")
    if raw_capabilities is not None:
        if not isinstance(raw_capabilities, dict):
            return None
        for name in ("completion_chat", "function_calling", "vision"):
            value = raw_capabilities.get(name)
            if value is None:
                continue
            if not isinstance(value, bool):
                return None
            setattr(capabilities, name, value)
    if not capabilities.function_calling:
        return None  # the config layer drops entries without function calling
    return ModelCatalogEntry(
        id=entry_id,
        label=label,
        aliases=aliases,
        max_context_length=max_context_length,
        parameters=parameters,
        capabilities=capabilities,
    )


def parse_model_catalog_response(data):
    """The tolerant catalog parse, mirrored: None only when not a catalog at all."""
    if not isinstance(data, dict):
        return None
    raw_models = data.get("models")
    if not isinstance(raw_models, list):
        return None
    models = []
    for raw in raw_models:
        entry = _parse_catalog_entry(raw)
        if entry is None:
            _MIRROR_LOGGER.warning("Skipping malformed model catalog entry: %r", raw)
            continue
        models.append(entry)
    return ModelCatalogResponse(models=models)


failures = []


def check(name, condition, detail=""):
    status = "PASS" if condition else "FAIL"
    print(f"{status} {name}" + ("" if condition or detail == "" else f": {detail}"))
    if not condition:
        failures.append(name)


def main():
    spec = importlib.util.spec_from_file_location("bridge_under_test_models", BRIDGE)
    bridge = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bridge)

    def catalog_entry(model_id, aliases=()):
        return ModelCatalogEntry(id=model_id, label=model_id, aliases=list(aliases))

    # 1. The denylist: known non-chat families never count as chat-capable,
    #    wherever the family token sits in the id. The denylist is a heuristic
    #    and extendable - a new non-chat family extends it by one token.
    non_chat = [
        "mistral-embed-2312",
        "mistral-ocr-latest",
        "mistral-moderation-latest",
        "codestral-fim-latest",
        "voxtral-small-latest",
        "voxtral-mini-transcribe-realtime-2602",
        "mistral-transcribe-audio-latest",
        "mistral-tts-latest",
        "embed-3",
    ]
    for model_id in non_chat:
        check(
            f"denylist excludes the non-chat family {model_id}",
            bridge.is_chat_capable_model_id(model_id) is False,
            model_id,
        )
    chat = [
        "zai-glm-5-4",
        "zai-glm-5-3-flash",
        "mistral-large-2512",
        "ministral-8b-latest",
        "magistral-small-latest",
        "codestral-2512",
        "devstral-small-latest",
        "glm-5-latest",
        "pixtral-large-latest",
    ]
    for model_id in chat:
        check(
            f"denylist keeps the chat model {model_id}",
            bridge.is_chat_capable_model_id(model_id) is True,
            model_id,
        )

    # 2. The /v1/models payload parse: distinct ids in serve order, tolerant
    #    of every malformed shape - a malformed payload never raises.
    payload = {"object": "list", "data": [{"id": "zai-glm-5-4"}, {"id": "mistral-large-2512"}, {"id": "zai-glm-5-4"}]}
    check(
        "account ids extracted in serve order, deduplicated",
        bridge.extract_account_model_ids(payload) == ["zai-glm-5-4", "mistral-large-2512"],
        bridge.extract_account_model_ids(payload),
    )
    ragged = {"data": [{"object": "model"}, {"id": 42}, {"id": "keep"}, {"id": None}]}
    check(
        "entries without a string id are skipped",
        bridge.extract_account_model_ids(ragged) == ["keep"],
        bridge.extract_account_model_ids(ragged),
    )
    check("a non-list data field yields no ids", bridge.extract_account_model_ids({"data": "nope"}) == [])
    check("a payload without data yields no ids", bridge.extract_account_model_ids({"object": "list"}) == [])
    check("a non-dict payload yields no ids", bridge.extract_account_model_ids("nope") == [])

    # 3. The merge: coverage (id AND alias AND already-offered), the denylist
    #    and the conservative CATALOG-SHAPED entries. The merged entries must
    #    appear in what apply_model_catalog receives, so the suite drives the
    #    mirrored catalog machinery (the shapes above): the entry must parse
    #    as a catalog entry, survive the cache round-trip (what the completion
    #    path re-reads) and carry the facts the catalog layer's payload
    #    mapping requires (a ModelConfig with max_context_length ge=1 and
    #    function calling) - the surfaced model must COMPLETE, not just list.
    catalog = [
        catalog_entry("zai-glm-5-3-flash"),
        catalog_entry("mistral-large-4-0", ["mistral-large-2512", "mistral-large-latest"]),
        catalog_entry("codestral-2512"),
    ]
    account_ids = [
        "zai-glm-5-3-flash",  # a catalog id: covered
        "mistral-large-2512",  # a catalog ALIAS: covered
        "mistral-large-latest",  # a catalog alias: covered
        "codestral-2512",  # a catalog id: covered
        "voxtral-small-latest",  # a non-chat family: excluded
        "mistral-embed-2312",  # a non-chat family: excluded
        "mistral-large-4-0",  # not in the catalog, but already offered: never duplicated
        "zai-glm-5-4",  # an uncovered chat model: MERGED
        "ministral-8b-latest",  # an uncovered chat model: MERGED
    ]
    merged = bridge.merge_account_models(catalog, account_ids, offered_ids=("mistral-large-4-0",))
    check(
        "only the uncovered chat-capable ids merge",
        [entry["id"] for entry in merged] == ["zai-glm-5-4", "ministral-8b-latest"],
        merged,
    )
    check(
        "an id that is an alias of a catalog model is NOT merged",
        all(entry["id"] != "mistral-large-2512" for entry in merged),
        merged,
    )
    first = merged[0]
    check(
        "the merged entry is the exact conservative catalog shape",
        first
        == {
            "id": "zai-glm-5-4",
            "label": "zai-glm-5-4",
            "aliases": [],
            "max_context_length": None,
            "parameters": {"reasoning": ["off"]},
            "capabilities": {"completion_chat": True, "function_calling": True, "vision": False},
        },
        first,
    )

    # The conservative facts must survive the catalog machinery the call site
    # drives, mirrored above: the tolerant parse, the on-disk cache round-trip
    # and the validation the catalog layer applies (which drops entries
    # without function calling and forbids a sub-1 context - hence the None).
    parsed = parse_model_catalog_response({"models": merged})
    check(
        "the merged entries survive the catalog parse",
        parsed is not None and [entry.id for entry in parsed.models] == ["zai-glm-5-4", "ministral-8b-latest"],
        parsed,
    )
    reread = parse_model_catalog_response(parsed.model_dump(mode="json"))
    check(
        "the merged entries survive the cache round-trip",
        reread is not None and [entry.id for entry in reread.models] == ["zai-glm-5-4", "ministral-8b-latest"],
        reread,
    )
    check(
        "the merged context stays outside the config's ge=1 floor (None)",
        all(entry.max_context_length is None for entry in reread.models),
        [entry.max_context_length for entry in reread.models],
    )
    check(
        "the merged entries carry function calling (the layer's keep condition)",
        all(entry.capabilities.function_calling for entry in reread.models),
        [entry.capabilities.model_dump() for entry in reread.models],
    )
    dropped_context = parse_model_catalog_response({"models": [{**merged[0], "max_context_length": 0}]})
    check(
        "an entry below the ge=1 context floor does not parse into the catalog",
        dropped_context is not None and dropped_context.models == [],
        dropped_context,
    )
    dropped_tools = parse_model_catalog_response(
        {
            "models": [
                {**merged[0], "capabilities": {"completion_chat": True, "function_calling": False, "vision": False}}
            ]
        }
    )
    check(
        "an entry without function calling does not parse into the catalog",
        dropped_tools is not None and dropped_tools.models == [],
        dropped_tools,
    )

    junky = bridge.merge_account_models(catalog, [42, None, "", "zai-glm-5-4", "zai-glm-5-4"])
    check(
        "junk and duplicate ids never merge twice",
        [entry["id"] for entry in junky] == ["zai-glm-5-4"],
        junky,
    )
    check("an empty account list merges nothing", bridge.merge_account_models(catalog, []) == [])
    check(
        "an empty catalog covers nothing (every chat id merges)",
        [entry["id"] for entry in bridge.merge_account_models([], ["zai-glm-5-4"])] == ["zai-glm-5-4"],
    )

    # 4. The /v1/models fetch is fail-open: any failure logs the REAL cause
    #    (redacted) and returns [] - the catalog emits unchanged, never an
    #    error crosses the wire because the account list did not load.
    class _Capture(logging.Handler):
        def __init__(self):
            super().__init__()
            self.records = []

        def emit(self, record):
            self.records.append(record)

    original_request = bridge._account_models_request

    async def failing_request(api_base, credential):
        raise ConnectionError("getaddrinfo failed for api.mistral.ai")

    bridge._account_models_request = failing_request
    capture = _Capture()
    vibe_logger = logging.getLogger("vibe")
    vibe_logger.addHandler(capture)
    try:
        ids = asyncio.run(bridge.fetch_account_model_ids("https://api.mistral.ai/v1", "credential"))
    finally:
        bridge._account_models_request = original_request
        vibe_logger.removeHandler(capture)
    check("a failed account fetch yields no ids (fail-open)", ids == [], ids)
    messages = [record.getMessage() for record in capture.records]
    check(
        "a failed account fetch logs the real cause",
        any("getaddrinfo failed" in message for message in messages),
        messages,
    )
    check(
        "a failed account fetch names the exception type",
        any("ConnectionError" in message for message in messages),
        messages,
    )
    check(
        "a failed account fetch states the catalog emits unchanged",
        any("catalog emits unchanged" in message for message in messages),
        messages,
    )

    async def malformed_request(api_base, credential):
        return {"data": "not a list"}

    bridge._account_models_request = malformed_request
    capture_malformed = _Capture()
    vibe_logger.addHandler(capture_malformed)
    try:
        ids_malformed = asyncio.run(bridge.fetch_account_model_ids("https://api.mistral.ai/v1", "credential"))
    finally:
        bridge._account_models_request = original_request
        vibe_logger.removeHandler(capture_malformed)
    check("a malformed account payload yields no ids and no error", ids_malformed == [], ids_malformed)

    requested = []

    async def ok_request(api_base, credential):
        requested.append((api_base, credential))
        return {"object": "list", "data": [{"id": "zai-glm-5-4"}, {"id": "voxtral-mini-tts-latest"}]}

    bridge._account_models_request = ok_request
    try:
        ids_ok = asyncio.run(bridge.fetch_account_model_ids("https://api.mistral.ai/v1/", "credential"))
    finally:
        bridge._account_models_request = original_request
    check(
        "the fetch calls the request seam with the api base and credential it was given",
        requested == [("https://api.mistral.ai/v1/", "credential")],
        requested,
    )
    check(
        "the account ids pass through the tolerant parse (the denylist belongs to the merge)",
        ids_ok == ["zai-glm-5-4", "voxtral-mini-tts-latest"],
        ids_ok,
    )
    check(
        "the account list url is {api_base}/models with the trailing slash normalized",
        bridge.account_models_url("https://api.mistral.ai/v1/") == "https://api.mistral.ai/v1/models",
        bridge.account_models_url("https://api.mistral.ai/v1/"),
    )
    check(
        "an api base without a trailing slash builds the same url",
        bridge.account_models_url("https://api.mistral.ai/v1") == "https://api.mistral.ai/v1/models",
    )

    if failures:
        print(f"FAILED: {len(failures)}")
        sys.exit(1)
    print("ALL PASS")


if __name__ == "__main__":
    main()
