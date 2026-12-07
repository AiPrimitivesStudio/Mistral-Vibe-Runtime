"""Unit tests for bridge.py's live-price helpers. Run by unit.bridge-prices.test.mjs."""

import importlib.util
import json
import os
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
BRIDGE = os.path.normpath(os.path.join(HERE, "..", "src", "bridge.py"))

failures = []


def check(name, condition, detail=""):
    status = "PASS" if condition else "FAIL"
    print(f"{status} {name}" + ("" if condition or detail == "" else f": {detail}"))
    if not condition:
        failures.append(name)


class Entry:
    def __init__(self, id, aliases=()):
        self.id = id
        self.aliases = list(aliases)


class Catalog:
    def __init__(self, models):
        self.models = models


def main():
    spec = importlib.util.spec_from_file_location("bridge_under_test", BRIDGE)
    bridge = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bridge)

    # 1. A well-formed models.dev payload yields finite, non-negative prices.
    payload = {
        "mistral": {
            "models": {
                "mistral-large-4": {"cost": {"input": 0.7, "output": 2.1, "cache_read": 0.07}},
                "deepseek-v4-1-flash-1017": {"cost": {"input": 0.3, "output": 1.2, "cache_read": 0.007}},
            }
        }
    }
    prices = bridge.extract_mistral_prices(payload)
    check("valid payload extracts both models", set(prices) == {"mistral-large-4", "deepseek-v4-1-flash-1017"}, prices)
    check(
        "price fragment keeps input/output/cache_read",
        prices["mistral-large-4"] == {"input": 0.7, "output": 2.1, "cache_read": 0.07},
        prices.get("mistral-large-4"),
    )

    # 2. Malformed entries drop that model only - never an invented price.
    broken = {
        "mistral": {
            "models": {
                "good": {"cost": {"input": 1, "output": 2}},
                "no-input": {"cost": {"output": 2}},
                "negative": {"cost": {"input": -1, "output": 2}},
                "nan": {"cost": {"input": float("nan"), "output": 2}},
                "no-cost": {"description": "x"},
                "not-a-dict": 42,
            }
        }
    }
    prices = bridge.extract_mistral_prices(broken)
    check("only the well-formed model survives", list(prices) == ["good"], prices)
    check("cache fields default to absent when omitted", prices["good"] == {"input": 1, "output": 2}, prices["good"])

    # 3. Non-dict / non-mistral payloads read as empty, not as errors.
    check("non-dict payload is empty", bridge.extract_mistral_prices([]) == {})
    check("missing mistral key is empty", bridge.extract_mistral_prices({"other": {}}) == {})
    check("non-dict models is empty", bridge.extract_mistral_prices({"mistral": {"models": []}}) == {})

    # 4. Matching by served id, then by catalog aliases (served mistral-large-4-0
    #    is priced under the publisher's canonical mistral-large-4).
    prices = bridge.extract_mistral_prices(payload)
    catalog = Catalog([Entry("mistral-large-4-0", ["mistral-large-4"]), Entry("deepseek-v4-1-flash-1017")])
    check(
        "alias match finds the canonical-id price",
        bridge.match_model_price("mistral-large-4-0", catalog, prices) == prices["mistral-large-4"],
    )
    check(
        "direct id match",
        bridge.match_model_price("deepseek-v4-1-flash-1017", catalog, prices) == prices["deepseek-v4-1-flash-1017"],
    )
    check("unknown model matches nothing", bridge.match_model_price("nope", catalog, prices) is None)
    check(
        "no catalog still matches by id", bridge.match_model_price("deepseek-v4-1-flash-1017", None, prices) is not None
    )
    check("empty price list matches nothing", bridge.match_model_price("mistral-large-4-0", catalog, {}) is None)

    # 4b. The free tier's catalog entry aliases its PAID sibling; the name
    #     must win so the free model ships without a (paid) price.
    free_catalog = Catalog([Entry("zai-glm-5-3-flash-vibe-free", ["zai-glm-5-3-flash"])])
    paid = {"zai-glm-5-3-flash": {"input": 0.15, "output": 0.5}}
    check(
        "free-tier model never gets the alias-matched paid price",
        bridge.match_model_price("zai-glm-5-3-flash-vibe-free", free_catalog, paid) is None,
    )

    # 5. The disk cache round-trips through the same validator; any IO failure
    #    reads as empty (fail-open), never as an error.
    with tempfile.TemporaryDirectory() as tmp:
        original = bridge.price_cache_path
        bridge.price_cache_path = lambda: os.path.join(tmp, "prices.json")
        try:
            check("missing cache reads as empty", bridge.load_cached_prices() == {})
            bridge.store_cached_prices(prices)
            loaded = bridge.load_cached_prices()
            check("stored cache round-trips", loaded == prices, loaded)
            with open(bridge.price_cache_path(), "w") as handle:
                handle.write("{not json")
            check("corrupt cache reads as empty", bridge.load_cached_prices() == {})
            bridge.price_cache_path = lambda: os.path.join(tmp, "no", "such", "dir", "prices.json")
            # store_cached_prices creates its directory; force an OSError instead:
            bridge.price_cache_path = lambda: "/proc/1/cannot-write-here/prices.json"
            bridge.store_cached_prices(prices)  # must not raise
            check("unwritable cache location is non-fatal", True)
        finally:
            bridge.price_cache_path = original

    # 6. The cache file format is the models.dev shape, so load and store agree.
    with tempfile.TemporaryDirectory() as tmp:
        original = bridge.price_cache_path
        path = os.path.join(tmp, "prices.json")
        bridge.price_cache_path = lambda: path
        try:
            bridge.store_cached_prices(prices)
            with open(path) as handle:
                raw = json.load(handle)
            check(
                "cache file keeps the models.dev envelope",
                raw["mistral"]["models"]["mistral-large-4"]["cost"]["input"] == 0.7,
                raw,
            )
        finally:
            bridge.price_cache_path = original

    if failures:
        print(f"{len(failures)} FAILURES")
        raise SystemExit(1)
    print("ALL PASS")


main()
