"""Unit tests for the bridge's display identity on the budget path.

Run by unit.bridge-identity.test.mjs. Every ID token here is FABRICATED: a
hand-built JWT with known claims and a throwaway signature segment, never a
real session's token, and no token value ever reaches an assertion message
or the output (the privacy rule: identity values are display data, tokens
are secrets).
"""

import asyncio
import base64
import contextlib
import importlib.util
import io
import json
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


def segment(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def fabricated_token(claims):
    """A hand-built JWT carrying the given claims: never a real session's."""
    header = segment(json.dumps({"alg": "none", "typ": "JWT"}).encode())
    payload = segment(json.dumps(claims).encode())
    return f"{header}.{payload}.{segment(b'fabricated-signature')}"


class _Secret:
    """A SecretStr stand-in: the value only ever leaves through the accessor."""

    def __init__(self, value):
        self._value = value

    def get_secret_value(self):
        return self._value


class _Tokens:
    """The stored-session stand-in read_stored_oidc_tokens answers with."""

    def __init__(self, id_token):
        self.id_token = _Secret(id_token)


class FakeApiKeyPlatformCredentialProvider:
    """The fake API-key provider class the bridge's isinstance check reads."""


OIDC_RUNTIME_MODULES = ("vibe.setup", "vibe.setup.auth", "vibe.setup.auth._oidc_runtime")

FAKE_MODULES = (
    "pydantic",
    "vibe",
    "vibe.core",
    "vibe.core.config",
    "vibe.core.config.harness_files",
    "vibe.core.platform_auth",
    "vibe.core.platform_auth._mistral",
    "vibe.core.platform_auth._api_key",
    "vibe.setup",
    "vibe.setup.auth",
    "vibe.setup.auth._oidc_runtime",
    "vibe.utils",
    "vibe.utils.http",
)


def fake_module(name, **attrs):
    module = types.ModuleType(name)
    for key, value in attrs.items():
        setattr(module, key, value)
    return module


BUDGET_PAYLOAD = {"vibe_budget": {"usage_percentage": 42.5, "initial_budget": 10, "currency": "USD"}}


class _FakeResponse:
    def __init__(self, payload):
        self._payload = payload

    def json(self):
        return self._payload

    def raise_for_status(self):
        return None


class _FakePlatformClient:
    """MistralPlatformHTTPClient stand-in: one canned budget answer."""

    def __init__(self, base_url=None, credentials=None, timeout=None):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc_info):
        return False

    async def get(self, path):
        return _FakeResponse(BUDGET_PAYLOAD)


def restore_modules(saved):
    for name, original in saved.items():
        if original is None:
            sys.modules.pop(name, None)
        else:
            sys.modules[name] = original


class _IdentityTypeAdapter:
    def __init__(self, *args, **kwargs):
        pass

    def validate_python(self, value, **kwargs):
        return value


def install_fakes(holder):
    """Build the fake 3.2.2 runtime for the identity scenarios.

    holder carries the scenario: the credentials object the config resolves
    (a plain provider stand-in, or an instance of the fake API-key provider
    class) and the stored session token the CLI's own machinery reports
    (None for signed out, a non-JWT string for the malformed case).
    """
    config = types.SimpleNamespace()
    holder.setdefault("config", config)
    calls = {"reads": 0}

    async def build_default_orchestrator():
        return types.SimpleNamespace(config=config)

    def mistral_credentials(config_arg, factory):
        return types.SimpleNamespace(
            credentials=holder["credentials"],
            provider=types.SimpleNamespace(api_base="https://api.mistral.ai"),
        )

    def read_stored_oidc_tokens():
        calls["reads"] += 1
        token = holder.get("stored_token")
        return None if token is None else _Tokens(token)

    core_config = fake_module(
        "vibe.core.config",
        DEFAULT_ACTIVE_MODEL_CONFIG=types.SimpleNamespace(alias="legacy-model"),
        build_default_orchestrator=build_default_orchestrator,
        load_dotenv_values=lambda: None,
    )
    platform_auth = fake_module("vibe.core.platform_auth", MistralPlatformHTTPClient=_FakePlatformClient)
    platform_auth_mistral = fake_module("vibe.core.platform_auth._mistral", mistral_credentials=mistral_credentials)
    platform_auth_api_key = fake_module(
        "vibe.core.platform_auth._api_key", ApiKeyPlatformCredentialProvider=FakeApiKeyPlatformCredentialProvider
    )
    oidc_runtime = fake_module("vibe.setup.auth._oidc_runtime", read_stored_oidc_tokens=read_stored_oidc_tokens)
    core = fake_module("vibe.core", platform_auth=platform_auth)
    fakes = {
        "pydantic": fake_module("pydantic", TypeAdapter=_IdentityTypeAdapter),
        "vibe": fake_module("vibe"),
        "vibe.core": core,
        "vibe.core.config": core_config,
        "vibe.core.config.harness_files": fake_module(
            "vibe.core.config.harness_files", init_harness_files_manager=lambda mode: None
        ),
        "vibe.core.platform_auth": platform_auth,
        "vibe.core.platform_auth._mistral": platform_auth_mistral,
        "vibe.core.platform_auth._api_key": platform_auth_api_key,
        "vibe.setup": fake_module("vibe.setup"),
        "vibe.setup.auth": fake_module("vibe.setup.auth"),
        "vibe.setup.auth._oidc_runtime": oidc_runtime,
        "vibe.utils": fake_module("vibe.utils"),
        "vibe.utils.http": fake_module("vibe.utils.http", with_user_agent=lambda headers, backend: headers),
    }
    fakes["vibe"].core = core
    fakes["vibe"].utils = fakes["vibe.utils"]
    fakes["vibe"].setup = fakes["vibe.setup"]
    core.config = core_config
    core.platform_auth = platform_auth
    platform_auth._mistral = platform_auth_mistral
    platform_auth._api_key = platform_auth_api_key
    fakes["vibe.setup"].auth = fakes["vibe.setup.auth"]
    fakes["vibe.setup.auth"]._oidc_runtime = oidc_runtime
    saved = {name: sys.modules.get(name) for name in FAKE_MODULES}
    sys.modules.update(fakes)
    return saved, calls


def load_bridge():
    spec = importlib.util.spec_from_file_location("bridge_identity_under_test", BRIDGE)
    bridge = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bridge)
    return bridge


def run_budget_request(holder):
    """Run one budget request through bridge.main(); return (events, error, reads)."""
    saved, calls = install_fakes(holder)
    request = json.dumps({"type": "budget"}) + "\n"
    original_stdin = sys.stdin
    error = None
    events = []
    try:
        bridge = load_bridge()
        bridge.version = lambda name: "3.2.2"
        out = io.StringIO()
        sys.stdin = io.StringIO(request)
        try:
            with contextlib.redirect_stdout(out):
                asyncio.run(bridge.main())
        except Exception as raised:  # noqa: BLE001 - the raise IS the scenario under test
            error = raised
        finally:
            sys.stdin = original_stdin
        events = [json.loads(line) for line in out.getvalue().splitlines() if line.strip()]
    finally:
        restore_modules(saved)
    return events, error, calls


def main():
    bridge = load_bridge()

    # 1. decode_identity: a fabricated JWT with known claims decodes verbatim.
    token = fabricated_token({"email": "fixture@example.invalid", "name": "Fixture Name", "sub": "fixture-sub"})
    check(
        "identity decodes email and name verbatim",
        bridge.decode_identity(token) == {"email": "fixture@example.invalid", "name": "Fixture Name"},
        bridge.decode_identity(token),
    )
    composed = fabricated_token({"email": "fixture@example.invalid", "given_name": "Fixture", "family_name": "Name"})
    check(
        "name composes from given_name and family_name when the name claim is absent",
        bridge.decode_identity(composed) == {"email": "fixture@example.invalid", "name": "Fixture Name"},
        bridge.decode_identity(composed),
    )
    email_only = fabricated_token({"email": "fixture@example.invalid"})
    check(
        "an email-only token decodes to the email alone",
        bridge.decode_identity(email_only) == {"email": "fixture@example.invalid"},
        bridge.decode_identity(email_only),
    )
    check(
        "a token without identity claims yields no identity",
        bridge.decode_identity(fabricated_token({"sub": "fixture-sub"})) is None,
        bridge.decode_identity(fabricated_token({"sub": "fixture-sub"})),
    )

    # 2. Malformed tokens fail loudly with the real cause, never a mask, and
    #    never leak the token into the message.
    not_json_payload = (
        f"{segment(json.dumps({'alg': 'none', 'typ': 'JWT'}).encode())}.{segment(b'not json')}.{segment(b'x')}"
    )
    malformed = [
        ("a token without a JWT structure", "not-a-jwt"),
        ("a payload that is not json", not_json_payload),
        ("claims that are not an object", fabricated_token(["not", "an", "object"])),
        ("an email claim that is not a string", fabricated_token({"email": 42})),
        ("a name claim that is not a string", fabricated_token({"name": 42})),
    ]
    for name, bad in malformed:
        try:
            bridge.decode_identity(bad)
            check(f"malformed identity raises the real ValueError: {name}", False, "no ValueError raised")
        except ValueError as error:
            message = str(error)
            check(
                f"malformed identity raises the real ValueError: {name}",
                "ID token" in message,
                message,
            )
            check(f"the malformed identity error never leaks the token: {name}", bad not in message, message[:120])

    # 3. stored_identity reads through the CLI's own machinery and caches the
    #    decode per token (a refresh that keeps the id_token never re-decodes).
    saved, calls = install_fakes({"credentials": object(), "stored_token": token})
    try:
        first = bridge.stored_identity(types.SimpleNamespace(credentials=object()))
        check(
            "stored_identity reads the session through the CLI's read_stored_oidc_tokens",
            calls["reads"] == 1 and first == {"email": "fixture@example.invalid", "name": "Fixture Name"},
            first,
        )
        original_decode = bridge.decode_identity
        decode_calls = []

        def counting_decode(candidate):
            decode_calls.append(candidate)
            return original_decode(candidate)

        bridge.decode_identity = counting_decode
        try:
            second = bridge.stored_identity(types.SimpleNamespace(credentials=object()))
        finally:
            bridge.decode_identity = original_decode
        check(
            "the cached identity answers without re-decoding the same token",
            second == first and decode_calls == [] and calls["reads"] == 2,
            f"second={second} decode_calls={len(decode_calls)} reads={calls['reads']}",
        )
        sys.modules["vibe.setup.auth._oidc_runtime"].read_stored_oidc_tokens = lambda: _Tokens(
            fabricated_token({"email": "other@example.invalid"})
        )
        third = bridge.stored_identity(types.SimpleNamespace(credentials=object()))
        check(
            "a different stored token decodes again (the cache keys per token)",
            third == {"email": "other@example.invalid"},
            third,
        )
        sys.modules["vibe.setup.auth._oidc_runtime"].read_stored_oidc_tokens = lambda: None
        check(
            "no stored session yields no identity",
            bridge.stored_identity(types.SimpleNamespace(credentials=object())) is None,
        )

        class OidcStorageError(Exception):
            pass

        def broken_read():
            raise OidcStorageError("the sealed OIDC bundle could not be read")

        sys.modules["vibe.setup.auth._oidc_runtime"].read_stored_oidc_tokens = broken_read
        try:
            bridge.stored_identity(types.SimpleNamespace(credentials=object()))
            check("a store read failure propagates its real cause", False, "no exception raised")
        except OidcStorageError as error:
            check(
                "a store read failure propagates its real cause",
                "sealed OIDC bundle" in str(error),
                str(error),
            )
    finally:
        restore_modules(saved)

    # 4. The budget path carries the identity on the budget event.
    events, error, reads = run_budget_request({"credentials": object(), "stored_token": token})
    budget = next((event for event in events if event.get("type") == "budget"), None)
    check("the budget event still answers the budget request", budget is not None and error is None, error)
    check(
        "the budget event carries the identity verbatim",
        budget is not None and budget.get("identity") == {"email": "fixture@example.invalid", "name": "Fixture Name"},
        budget,
    )
    check(
        "the budget figures ride alongside the identity untouched",
        budget is not None and budget.get("usage_percentage") == 42.5 and budget.get("initial_budget") == 10,
        budget,
    )

    # 5. No stored session: the budget event carries no identity key at all.
    events, error, _ = run_budget_request({"credentials": object(), "stored_token": None})
    budget = next((event for event in events if event.get("type") == "budget"), None)
    check(
        "a session-less budget event carries no identity key",
        budget is not None and "identity" not in budget,
        budget,
    )

    # 6. An API-key credential has no ID token: the identity stays absent even
    #    when a session sits in the store.
    events, error, _ = run_budget_request(
        {
            "credentials": FakeApiKeyPlatformCredentialProvider(),
            "stored_token": fabricated_token({"email": "fixture@example.invalid"}),
        }
    )
    budget = next((event for event in events if event.get("type") == "budget"), None)
    check(
        "an API-key credential reports no identity even with a stored session",
        budget is not None and "identity" not in budget,
        budget,
    )

    # 7. A malformed stored token fails the budget event with the real cause
    #    (the existing discipline: never masked, and never leaking the token).
    events, error, _ = run_budget_request({"credentials": object(), "stored_token": "not-a-jwt"})
    check(
        "a malformed identity fails the budget event instead of being dropped",
        error is not None and events == [],
        f"error={error} events={events}",
    )
    check(
        "the budget failure names the real cause",
        error is not None and isinstance(error, ValueError) and "ID token" in str(error),
        str(error) if error is not None else "",
    )
    check(
        "the budget failure never leaks the token",
        error is not None and "not-a-jwt" not in str(error),
        str(error) if error is not None else "",
    )

    if failures:
        print(f"FAILED: {len(failures)}")
        sys.exit(1)
    print("ALL PASS")


if __name__ == "__main__":
    main()
