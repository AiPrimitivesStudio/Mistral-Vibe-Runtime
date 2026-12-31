"""One model call through the installed Vibe runtime; never starts its tool loop.

Stdio is a private NDJSON transport. Credentials are resolved by Vibe and never
leave this process. This adapter targets mistral-vibe 3.2.x's Python interfaces.
"""

import asyncio
import json
import logging
import math
import os
import pathlib
import re
import sys
from importlib.metadata import version


def emit(value):
    print(json.dumps(value, separators=(",", ":")), flush=True)


def phase(name):
    """Report the startup stage to the parent on stderr (never on stdout).

    A worker that goes silent cannot say where it stopped: the plugin's request
    idle bound kills it, and the last stage it saw is what names the wedge in
    the error instead of leaving it a mystery. Stage names only - no model,
    account, prompt or response data ever rides along.
    """
    print(f"phase:{name}", file=sys.stderr, flush=True)


# The runtime's own logger ("vibe"): the file-handler diagnostics the CLI and
# the bridge share. Stdout is a private NDJSON transport - nothing but emit()
# may write to it - so every bridge diagnostic goes through this logger.
logger = logging.getLogger("vibe")


_TOKEN_PATTERNS = (
    re.compile(r"mstrl_[A-Za-z0-9_\-]+"),
    re.compile(r"sk-[A-Za-z0-9_\-]+"),
    re.compile(r"(?i)bearer\s+[A-Za-z0-9._\-]+"),
    # Bare OIDC ID token (JWT) echoed without a Bearer prefix, e.g. in a URL.
    re.compile(r"eyJ[A-Za-z0-9_\-]{5,}\.[A-Za-z0-9_\-]{5,}\.[A-Za-z0-9_\-]{5,}"),
)


def redact_secrets(text):
    """Keep the real error text, but never leak credentials embedded in it."""
    for pattern in _TOKEN_PATTERNS:
        text = pattern.sub("Bearer <redacted>" if "bearer" in pattern.pattern.lower() else "<redacted>", text)
    return text


_RATE_LIMIT_HEADER_NAMES = ("retry-after", "retry-after-ms", "x-request-id")
_RATE_LIMIT_HEADER_PREFIXES = ("x-ratelimit-", "ratelimitbysize-")


def forwarded_rate_limit_headers(response):
    """Allowlisted, lowercased response headers OpenCode can act on.

    Only rate-limit semantics cross the wire: OpenCode's own retry layer
    parses `retry-after`/`retry-after-ms` into its retry schedule and
    `x-ratelimit-*` into structured limit state. Everything else a
    response carries (cookies, content metadata) stays in the bridge.
    Values pass through verbatim; the parsing belongs to the consumer.
    """
    headers = getattr(response, "headers", None)
    if headers is None:
        return None
    forwarded = {}
    for name, value in headers.items():
        lower = name.lower()
        if lower in _RATE_LIMIT_HEADER_NAMES or lower.startswith(_RATE_LIMIT_HEADER_PREFIXES):
            forwarded[lower] = str(value)
    return forwarded or None


_HTML_BODY_MARKERS = ("<html", "<!doctype html", "<body")


def compact_html_body(message):
    """Collapse an HTML error page embedded in an exception message.

    Upstream edge failures (a Cloudflare 502 bad-gateway page from
    api.mistral.ai) embed a whole HTML document in the SDK error text; that
    markup wall must not flood OpenCode's retry banner. The page's own
    title and the Cloudflare Ray ID ARE the real cause, so they stay; the
    markup goes. Compaction never masks: without a title or a Ray ID the
    original text is kept verbatim, and HTML-free messages are untouched.
    """
    lowered = message.lower()
    found = [lowered.find(marker) for marker in _HTML_BODY_MARKERS]
    starts = [i for i in found if i >= 0]
    if not starts:
        return message
    start = min(starts)
    page = message[start:]
    title = re.search(r"<title[^>]*>(.*?)</title>", page, re.IGNORECASE | re.DOTALL)
    plain = re.sub(r"<[^>]+>", " ", page)
    ray = re.search(r"Cloudflare Ray ID:\s*([0-9a-f]{16})", plain, re.IGNORECASE)
    parts = []
    if title:
        parts.append(re.sub(r"\s+", " ", title.group(1)).strip())
    if ray:
        parts.append(f"Cloudflare Ray ID: {ray.group(1)}")
    if not parts:
        return message
    prefix = message[:start].rstrip()
    summary = "; ".join(parts) + " (HTML body elided)"
    return f"{prefix} {summary}"


def bridge_error_message(error):
    """Turn an exception into an error event with the real cause, status included.

    OpenCode surfaces this text directly in its retry banner, so masking it
    behind a generic "run vibe --setup" hint hides real failures such as 402
    quota, timeouts or auth errors. HTTP failures carry the allowlisted
    response headers (Retry-After on 429 rate limits) and the request URL so
    OpenCode's retry layer can honor the provider's own delay.
    """
    status = getattr(error, "status_code", None)
    response = getattr(error, "response", None)
    if not isinstance(status, int) and response is not None:
        status = getattr(response, "status_code", None)
    message = compact_html_body(redact_secrets(f"{type(error).__name__}: {error}"))
    event = {"type": "error", "message": message}
    # SDKError keeps the whole httpx response on `raw_response` (its own
    # `status_code` attribute does not exist); some errors expose `.response`.
    raw_response = getattr(error, "raw_response", None) or response
    if not isinstance(status, int) and raw_response is not None:
        status = getattr(raw_response, "status_code", None)
    if isinstance(status, int):
        event["status"] = status
    headers = forwarded_rate_limit_headers(raw_response)
    if headers:
        event["headers"] = headers
    request_url = getattr(getattr(raw_response, "request", None), "url", None)
    if isinstance(request_url, str):
        event["url"] = request_url
    return event


def no_credential_message():
    """Explain exactly which credential sources were checked and came up empty."""
    api_key = "set" if os.environ.get("MISTRAL_API_KEY") else "not set"
    oidc = os.environ.get("VIBE_CLI_OIDC_ENABLED") or "not set"
    backend = os.environ.get("PYTHON_KEYRING_BACKEND") or "system default"
    # Multi-account: name the account's own credential store when it is
    # redirected, so a failed account self-identifies instead of pointing
    # at the default ~/.vibe login.
    store = os.environ.get("VIBE_FILE_KEYRING_PATH")
    store_note = f" Credential store: {store}." if store else ""
    return (
        f"No Mistral credential available. Checked - MISTRAL_API_KEY env: {api_key}; "
        f"VIBE_CLI_OIDC_ENABLED: {oidc}; Python keyring backend: {backend} "
        f"(stored Vibe login: not found).{store_note} "
        "Run /opencode-mistral-vibe:accounts login <account> in OpenCode to sign in to the Vibe plan, then retry "
        "(see the plugin's login documentation, docs/reference.md#logging-in)."
    )


# The decoded display identities, keyed by the ID token's digest: a refresh
# that keeps the previous id_token (the CLI's documented behavior) hits the
# cache and never re-decodes. Identity values are display data only; the
# tokens themselves never leave this process.
_IDENTITY_CACHE: dict[str, dict] = {}


def decode_identity(id_token):
    """Decode the display identity (email, name) from an ID token's claims.

    Pure, so the decode is testable in isolation. The claims are the ID
    token's own payload - unverified display data, never an authorization
    decision (the request's credential was resolved by Vibe itself). email
    and name pass through verbatim when they are strings; a missing name
    composes from given_name/family_name. A token without any identity claim
    yields None (the honest absence); a malformed token raises ValueError
    naming the real cause, and the message never contains the token.
    """
    if not isinstance(id_token, str):
        raise ValueError("The OIDC ID token must be a string")
    segments = id_token.split(".")
    if len(segments) < 2 or not segments[0] or not segments[1]:
        raise ValueError("The OIDC ID token is malformed (not a JWT: header.payload.signature)")
    payload = segments[1]
    payload += "=" * (-len(payload) % 4)
    import base64
    import binascii

    try:
        claims = json.loads(base64.urlsafe_b64decode(payload.encode("ascii")))
    except (binascii.Error, ValueError, UnicodeError) as error:
        raise ValueError(f"The OIDC ID token payload does not decode ({type(error).__name__}: {error})")
    if not isinstance(claims, dict):
        raise ValueError("The OIDC ID token claims are not an object")
    identity = {}
    email = claims.get("email")
    if email is not None:
        if not isinstance(email, str):
            raise ValueError("The OIDC ID token email claim is not a string")
        identity["email"] = email
    name = claims.get("name")
    if name is None:
        name_parts = []
        for part_name in ("given_name", "family_name"):
            part = claims.get(part_name)
            if part is None:
                continue
            if not isinstance(part, str):
                raise ValueError(f"The OIDC ID token {part_name} claim is not a string")
            name_parts.append(part)
        name = " ".join(name_parts) or None
    if name is not None:
        if not isinstance(name, str):
            raise ValueError("The OIDC ID token name claim is not a string")
        identity["name"] = name
    if not identity:
        return None
    return identity


def stored_identity(mistral):
    """The signed-in session's display identity, or None when absent.

    The session is read through the CLI's OWN credential machinery
    (read_stored_oidc_tokens - the same read /status performs), never by
    parsing the store file. An API-key credential has no ID token, so its
    identity is honestly absent even when a session sits in the store. A
    read or decode failure propagates with its real cause (the existing
    never-mask discipline); the decode is cached per ID token, so a refresh
    that keeps the previous id_token never re-decodes.
    """
    from hashlib import sha256

    try:
        from vibe.core.platform_auth._api_key import ApiKeyPlatformCredentialProvider
    except ImportError:  # pragma: no cover - the pinned 3.2.x runtime ships this module
        ApiKeyPlatformCredentialProvider = None
    if ApiKeyPlatformCredentialProvider is not None and isinstance(
        getattr(mistral, "credentials", None), ApiKeyPlatformCredentialProvider
    ):
        return None
    from vibe.setup.auth._oidc_runtime import read_stored_oidc_tokens

    tokens = read_stored_oidc_tokens()
    if tokens is None:
        return None
    id_token = tokens.id_token.get_secret_value()
    if not id_token:
        return None
    revision = sha256(id_token.encode()).hexdigest()
    if revision not in _IDENTITY_CACHE:
        _IDENTITY_CACHE[revision] = decode_identity(id_token)
    return _IDENTITY_CACHE[revision]


# OIDC token resolution/refresh performs network I/O; without a bound a hang
# before the completion starts would bypass every other timeout in the bridge.
CREDENTIAL_TIMEOUT_S = 30


async def bounded(awaitable, timeout_s):
    """Await with a bound so a hang surfaces as a real TimeoutError, not a stuck bridge."""
    async with asyncio.timeout(timeout_s):
        return await awaitable


def extract_oidc_token(extra_headers):
    """Remove and return the bearer token the Vibe runtime supplies via OIDC.

    Fails with a real cause when the headers do not carry the expected
    'Authorization: Bearer <token>' entry, instead of a bare KeyError or a
    silently mangled credential.
    """
    value = extra_headers.pop("Authorization", None)
    if not isinstance(value, str) or not value.startswith("Bearer "):
        raise ValueError("OIDC headers from the Vibe runtime are missing the 'Authorization: Bearer <token>' entry")
    return value[len("Bearer ") :]


# The budget read is one small first-party GET; the same 10 s bound the TS
# side applies to budget fetches keeps a hung platform from stalling it.
BUDGET_TIMEOUT_S = 10
BUDGET_PATH = "billing/budget"

# Mid-stream silence bound (seconds): the runtime owns the between-chunks
# guard so it holds regardless of the host's TS idle bound or the user's
# vibe config. TTFT is NOT bounded here - the TS-side request idle bound
# (300s) covers slow-but-healthy first tokens.
STREAM_IDLE_TIMEOUT_S = 120

# Live model prices. The Vibe model-catalog endpoint carries no pricing and no
# first-party pricing route answers under the OIDC credential, so the bridge
# polls the machine-readable public price list (models.dev, which mirrors
# mistral.ai/pricing) on every catalog probe - never a shipped static table
# that can drift. The last good payload is cached on disk next to Vibe's own
# catalog cache. Fail-open by design: any fetch/parse error falls back to the
# cache, then to no prices, and a model without a price simply ships without
# one (the plugin renders an honest "no price entry" line - never an invented
# number). The request carries no credential.
PRICES_URL = "https://models.dev/api.json"
PRICES_TIMEOUT_S = 5
PRICES_CACHE_FILE = "opencode-mistral-vibe-prices.json"


def price_cache_path():
    from vibe.core.paths import MODEL_CATALOG_CACHE_FILE

    return os.path.join(os.path.dirname(MODEL_CATALOG_CACHE_FILE.path), PRICES_CACHE_FILE)


def extract_mistral_prices(payload):
    """Validate a models.dev payload into {model key: price fragment}.

    Pure so it is testable in isolation. Only finite, non-negative numbers
    survive; a malformed entry drops that model only - never an invented price.
    """
    prices = {}
    try:
        models = payload.get("mistral", {}).get("models", {})
    except AttributeError:
        return prices
    if not isinstance(models, dict):
        return prices
    for model_id, info in models.items():
        if not isinstance(model_id, str) or not isinstance(info, dict):
            continue
        cost = info.get("cost")
        if not isinstance(cost, dict):
            continue
        entry = {}
        for key in ("input", "output"):
            value = cost.get(key)
            if _finite_number(value) and value >= 0:
                entry[key] = value
            else:
                entry = None
                break
        if entry is None:
            continue
        for key in ("cache_read", "cache_write"):
            value = cost.get(key)
            if _finite_number(value) and value >= 0:
                entry[key] = value
        prices[model_id] = entry
    return prices


# The Vibe plan's free tier is named, not priced: the public price list does
# not list "-vibe-free" models, but their catalog entry aliases the paid
# sibling (zai-glm-5-3-flash-vibe-free aliases zai-glm-5-3-flash), so alias
# matching would attach the PAID price to the free model. The name wins: such
# models ship without a price and the TS side applies the explicit zero.
FREE_MODEL_SUFFIX = "-vibe-free"


def match_model_price(model_id, catalog, prices):
    """The live price for one served model, matched by id or any catalog alias.

    The served catalog keys models by alias while the price list keys by the
    publisher's canonical id (served `mistral-large-4-0` is priced as
    `mistral-large-4`), so every alias of the model's catalog entry is tried.
    None when no live price is known - the caller then omits the field.
    """
    if not prices or model_id.endswith(FREE_MODEL_SUFFIX):
        return None
    keys = [model_id]
    if catalog is not None:
        for entry in catalog.models:
            if entry.id == model_id or model_id in entry.aliases:
                keys.append(entry.id)
                keys.extend(entry.aliases)
    for key in keys:
        price = prices.get(key)
        if price is not None:
            return price
    return None


def load_cached_prices():
    """The last good price list from disk, or {} - any failure reads as absent."""
    try:
        with open(price_cache_path()) as handle:
            return extract_mistral_prices(json.load(handle))
    except (OSError, ValueError):
        return {}


def store_cached_prices(prices):
    """Atomically persist the normalized price list; failures are non-fatal."""
    try:
        path = price_cache_path()
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w") as handle:
            json.dump({"mistral": {"models": {key: {"cost": value} for key, value in prices.items()}}}, handle)
        os.replace(tmp, path)
    except OSError:
        pass


async def resolve_prices():
    """(prices, source) for a catalog probe: live fetch, else disk cache, else empty."""
    try:
        import httpx2
        from vibe.utils.http import VibeAsyncHTTPClient, build_ssl_context

        client = VibeAsyncHTTPClient(timeout=httpx2.Timeout(PRICES_TIMEOUT_S), verify=build_ssl_context())
        try:
            response = await bounded(client.get(PRICES_URL), PRICES_TIMEOUT_S)
            response.raise_for_status()
            prices = extract_mistral_prices(response.json())
        finally:
            await client.aclose()
    except Exception:  # noqa: BLE001 - fail-open: the disk cache, then no prices
        prices = {}
    if prices:
        store_cached_prices(prices)
        return prices, "remote"
    cached = load_cached_prices()
    return (cached, "cache") if cached else ({}, "none")


# The account's own model list. The curated catalog endpoint advertises the
# plan's chosen subset; the same credential can also list every model the
# account can run (GET {api_base}/models). On a probe the uncovered
# chat-capable ids join the catalog BEFORE it is stored and applied, so they
# seed Vibe's config and the plugin both shows and completes them.
# Fail-open by design: any fetch/parse error is logged with its real cause and
# the catalog emits unchanged - the account list must never break the catalog.
ACCOUNT_MODELS_TIMEOUT_S = 5
ACCOUNT_MODELS_PATH = "/models"

# Non-chat families the raw /v1/models list can contain. HEURISTIC AND
# EXTENDABLE: a family excludes an id when it appears as one of the id's
# dash-separated tokens (lowercased), wherever the token sits - so
# "mistral-embed-2312", "mistral-ocr-latest", "codestral-fim-latest" and
# "voxtral-small-latest" are all excluded, while chat-capable families
# (magistral-*, ministral-*, devstral-*, a fim-less codestral-*) are kept.
# Extend this tuple when Mistral ships a new non-chat family; a chat model an
# unknown family lets through still completes over the same endpoint.
NON_CHAT_MODEL_FAMILIES = ("embed", "ocr", "moderation", "fim", "realtime", "transcribe", "tts", "voxtral")


def is_chat_capable_model_id(model_id):
    """True unless the id names a known non-chat family (the heuristic denylist)."""
    tokens = model_id.lower().split("-")
    return not any(family in tokens for family in NON_CHAT_MODEL_FAMILIES)


def extract_account_model_ids(payload):
    """The distinct model ids in one /v1/models payload, in serve order.

    Pure and tolerant: whatever is not a model id is skipped, never invented -
    a malformed payload yields [] instead of an error.
    """
    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(data, list):
        return []
    ids = []
    for item in data:
        model_id = item.get("id") if isinstance(item, dict) else None
        if isinstance(model_id, str) and model_id and model_id not in ids:
            ids.append(model_id)
    return ids


def merged_catalog_entry(model_id):
    """One off-catalog entry in the catalog's own shape: conservative facts only.

    The conservative event facts (name=id, context 0, output 0, images false,
    efforts [], function_calling true, hidden false) expressed so the entry
    survives the catalog layer: `label` is the id (the event's name), the
    context is None (the mapping forbids 0, the event renders 0), the output
    is unset (likewise), vision is false, and reasoning is the single "off"
    level - an empty list would crash the layer's default-level lookup, and
    "off" is the one level every chat model accepts. function_calling true is
    what keeps the layer from dropping the entry at all.
    """
    return {
        "id": model_id,
        "label": model_id,
        "aliases": [],
        "max_context_length": None,
        "parameters": {"reasoning": ["off"]},
        "capabilities": {"completion_chat": True, "function_calling": True, "vision": False},
    }


def merge_account_models(catalog_models, account_ids, offered_ids=()):
    """The catalog entries for the account's chat models the catalog omits.

    Pure so the offline suite pins the whole merge. An account id merges when
    it is chat-capable (the denylist above) and uncovered: not a catalog
    entry's id nor one of its aliases, and not an id the event already offers
    (built-in models the catalog does not mention). The entries are in the
    catalog's own conservative shape (merged_catalog_entry) and join the
    catalog BEFORE it is stored and applied, so they seed Vibe's config and
    the surfaced models complete instead of only being listed; the emit loop
    then tags them `curated: false` and attaches their live price.
    """
    covered = set(offered_ids)
    for entry in catalog_models:
        covered.add(entry.id)
        covered.update(getattr(entry, "aliases", None) or [])
    entries = []
    for model_id in account_ids:
        if not isinstance(model_id, str) or not model_id or model_id in covered:
            continue
        if not is_chat_capable_model_id(model_id):
            continue
        entries.append(merged_catalog_entry(model_id))
        covered.add(model_id)
    return entries


def account_models_url(api_base):
    """The account list URL: {api_base}/models, a trailing slash normalized."""
    return f"{api_base.rstrip('/')}{ACCOUNT_MODELS_PATH}"


async def _account_models_request(api_base, credential):
    """One GET {api_base}/models under the catalog's credential machinery.

    The same client construction and credential_request call the catalog
    client makes - the pinned credential is reused, never a new auth path.
    """
    import httpx2
    from vibe.core.platform_auth._mistral import credential_request
    from vibe.utils.http import VibeAsyncHTTPClient, build_ssl_context

    url = account_models_url(api_base)
    client = VibeAsyncHTTPClient(timeout=httpx2.Timeout(ACCOUNT_MODELS_TIMEOUT_S), verify=build_ssl_context())
    try:
        response = await bounded(credential_request(credential, "GET", url, client=client), ACCOUNT_MODELS_TIMEOUT_S)
        response.raise_for_status()
        return response.json()
    finally:
        await client.aclose()


async def fetch_account_model_ids(api_base, credential):
    """The ids the account's /v1/models lists; [] when anything fails.

    Fail-open: the account list must never break the catalog. Every failure
    is logged with its real cause (redacted) at the diagnostics level.
    """
    try:
        return extract_account_model_ids(await _account_models_request(api_base, credential))
    except Exception as error:  # noqa: BLE001 - fail-open: the catalog emits unchanged
        logger.warning(
            "Account model list fetch failed (%s); the curated catalog emits unchanged",
            redact_secrets(f"{type(error).__name__}: {error}"),
        )
        return []


def _finite_number(value):
    """True for a plain int/float that is finite (bools never count)."""
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _validated_window(index, entry):
    """Validate one windows entry; raise ValueError naming the real cause.

    Required: string name, finite usage_percentage, and an amount that is
    either a finite number or an explicit null - the API's unavailable-limit
    semantics for that window (issue #47), carried through verbatim as None,
    never omitted, never a sentinel, never invented as a numeric limit. A
    MISSING amount stays malformed, as does any non-finite non-null amount.
    Optional, type-checked when present (matching the protocol's zod schema
    field for field): finite used, string counts_for, boolean included,
    string-or-number resets_at. Anything else the API might add stays out of
    the event. A malformed entry fails the WHOLE event: a dropped at-limit
    window could fake headroom and clear the usage-limited state wrongly, so
    no entry is ever silently dropped.
    """
    if not isinstance(entry, dict):
        raise ValueError(f"Budget response windows[{index}] must be an object")
    if not isinstance(entry.get("name"), str):
        raise ValueError(f"Budget response windows[{index}] must have a string name")
    if "amount" not in entry:
        raise ValueError(f"Budget response windows[{index}] must have a finite amount")
    amount = entry["amount"]
    if amount is not None and not _finite_number(amount):
        raise ValueError(f"Budget response windows[{index}] must have a finite amount")
    if not _finite_number(entry.get("usage_percentage")):
        raise ValueError(f"Budget response windows[{index}] must have a finite usage_percentage")
    window = {"name": entry["name"], "amount": amount, "usage_percentage": entry["usage_percentage"]}
    if "used" in entry:
        if not _finite_number(entry["used"]):
            raise ValueError(f"Budget response windows[{index}] used must be a finite number")
        window["used"] = entry["used"]
    if "counts_for" in entry:
        if not isinstance(entry["counts_for"], str):
            raise ValueError(f"Budget response windows[{index}] counts_for must be a string")
        window["counts_for"] = entry["counts_for"]
    if "included" in entry:
        if not isinstance(entry["included"], bool):
            raise ValueError(f"Budget response windows[{index}] included must be a boolean")
        window["included"] = entry["included"]
    if "resets_at" in entry:
        resets_at = entry["resets_at"]
        if isinstance(resets_at, bool) or not isinstance(resets_at, (str, int, float)):
            raise ValueError(f"Budget response windows[{index}] resets_at must be a string or number")
        window["resets_at"] = resets_at
    return window


def budget_event(payload):
    """Validate one billing/budget payload into the bridge's budget event.

    Pure so the parser is testable in isolation. vibe_budget is read first and
    api_budget is the fallback (the same reading mistral-usage uses); the two
    budget figures must both be present and finite - a malformed response
    raises ValueError with the real cause instead of inventing a figure.
    currency and reset_at pass through verbatim when they are plain strings or
    numbers; anything else the API might add stays out of the event. The
    windows array (the period-agnostic per-window figures) is validated
    strictly and mapped verbatim when present: window names are carried, never
    interpreted.
    """
    detail = payload.get("vibe_budget") or payload.get("api_budget") or {}
    usage = detail.get("usage_percentage")
    initial = detail.get("initial_budget")
    if not _finite_number(usage) or not _finite_number(initial):
        raise ValueError("Budget response must include finite usage_percentage and initial_budget")
    event = {"type": "budget", "usage_percentage": usage, "initial_budget": initial}
    if isinstance(detail.get("currency"), str):
        event["currency"] = detail["currency"]
    reset_at = detail.get("reset_at")
    if isinstance(reset_at, (str, int, float)) and not isinstance(reset_at, bool):
        event["reset_at"] = reset_at
    windows = detail.get("windows")
    if windows is not None:
        if not isinstance(windows, list):
            raise ValueError("Budget response windows must be an array")
        event["windows"] = [_validated_window(index, entry) for index, entry in enumerate(windows)]
    return event


async def main():
    release = version("mistral-vibe")
    if not release.startswith("3.2."):
        emit(
            {
                "type": "error",
                "message": f"This integration requires mistral-vibe 3.2.x (running {release}). Install it with uv tool install mistral-vibe==3.2.2.",
            }
        )
        return

    from pydantic import TypeAdapter
    from vibe.core.config import (
        DEFAULT_ACTIVE_MODEL_CONFIG,
        build_default_orchestrator,
        load_dotenv_values,
    )
    from vibe.core.config.harness_files import init_harness_files_manager
    from vibe.utils.http import with_user_agent

    if "--warm" in sys.argv:
        # Pre-warmed worker: load every heavy module now and wait for the request
        # on stdin. Config, credentials and the catalog are still read per request.
        from mistralai_vibe_local_harness.protocol import RustMessage, RustToolDefinition  # noqa: F401
        from mistralai_vibe_local_harness.vibe import LocalRuntimeAdapterConfig  # noqa: F401
        from mistralai_vibe_local_harness.vibe.adapters.mistral import (  # noqa: F401
            execute_mistral_completion,
        )
        from vibe.core.config.layers.model_catalog import apply_model_catalog  # noqa: F401
        from vibe.core.llm.completion import _compile_reasoning  # noqa: F401
        from vibe.core.llm.reasoning import profile_thinking  # noqa: F401
        from vibe.core.model_catalog import load_cached_model_catalog  # noqa: F401

    line = sys.stdin.readline()
    if not line:
        return  # Parent went away before sending a request.
    request = json.loads(line)
    phase("start")
    init_harness_files_manager("user")
    load_dotenv_values()
    # Only user model/connection settings; project tools, hooks and instructions
    # belong to OpenCode. No Vibe session or agent manager is constructed.
    orchestrator = await build_default_orchestrator()
    config = orchestrator.config
    phase("ready")
    if request["type"] == "budget":
        # A budget request needs no catalog: it reads the account's own plan
        # budget from the platform, under the same credential the completion
        # would carry, and returns before any catalog work happens.
        try:
            from vibe.core.platform_auth import MistralPlatformHTTPClient
            from vibe.core.platform_auth._mistral import mistral_credentials
        except ImportError as error:
            emit(
                {
                    "type": "error",
                    "message": f"The installed mistral-vibe runtime lacks the platform billing API "
                    f"({type(error).__name__}: {error}). Reinstall the pinned runtime: "
                    f"uv tool install --force mistral-vibe=={release}.",
                }
            )
            return
        mistral = mistral_credentials(config, None)
        if mistral is None:
            emit({"type": "error", "message": no_credential_message()})
            return
        api_base = mistral.provider.api_base.rstrip("/")
        async with MistralPlatformHTTPClient(
            base_url=api_base, credentials=mistral.credentials, timeout=BUDGET_TIMEOUT_S
        ) as client:
            response = await oidc_with_diagnosis(bounded(client.get(BUDGET_PATH), BUDGET_TIMEOUT_S), api_base)
            response.raise_for_status()
        event = budget_event(response.json())
        # The signed-in session's display identity rides the same event, at
        # the same cadence, for the same account: display data only, decoded
        # through the CLI's own credential machinery and cached per token.
        # Absent for API-key credentials and signed-out stores; a malformed
        # token fails the event with its real cause (never masked, never a
        # silently dropped field).
        identity = stored_identity(mistral)
        if identity is not None:
            event["identity"] = identity
        emit(event)
        return
    from vibe.core import model_catalog
    from vibe.core.config.layers.model_catalog import apply_model_catalog

    # The ids the account-models merge added to the catalog on this probe
    # (3.1.2+ only); the emit marks them curated: false. Empty on every other
    # path.
    merged_ids: list[str] = []

    # Building Vibe's config leaves its model-catalog layer empty. Populate it
    # exactly as the CLI does, without persisting an experimental flag in Vibe.
    # The catalog helpers changed within 3.1.x: since 3.1.2 fetching and storing
    # are separate calls and the on-disk cache is keyed by the fetching account
    # and endpoint.
    #
    # fetch_fresh is the branch-appropriate "fetch and store now" call a
    # generate request uses when its model is missing from the loaded catalog;
    # refresh_note names what that attempt actually did so the miss error stays
    # honest instead of guessing.
    refresh_note = ""
    fetch_fresh = None
    if hasattr(model_catalog, "fetch_and_cache_model_catalog"):
        # 3.1.0/3.1.1: one call fetches and stores, keyed by the user config.
        catalog = model_catalog.load_cached_model_catalog(config)
        source = "cache" if catalog is not None else "local"
        if request["type"] == "probe" or catalog is None:
            try:
                async with asyncio.timeout(5):
                    latest = await model_catalog.fetch_and_cache_model_catalog(
                        config.model_copy(update={"experimental_enable_model_catalog": True})
                    )
            except TimeoutError:
                latest = None
            if latest is not None:
                catalog = latest
                source = "remote"

        async def fetch_fresh():  # noqa: F811 - the legacy branch's fetch
            return await model_catalog.fetch_and_cache_model_catalog(
                config.model_copy(update={"experimental_enable_model_catalog": True})
            )
    else:
        # 3.2.2: resolve the credential provider once and key the disk cache
        # the way the CLI does (principal, principal@api_base off-default).
        from vibe.core.config._defaults import DEFAULT_MISTRAL_API_BASE
        from vibe.core.model_catalog import (
            load_cached_model_catalog,
            store_cached_model_catalog,
        )
        from vibe.core.model_catalog.client import fetch_model_catalog
        from vibe.core.model_catalog.models import (
            ModelCatalogResponse,
            parse_model_catalog_response,
        )
        from vibe.core.platform_auth._mistral import (
            mistral_credentials,
            resolve_principal,
        )

        mistral = mistral_credentials(config, None)
        if mistral is not None:
            api_base = mistral.provider.api_base.rstrip("/")
            # 3.2.2: the provider itself (the frozen .pinned() is gone); every
            # downstream call (the catalog fetch, the account models list, the
            # credential_request) takes the PlatformCredentialProvider.
            credential = mistral.credentials
            principal = await oidc_with_diagnosis(bounded(resolve_principal(mistral), CREDENTIAL_TIMEOUT_S), api_base)
            disk_key = (
                None
                if principal is None
                else principal
                if api_base == DEFAULT_MISTRAL_API_BASE
                else f"{principal}@{api_base}"
            )
            record = load_cached_model_catalog(disk_key) if disk_key else None
            catalog = record[0] if record is not None else None
            source = "cache" if catalog is not None else "local"
        else:
            api_base = ""
            credential = None
            disk_key = None
            catalog = None
            source = "local"
        if request["type"] == "probe" or catalog is None:
            latest = None
            try:
                async with asyncio.timeout(5):
                    latest = await fetch_model_catalog(api_base, credential) if credential is not None else None
            except TimeoutError:
                pass
            merged_ids = []
            if latest is not None and request["type"] == "probe" and credential is not None and api_base:
                # Alongside the catalog fetch: the account's own model list,
                # under the same pinned credential. Its uncovered chat models
                # join the catalog BEFORE it is stored and applied, so the
                # entries seed Vibe's config and the surfaced models complete
                # instead of only being listed (the completion path re-reads
                # the stored catalog from the cache). Fail-open: a failed list
                # merges nothing (the real cause is logged) and the catalog
                # emits unchanged; an entry the parse rejects is skipped, never
                # fatal (the catalog's own tolerance).
                merged_entries = merge_account_models(
                    latest.models,
                    await fetch_account_model_ids(api_base, credential),
                    offered_ids=orchestrator.config.available_models(),
                )
                if merged_entries:
                    parsed = parse_model_catalog_response({"models": merged_entries})
                    if parsed is not None and parsed.models:
                        merged_ids = [entry.id for entry in parsed.models]
                        latest = ModelCatalogResponse(models=[*latest.models, *parsed.models])
            if latest is not None:
                catalog = latest
                source = "remote"
                if disk_key:
                    store_cached_model_catalog(disk_key, latest)

        if credential is not None and api_base:

            async def fetch_fresh():  # noqa: F811 - the 3.2.2 branch's fetch
                latest = await fetch_model_catalog(api_base, credential)
                if latest is not None and disk_key:
                    store_cached_model_catalog(disk_key, latest)
                return latest

    # A generate request otherwise trusts the on-disk catalog (fetches belong
    # to probes). When the requested model is not in the loaded catalog, fetch
    # once and re-check before declaring it gone: a model-list update must
    # never require a reconnect.
    if (
        request["type"] == "generate"
        and fetch_fresh is not None
        and catalog is not None
        and request["model"] not in {entry.id for entry in catalog.models}
    ):
        latest = None
        try:
            async with asyncio.timeout(5):
                latest = await fetch_fresh()
        except TimeoutError:
            latest = None
        if latest is not None:
            catalog = latest
            source = "remote"
            refresh_note = "refreshed just now"
        else:
            refresh_note = "the fresh fetch returned nothing (see the diagnostics log)"

    if catalog is not None:
        await apply_model_catalog(orchestrator, catalog)
        config = orchestrator.config

    models = {
        alias: model
        for alias, model in config.available_models().items()
        if str(config.get_provider_for_model(model).backend) == "mistral"
    }
    # Keep the built-in route resolvable for existing sessions, but do not offer
    # it twice when the catalog identifies its canonical replacement. A user's
    # changed model settings are a distinct choice, even with the same label.
    legacy = DEFAULT_ACTIVE_MODEL_CONFIG
    shadowed = (
        catalog is not None
        and models.get(legacy.alias) == legacy
        and any(
            entry.id != legacy.alias
            and entry.id in models
            and models[entry.id].provider == legacy.provider
            and (legacy.alias in entry.aliases or legacy.name in entry.aliases)
            for entry in catalog.models
        )
    )
    if request["type"] == "probe":
        # Live prices ride the catalog probe: fetched fresh every time (the
        # 30-minute catalog tick and startup both probe), with the disk cache
        # as last-good. A model with no known price ships without a `price`
        # field - the plugin renders that honestly instead of inventing one.
        # The merged account models arrive through the config (they are part
        # of the catalog this probe stored and applied), so this mapping is
        # their authenticated, priced treatment too; the ids the merge added
        # are tagged curated: false here - the catalog shape has no field to
        # carry the flag through the apply.
        prices, prices_source = await resolve_prices()
        emit(
            {
                "type": "catalog",
                "version": release,
                "source": source,
                "prices_source": prices_source,
                "models": [
                    {
                        "id": alias,
                        "name": model.display_name or alias,
                        "context": model.max_context_length or 0,
                        "output": model.max_output_tokens or 0,
                        "images": bool(model.supports_images),
                        "efforts": model.thinking_levels or [],
                        "hidden": shadowed and alias == legacy.alias,
                        # 3.2.2: the OIDC marker is gone (resolve_api_key
                        # answers None in OIDC mode), so availability is the
                        # resolved platform credential itself - every catalog
                        # model rides it.
                        "authenticated": credential is not None,
                        **({"price": price} if (price := match_model_price(alias, catalog, prices)) else {}),
                        **({"curated": False} if alias in merged_ids else {}),
                    }
                    for alias, model in models.items()
                ],
            }
        )
        return

    from mistralai_vibe_local_harness.protocol import RustMessage, RustToolDefinition
    from mistralai_vibe_local_harness.vibe import (
        LocalModelRoute,
        LocalRuntimeAdapterConfig,
        ProviderCredentialSnapshot,
    )
    from mistralai_vibe_local_harness.vibe.adapters.mistral import (
        execute_mistral_completion,
    )
    from vibe.core.llm.completion import _compile_reasoning
    from vibe.core.llm.reasoning import profile_thinking

    model = models.get(request["model"])
    if model is None:
        # Non-retryable on purpose: OpenCode's retry schedule must not re-issue
        # a request for a model the catalog does not serve (that loop was the
        # "Retrying · attempt 4" seen in the field). The 404 tells the client
        # the truth and points at the picker, which the catalog refresh keeps
        # current without any reconnect.
        detail = f" - the catalog was {refresh_note}." if refresh_note else "."
        emit(
            {
                "type": "error",
                "status": 404,
                "message": (
                    f"Model {request['model']} is not in Vibe's model catalog for this "
                    f"account{detail} Pick a current model from the model list; it "
                    "refreshes automatically."
                ),
            }
        )
        return
    provider = config.get_provider_for_model(model)
    # THE 3.2.2 CREDENTIAL FLOW: mistral_credentials builds the right provider
    # per the active mechanism (OIDC or API key - the marker detection and the
    # oidc_headers call are gone with 3.1.x); the resolution rides the
    # runtime's cross-process refresh lock; a credential refusal surfaces its
    # real reason (never masked).
    from vibe.core.platform_auth import PlatformCredentialRequired
    from vibe.core.platform_auth._mistral import mistral_credentials, resolve_snapshot

    phase("credentials")
    resolved = await platform_headers(mistral_credentials, resolve_snapshot, config, provider.api_base)
    if resolved is None:
        emit({"type": "error", "message": no_credential_message()})
        return
    if isinstance(resolved, PlatformCredentialRequired):
        emit({"type": "error", "message": required_message(resolved)})
        return
    extra_headers = dict(resolved.headers)
    token = extract_oidc_token(extra_headers)
    if not token:
        emit({"type": "error", "message": no_credential_message()})
        return
    effort = request.get("effort")
    if effort is not None:
        if effort not in (model.thinking_levels or []):
            emit(
                {
                    "type": "error",
                    "message": "The selected reasoning effort is not supported by this Vibe model.",
                }
            )
            return
        model = model.model_copy(update={"thinking": effort})
    adapter = LocalRuntimeAdapterConfig(
        provider=provider.name,
        backend="mistral",
        base_url=provider.api_base,
        max_tokens=request.get("maxTokens"),
        extra_headers=with_user_agent(provider.extra_headers, provider.backend),
        emits_finish_reason=provider.emits_finish_reason,
        timeout_s=config.api_timeout,
        stream_idle_timeout_s=STREAM_IDLE_TIMEOUT_S,
        # OpenCode owns retries; replaying a partially emitted stream duplicates it.
        retry_max_elapsed_time_s=0,
        enable_system_trust_store=config.enable_system_trust_store,
    )
    compiled = _compile_reasoning(model, adapter)
    route = LocalModelRoute(
        model=model.name,
        temperature=request.get("temperature", model.temperature),
        top_p=request.get("topP", model.top_p),
        thinking=profile_thinking(compiled),
        reasoning=compiled.profile.format.reasoning,
        max_output_tokens=model.max_output_tokens,
    )

    async def delta(value):
        if value.text:
            emit({"type": "text", "text": value.text})
        if value.reasoning:
            emit({"type": "reasoning", "text": value.reasoning})

    # The API call starts here: a worker silent past this stage is waiting on
    # the network, not on startup or on the credential resolution above.
    phase("sent")
    result = await execute_mistral_completion(
        TypeAdapter(list[RustMessage]).validate_python(request["messages"]),
        TypeAdapter(list[RustToolDefinition]).validate_python(request["tools"]),
        adapter,
        ProviderCredentialSnapshot(token=token, headers=extra_headers, revision="vibe"),
        route,
        metadata=completion_metadata(release),
        on_delta=delta,
    )
    emit({"type": "result", **result.model_dump(mode="json", by_alias=True)})


async def platform_headers(mistral_credentials, resolve_snapshot, config, api_base):
    """The live platform authorization headers for one request (the 3.2.2 flow).

    The orchestration is pure over its injected deps so the contract runs
    offline: mistral_credentials(config, None) builds the right provider per
    the active mechanism (OIDC or API key) and None means no credential at
    all; the resolution rides the runtime's cross-process refresh lock (the
    3.2.2 fix); a PlatformCredentialRequired is returned AS-IS so the caller
    surfaces its real reason (never masked); anything else raises through
    oidc_with_diagnosis with the real cause enriched.
    """
    mistral = mistral_credentials(config, None)
    if mistral is None:
        return None
    return await oidc_with_diagnosis(
        bounded(resolve_snapshot(mistral.credentials, api_base), CREDENTIAL_TIMEOUT_S), api_base
    )


def required_message(required):
    """The never-masked message for a platform credential refusal: the real reason."""
    return (
        f"Mistral authentication is required ({required.reason}). "
        "Run /opencode-mistral-vibe:accounts login <account> in OpenCode to sign in to the Vibe plan, then retry; "
        "reconnect the account in /connect afterwards."
    )


async def network_diagnostic(api_base):
    """Actually try to reach the endpoint so the reported cause is observed, never guessed."""
    import urllib.parse

    parsed = urllib.parse.urlparse(api_base if "://" in api_base else f"https://{api_base}")
    host, port = parsed.hostname, parsed.port or (80 if parsed.scheme == "http" else 443)
    if not host:
        return f"network check skipped: no host in {api_base!r}"
    try:
        _, writer = await asyncio.wait_for(asyncio.open_connection(host, port), 3)
        writer.close()
        return (
            f"network check: {host}:{port} reachable; the failure is inside the Vibe "
            "credential store (stale login or refused refresh), not the network"
        )
    except Exception as error:  # noqa: BLE001 - the probe's own failure IS the diagnostic
        return f"network check to {host}:{port} failed: {type(error).__name__}: {error}"


async def oidc_with_diagnosis(awaitable, api_base):
    """Surface the real cause when the Vibe runtime masks an OIDC failure.

    mistral-vibe's _resolve_id_token catches every exception and re-raises
    OidcError("OIDC credential resolution failed; explicitly re-login") from
    None, destroying the cause chain: offline DNS failures, refused
    connections and hangs all look identical to the user. Probe the endpoint
    ourselves and append what is actually observed. The runtime's message is
    kept verbatim; the cause is never invented.
    """
    try:
        return await awaitable
    except Exception as error:
        diagnostic = await network_diagnostic(api_base)
        try:
            enriched = type(error)(f"{error or type(error).__name__} ({diagnostic})")
        except Exception:  # noqa: BLE001 - the constructor may reject a string argument in any way
            # Some Vibe credential errors are not string-constructible:
            # PlatformCredentialUnavailable is raised with a resolved-credential
            # object and reads .reason inside __init__, so handing it a string
            # raises AttributeError. Whatever the constructor rejects, the
            # fallback must still surface the real cause: the original text and
            # type name in the message, the original exception chained as __cause__.
            enriched = RuntimeError(f"{type(error).__name__}: {error} ({diagnostic})")
        raise enriched from error


def completion_metadata(release):
    """Metadata that routes the completion to the Vibe plan budget.

    Mistral routes the request to the Vibe plan budget (instead of the
    pay-per-token API budget) only when the completion body carries
    call_source "vibe_code", like the Vibe host's own requests do.
    """
    return {
        "agent_entrypoint": "programmatic",
        "agent_version": release,
        "client_name": "opencode-mistral-vibe",
        "client_version": release,
        "call_type": "main_call",
        "call_source": "vibe_code",
        "host_kind": "local",
    }


DUMP_FILE_NAME = "opencode-mistral-vibe-errors.log"
DUMP_MAX_BYTES = 100_000
DUMP_ROTATIONS = 3


def crash_dump_path():
    """Best-effort diagnostics log holding the bridge's crash records."""
    return pathlib.Path.home().joinpath(".vibe", DUMP_FILE_NAME)


def rotate_dump(path):
    """Shift rotated copies when the current dump reaches DUMP_MAX_BYTES.

    Size-bounded rotation: the current file moves to .1, .1 to .2 and so on,
    dropping the oldest at DUMP_ROTATIONS, so a long-running server can never
    grow the diagnostics footprint past (DUMP_ROTATIONS + 1) * DUMP_MAX_BYTES.
    Best-effort like every dump operation: rotation failures must never stop
    the fresh record from being written.
    """
    try:
        if not path.exists() or path.stat().st_size < DUMP_MAX_BYTES:
            return
    except OSError:
        return
    try:
        path.with_name(f"{path.name}.{DUMP_ROTATIONS}").unlink(missing_ok=True)
    except OSError:
        pass
    for index in range(DUMP_ROTATIONS - 1, 0, -1):
        try:
            path.with_name(f"{path.name}.{index}").replace(path.with_name(f"{path.name}.{index + 1}"))
        except OSError:
            pass
    try:
        path.replace(path.with_name(f"{path.name}.1"))
    except OSError:
        pass


def report_crash(error):
    """Emit the real cause first, then write a REDACTED record to disk.

    The emitted event is what the user sees in OpenCode's retry banner, so it
    must go out even when the diagnostics dump fails (unwritable home, disk
    full). The dump is debug material only: it must never leak credentials
    embedded in the traceback (AGENTS.md privacy rule). It records the
    structured failure fields from bridge_error_message - the real HTTP
    status (SDKError keeps it on raw_response, not on the exception), the
    allowlisted rate-limit headers (the Retry-After evidence for a 429)
    and the request url - into the size-bounded rotating log
    ~/.vibe/opencode-mistral-vibe-errors.log, so the next real rate limit
    leaves a complete, self-documenting record.
    """
    import traceback

    event = bridge_error_message(error)
    emit(event)
    try:
        path = crash_dump_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        rotate_dump(path)
        lines = [redact_secrets(traceback.format_exc()), f"status_code={event.get('status')}"]
        if event.get("headers"):
            lines.append("headers=" + json.dumps(event["headers"]))
        if event.get("url"):
            lines.append("url=" + event["url"])
        path.write_text("\n".join(lines), encoding="utf-8")
    except Exception:  # noqa: BLE001 - diagnostics are best-effort; the real error already reached the user
        pass


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as error:  # noqa: BLE001 - every failure crosses the process boundary with its real cause
        report_crash(error)
        sys.exit(1)
