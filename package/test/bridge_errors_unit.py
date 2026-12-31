"""Unit tests for bridge.py error reporting. Run by bridge.errors.test.mjs."""

import importlib.util
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
BRIDGE = os.path.normpath(os.path.join(HERE, "..", "src", "bridge.py"))

failures = []


def check(name, condition, detail=""):
    status = "PASS" if condition else "FAIL"
    print(f"{status} {name}" + ("" if condition or detail == "" else f": {detail}"))
    if not condition:
        failures.append(name)


def main():
    spec = importlib.util.spec_from_file_location("bridge_under_test", BRIDGE)
    bridge = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bridge)

    # 1. The real exception text must reach the user, not a canned mask.
    result = bridge.bridge_error_message(Exception('HTTP 402: {"message":"billing_api_budget_exhausted"}'))
    check("real exception text is preserved", "billing_api_budget_exhausted" in result["message"], result)
    check("no canned installation mask", "Check the Vibe installation" not in result["message"], result)
    check("exception class name is preserved", "Exception" in result["message"], result)

    # 2. HTTP status codes pass through so OpenCode can show them.
    class WithStatus(Exception):
        status_code = 402

        def __str__(self):
            return "quota exceeded"

    result = bridge.bridge_error_message(WithStatus())
    check("http status passes through", result.get("status") == 402, result)
    check("status error text is preserved", "quota exceeded" in result["message"], result)

    # 3. Credentials leaked into an exception must be redacted.
    leaked = Exception("auth failed for key mstrl_SuperSecretToken_123 header Bearer abc.def.ghi junk sk-xyz")
    result = bridge.bridge_error_message(leaked)
    check("raw api key redacted", "SuperSecretToken" not in result["message"], result)
    check("bearer token redacted", "abc.def.ghi" not in result["message"], result)
    check("sk token redacted", "sk-xyz" not in result["message"], result)
    check("non-secret text survives redaction", "auth failed" in result["message"], result)

    # 4. The no-credential message must say what was actually checked.
    message = bridge.no_credential_message()
    check("mentions MISTRAL_API_KEY", "MISTRAL_API_KEY" in message, message)
    check("mentions VIBE_CLI_OIDC_ENABLED", "VIBE_CLI_OIDC_ENABLED" in message, message)
    check("mentions keyring backend", "keyring" in message.lower(), message)
    check("still actionable", "/opencode-mistral-vibe:accounts login <account>" in message, message)
    # The retired docs anchor and the obsolete `vibe --setup` claim must not
    # come back: the message points at the plugin's login documentation by
    # its current anchor, and login is the accounts command's job.
    check("the retired manual-login anchor is gone", "manual-login" not in message, message)
    check("points at the login docs by their current anchor", "#logging-in" in message, message)
    check("the obsolete bare-setup claim is gone", "cannot store" not in message, message)

    # 5. The crash path must emit the real error even when the diagnostics
    #    dump cannot be written, and the dump itself must be redacted.
    import contextlib
    import io
    import pathlib
    import tempfile

    with tempfile.NamedTemporaryFile(delete=False) as blocker:
        blocker.write(b"")
    original_dump = getattr(bridge, "crash_dump_path", None)
    captured = io.StringIO()
    try:
        raise RuntimeError("real bridge failure")
    except RuntimeError as error:
        # A file used as a directory parent: every mkdir/write below it fails.
        bridge.crash_dump_path = lambda: pathlib.Path(blocker.name) / "nested" / "opencode-mistral-vibe-errors.log"
        try:
            with contextlib.redirect_stdout(captured):
                bridge.report_crash(error)  # must not raise despite the unwritable dump location
        finally:
            if original_dump is None:
                del bridge.crash_dump_path
            else:
                bridge.crash_dump_path = original_dump
    emitted = captured.getvalue()
    check("crash path emits the real error when the dump fails", "real bridge failure" in emitted, emitted)

    dump_dir = tempfile.mkdtemp()
    dump_path = pathlib.Path(dump_dir) / "opencode-mistral-vibe-errors.log"
    captured = io.StringIO()
    try:
        raise RuntimeError("auth failed for key mstrl_SecretKey_123 header Bearer abc.def.ghi")
    except RuntimeError as error:
        bridge.crash_dump_path = lambda: dump_path
        try:
            with contextlib.redirect_stdout(captured):
                bridge.report_crash(error)
        finally:
            if original_dump is None:
                del bridge.crash_dump_path
            else:
                bridge.crash_dump_path = original_dump
    text = dump_path.read_text(encoding="utf-8")
    check("crash dump keeps the real error", "auth failed" in text, text)
    check("crash dump redacts api keys", "SecretKey" not in text, text)
    check("crash dump redacts bearer tokens", "abc.def.ghi" not in text, text)
    check("crash dump records the status code", "status_code=" in text, text)
    emitted = captured.getvalue()
    check("crash path emits the redacted error", "auth failed" in emitted and "SecretKey" not in emitted, emitted)

    # 6. Raw OIDC JWTs (no Bearer prefix) must be redacted too.
    leaked = Exception(
        "rejected token eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
    )
    result = bridge.bridge_error_message(leaked)
    check("raw jwt redacted without bearer prefix", "SflKxw" not in result["message"], result)
    check("non-secret text survives jwt redaction", "rejected token" in result["message"], result)

    # 7. The Authorization swap must fail with a real cause on malformed headers.
    try:
        bridge.extract_oidc_token({"Authorization": "Token abc"})
        check("malformed authorization rejected", False, "no error raised")
    except ValueError as error:
        check("malformed authorization rejected with real cause", "Authorization" in str(error), str(error))
    try:
        bridge.extract_oidc_token({})
        check("missing authorization rejected", False, "no error raised")
    except ValueError as error:
        check("missing authorization rejected with real cause", "missing" in str(error).lower(), str(error))
    headers = {"Authorization": "Bearer live-token", "x-other": "y"}
    check(
        "valid bearer token extracted and removed from headers",
        bridge.extract_oidc_token(headers) == "live-token" and "Authorization" not in headers,
        headers,
    )

    # 8. Credential awaits must be bounded so a hang surfaces as a real timeout.
    import asyncio as _asyncio

    async def _hang():
        await _asyncio.sleep(30)

    try:
        _asyncio.run(bridge.bounded(_hang(), 0.05))
        check("hanging credential await is bounded", False, "no timeout raised")
    except TimeoutError:
        check("hanging credential await is bounded", True)

    # 9. The completion metadata must route billing to the Vibe plan.
    metadata = bridge.completion_metadata("3.1.3")
    check("metadata routes billing to the vibe plan", metadata.get("call_source") == "vibe_code", metadata)
    check("metadata identifies the client", metadata.get("client_name") == "opencode-mistral-vibe", metadata)
    check("metadata pins the release", metadata.get("agent_version") == "3.1.3", metadata)

    # 10. An OIDC failure must carry an observed network diagnostic, because
    #     mistral-vibe's _resolve_id_token swallows the real cause
    #     ("raise OidcError(...) from None"): a bare OidcError hides the
    #     offline/refused/hung root cause from the user.
    async def _oidc_boom():
        raise ValueError("original cause")

    try:
        _asyncio.run(bridge.oidc_with_diagnosis(_oidc_boom(), "not a url"))
        check("oidc failures are enriched, not passed through bare", False, "no error raised")
    except ValueError as error:
        message = str(error)
        check("oidc failure keeps the real error", "original cause" in message, message)
        check("oidc failure carries a network diagnostic", "network check" in message, message)

    async def _oidc_ok():
        return 42

    check(
        "oidc_with_diagnosis passes success through untouched",
        _asyncio.run(bridge.oidc_with_diagnosis(_oidc_ok(), "https://x.example")) == 42,
    )

    # 11. The enrichment must survive exception types whose constructor is
    #     NOT string-constructible. vibe's PlatformCredentialUnavailable is
    #     raised with a resolved-credential object and reads .reason inside
    #     __init__ (production crash: the budget probe raised "Platform
    #     credential is reauthentication_required" and the renderer tried
    #     type(error)("<string>"), crashed with AttributeError('str' object
    #     has no attribute 'reason') and the session never received any
    #     error - the real cause was silenced exactly when it mattered).
    #     The fallback must surface the original error text plus the
    #     diagnostic, with the original chained as __cause__.
    class _ResolvedCredential:
        reason = "reauthentication_required"

    class _PlatformCredentialUnavailable(Exception):
        def __init__(self, resolved):
            super().__init__(f"Platform credential is {resolved.reason}")
            self.reason = resolved.reason

    async def _credential_boom():
        raise _PlatformCredentialUnavailable(_ResolvedCredential())

    try:
        _asyncio.run(bridge.oidc_with_diagnosis(_credential_boom(), "not a url"))
        check("non-string-constructible credential errors are enriched", False, "no error raised")
    except AttributeError as error:
        check("non-string-constructible credential errors are enriched", False, f"the renderer crashed: {error}")
    except Exception as error:  # noqa: BLE001 - the assertion is on the surfaced error itself
        message = str(error)
        check("non-string-constructible credential errors are enriched", True)
        check("enriched credential error keeps the real cause", "reauthentication_required" in message, message)
        check("enriched credential error carries the diagnostic", "network check" in message, message)
        check("enriched credential error names the original type", "_PlatformCredentialUnavailable" in message, message)
        check(
            "enriched credential error chains the original",
            isinstance(error.__cause__, _PlatformCredentialUnavailable),
            repr(error.__cause__),
        )

    # 15. The no-credential message names the account credential store when
    #     VIBE_FILE_KEYRING_PATH is set, so a failed account self-identifies
    #     (multi-account: which store came up empty must be visible).
    _original15 = os.environ.get("VIBE_FILE_KEYRING_PATH")
    os.environ["VIBE_FILE_KEYRING_PATH"] = "C:/vibe/file_keyring.alpha.json"
    try:
        message = bridge.no_credential_message()
        check("no-credential message names the account store", "file_keyring.alpha.json" in message, message)
        check(
            "account store message keeps the login hint",
            "/opencode-mistral-vibe:accounts login <account>" in message,
            message,
        )
    finally:
        if _original15 is None:
            del os.environ["VIBE_FILE_KEYRING_PATH"]
        else:
            os.environ["VIBE_FILE_KEYRING_PATH"] = _original15

    _original15b = os.environ.pop("VIBE_FILE_KEYRING_PATH", None)
    try:
        message = bridge.no_credential_message()
        check("no store path named when the env is unset", "file_keyring.alpha.json" not in message, message)
    finally:
        if _original15b is not None:
            os.environ["VIBE_FILE_KEYRING_PATH"] = _original15b

    # 12. Rate-limit response headers must cross the wire so OpenCode can
    #     honor Mistral's Retry-After: allowlisted names only, lowercased,
    #     with the request URL. Nothing else from the response crosses -
    #     response headers can carry values (cookies, content metadata)
    #     that have no business leaving the bridge.

    class _FakeRequest:
        url = "https://api.mistral.ai/v1/chat/completions"

    class _FakeResponse:
        status_code = 429
        request = _FakeRequest()
        headers = {
            "Retry-After": "5",
            "retry-after-ms": "5000",
            "x-ratelimit-limit-req-minute": "60",
            "X-Ratelimit-Remaining-req-minute": "0",
            "ratelimitbysize-remaining": "12",
            "x-request-id": "req-abc",
            "Set-Cookie": "secret-cookie",
            "Content-Type": "application/json",
        }

    class _SdkLikeError(Exception):
        raw_response = _FakeResponse()

        def __str__(self):
            return "API error occurred: Status 429. Body: {'code': '1300'}"

    result = bridge.bridge_error_message(_SdkLikeError())
    check("429 status still passes through", result.get("status") == 429, result)
    check("message keeps the real error", "Status 429" in result["message"], result)
    forwarded = result.get("headers")
    check("retry-after forwarded lowercased", forwarded.get("retry-after") == "5", forwarded)
    check("retry-after-ms forwarded", forwarded.get("retry-after-ms") == "5000", forwarded)
    check(
        "x-ratelimit headers forwarded lowercased",
        forwarded.get("x-ratelimit-limit-req-minute") == "60"
        and forwarded.get("x-ratelimit-remaining-req-minute") == "0",
        forwarded,
    )
    check("ratelimitbysize headers forwarded", forwarded.get("ratelimitbysize-remaining") == "12", forwarded)
    check("request id forwarded", forwarded.get("x-request-id") == "req-abc", forwarded)
    check(
        "non-allowlisted headers never cross the wire",
        "set-cookie" not in forwarded and "content-type" not in forwarded,
        forwarded,
    )
    check("request url passes through", result.get("url") == "https://api.mistral.ai/v1/chat/completions", result)

    class _SecondsOnlyResponse:
        status_code = 429
        request = _FakeRequest()
        headers = {"Retry-After": "7"}

    class _SecondsOnlyError(Exception):
        raw_response = _SecondsOnlyResponse()

        def __str__(self):
            return "limited"

    result = bridge.bridge_error_message(_SecondsOnlyError())
    check(
        "seconds-only retry-after forwarded verbatim (no pre-parsing)",
        result.get("headers") == {"retry-after": "7"},
        result,
    )

    result = bridge.bridge_error_message(Exception("no response on me"))
    check("errors without a response carry no headers", "headers" not in result, result)
    check("errors without a response carry no url", "url" not in result, result)

    # 13. A real 429 must leave a complete record on disk: the crash dump
    #     (opencode-mistral-vibe-errors.log) is the passive T5 witness. It must record
    #     the REAL http status (SDKError keeps it on raw_response, not on
    #     the exception), the allowlisted rate-limit headers (Retry-After
    #     evidence) and the request url - never other response headers.
    dump_429 = pathlib.Path(dump_dir) / "bridge-429.txt"
    captured_429 = io.StringIO()
    try:
        raise _SdkLikeError()
    except _SdkLikeError as error:
        bridge.crash_dump_path = lambda: dump_429
        try:
            with contextlib.redirect_stdout(captured_429):
                bridge.report_crash(error)  # must not raise despite the unwritable dump location
        finally:
            if original_dump is None:
                del bridge.crash_dump_path
            else:
                bridge.crash_dump_path = original_dump
    text_429 = dump_429.read_text(encoding="utf-8")
    check("crash dump records the real http status", "status_code=429" in text_429, text_429)
    check(
        "crash dump records forwarded rate-limit headers",
        "retry-after" in text_429 and "x-ratelimit-remaining-req-minute" in text_429,
        text_429,
    )
    check("crash dump keeps the request id", "x-request-id" in text_429, text_429)
    check(
        "crash dump never records non-allowlisted headers",
        "set-cookie" not in text_429 and "content-type" not in text_429,
        text_429,
    )
    check("crash dump records the request url", "url=https://api.mistral.ai/v1/chat/completions" in text_429, text_429)
    emitted_429 = captured_429.getvalue()
    check(
        "crash path emits the error event with the forwarded headers",
        '"retry-after"' in emitted_429 and '"status":429' in emitted_429.replace(" ", ""),
        emitted_429,
    )

    # 14. The diagnostics dump is a plugin-prefixed, size-bounded rotating
    #     log. The name must carry the plugin prefix so the file is visibly
    #     ours inside the shared ~/.vibe store (not the vibe CLI's own
    #     artifact), and rotation must keep the total footprint bounded:
    #     when the current file reaches DUMP_MAX_BYTES it shifts to .1 and
    #     every rotation drops the oldest copy at DUMP_ROTATIONS.
    dump_name = bridge.crash_dump_path().name
    check("dump name carries the plugin prefix", dump_name == "opencode-mistral-vibe-errors.log", dump_name)
    check(
        "dump lives in the shared ~/.vibe store",
        bridge.crash_dump_path().parent.name == ".vibe",
        bridge.crash_dump_path(),
    )

    rot_dir = tempfile.mkdtemp()
    rot_path = pathlib.Path(rot_dir) / "opencode-mistral-vibe-errors.log"
    original_max = bridge.DUMP_MAX_BYTES
    original_rotations = bridge.DUMP_ROTATIONS
    original_path_fn = bridge.crash_dump_path
    bridge.DUMP_MAX_BYTES = 100
    bridge.DUMP_ROTATIONS = 3
    bridge.crash_dump_path = lambda: rot_path
    try:
        # Round 1: current file already oversized, with .1/.2 rotated copies
        # in place. The write must rotate, not append.
        rot_path.write_text("x" * 150, encoding="utf-8")
        rot_path.with_name(rot_path.name + ".1").write_text("old-1", encoding="utf-8")
        rot_path.with_name(rot_path.name + ".2").write_text("old-2", encoding="utf-8")
        try:
            raise RuntimeError("rotation probe one")
        except RuntimeError as error:
            with contextlib.redirect_stdout(io.StringIO()):
                bridge.report_crash(error)
        check(
            "fresh record goes to the current file",
            "rotation probe one" in rot_path.read_text(encoding="utf-8"),
            rot_path,
        )
        check(
            "oversized current file rotated to .1",
            rot_path.with_name(rot_path.name + ".1").read_text(encoding="utf-8") == "x" * 150,
            rot_path.with_name(rot_path.name + ".1"),
        )
        check(
            "rotation shifts .1 to .2",
            rot_path.with_name(rot_path.name + ".2").read_text(encoding="utf-8") == "old-1",
            rot_path.with_name(rot_path.name + ".2"),
        )
        check(
            "rotation shifts .2 to .3",
            rot_path.with_name(rot_path.name + ".3").read_text(encoding="utf-8") == "old-2",
            rot_path.with_name(rot_path.name + ".3"),
        )

        # Round 2: another oversized record rotates again and DROPS the
        # oldest copy - the footprint can never grow past the cap.
        rot_path.write_text("y" * 150, encoding="utf-8")
        try:
            raise RuntimeError("rotation probe two")
        except RuntimeError as error:
            with contextlib.redirect_stdout(io.StringIO()):
                bridge.report_crash(error)
        remaining = sorted(path.name for path in pathlib.Path(rot_dir).iterdir())
        check("rotation keeps the footprint bounded", len(remaining) == 4, remaining)
        check(
            "rotation drops the oldest copy",
            all("old-2" not in path.read_text(encoding="utf-8") for path in pathlib.Path(rot_dir).iterdir()),
            remaining,
        )
        check(
            "oldest survivors shift down",
            rot_path.with_name(rot_path.name + ".3").read_text(encoding="utf-8") == "old-1"
            and rot_path.with_name(rot_path.name + ".1").read_text(encoding="utf-8") == "y" * 150,
            remaining,
        )
        check(
            "second fresh record written to the current file",
            "rotation probe two" in rot_path.read_text(encoding="utf-8"),
            rot_path,
        )
    finally:
        bridge.DUMP_MAX_BYTES = original_max
        bridge.DUMP_ROTATIONS = original_rotations
        bridge.crash_dump_path = original_path_fn
        __import__("shutil").rmtree(rot_dir, ignore_errors=True)

    # 16. The budget parser turns one billing/budget payload into the bridge's
    #     budget event. vibe_budget is read first, api_budget is the fallback
    #     (the same reading mistral-usage uses); usage_percentage and
    #     initial_budget must both be finite numbers - a malformed response is
    #     a real ValueError naming them, never a defaulted or masked figure.
    payload = {
        "vibe_budget": {"usage_percentage": 42.5, "initial_budget": 10, "currency": "USD", "reset_at": 1798761599}
    }
    event = bridge.budget_event(payload)
    check(
        "budget happy path is the exact typed event",
        event
        == {
            "type": "budget",
            "usage_percentage": 42.5,
            "initial_budget": 10,
            "currency": "USD",
            "reset_at": 1798761599,
        },
        event,
    )
    event = bridge.budget_event({"api_budget": {"usage_percentage": 7, "initial_budget": 30}})
    check("api_budget is the fallback shape", event["usage_percentage"] == 7 and event["initial_budget"] == 30, event)
    check("absent currency stays absent", "currency" not in event, event)
    check("absent reset_at stays absent", "reset_at" not in event, event)
    payload = {
        "vibe_budget": {
            "usage_percentage": 1,
            "initial_budget": 2,
            "currency": "EUR",
            "reset_at": "2026-12-31T00:00:00Z",
        },
        "api_budget": {"usage_percentage": 9, "initial_budget": 9},
    }
    event = bridge.budget_event(payload)
    check("vibe_budget wins over api_budget", event["usage_percentage"] == 1 and event["initial_budget"] == 2, event)
    check("string reset_at passes through verbatim", event["reset_at"] == "2026-12-31T00:00:00Z", event)
    check("string currency passes through verbatim", event["currency"] == "EUR", event)

    malformed = [
        ("empty payload", {}),
        ("empty detail", {"vibe_budget": {}}),
        ("missing usage_percentage", {"vibe_budget": {"initial_budget": 10}}),
        ("missing initial_budget", {"vibe_budget": {"usage_percentage": 42.5}}),
        ("null usage_percentage", {"vibe_budget": {"usage_percentage": None, "initial_budget": 10}}),
        ("string usage_percentage", {"vibe_budget": {"usage_percentage": "42.5", "initial_budget": 10}}),
        ("boolean initial_budget", {"vibe_budget": {"usage_percentage": 42.5, "initial_budget": True}}),
        ("nan usage_percentage", {"vibe_budget": {"usage_percentage": float("nan"), "initial_budget": 10}}),
        ("infinite initial_budget", {"vibe_budget": {"usage_percentage": 42.5, "initial_budget": float("infinity")}}),
    ]
    for name, payload in malformed:
        try:
            bridge.budget_event(payload)
            check(f"malformed budget payload raises the real ValueError: {name}", False, "no ValueError raised")
        except ValueError as error:
            check(
                f"malformed budget payload raises the real ValueError: {name}",
                str(error) == "Budget response must include finite usage_percentage and initial_budget",
                str(error),
            )

    # 16b. The payload's windows array maps through STRICTLY: valid windows
    #      pass through verbatim (string name, finite usage_percentage and an
    #      amount that is a finite number or an explicit null - the API's
    #      unavailable-limit semantics carried as None, issue #47; required;
    #      used/counts_for/included/resets_at type-checked when present,
    #      matching the protocol's zod schema field for field), and a
    #      malformed windows field fails the WHOLE event with a ValueError
    #      naming the real cause - a dropped at-limit entry could fake
    #      headroom and clear the usage-limited state wrongly, so no window
    #      entry is ever silently dropped.
    def _windows_payload(windows):
        return {"vibe_budget": {"usage_percentage": 5, "initial_budget": 10, "windows": windows}}

    payload = {
        "vibe_budget": {
            "usage_percentage": 14.6598457,
            "initial_budget": 300.0,
            "currency": "USD",
            "reset_at": "2026-12-26T00:00:00Z",
            "windows": [
                {
                    "name": "month",
                    "counts_for": "customer",
                    "amount": 300.0,
                    "used": 43.9795371,
                    "usage_percentage": 14.6598457,
                    "included": True,
                    "resets_at": "2026-12-26T00:00:00Z",
                }
            ],
        }
    }
    event = bridge.budget_event(payload)
    check(
        "valid windows pass through verbatim",
        event.get("windows")
        == [
            {
                "name": "month",
                "counts_for": "customer",
                "amount": 300.0,
                "used": 43.9795371,
                "usage_percentage": 14.6598457,
                "included": True,
                "resets_at": "2026-12-26T00:00:00Z",
            }
        ],
        event,
    )
    check(
        "legacy fields unchanged beside windows",
        event["type"] == "budget"
        and event["usage_percentage"] == 14.6598457
        and event["initial_budget"] == 300.0
        and event["currency"] == "USD"
        and event["reset_at"] == "2026-12-26T00:00:00Z",
        event,
    )
    minimal = bridge.budget_event(_windows_payload([{"name": "week", "amount": 50, "usage_percentage": 5}]))
    check(
        "window optionals stay absent when the payload omits them",
        minimal.get("windows") == [{"name": "week", "amount": 50, "usage_percentage": 5}],
        minimal,
    )
    numeric_resets = bridge.budget_event(
        _windows_payload([{"name": "week", "amount": 50, "usage_percentage": 5, "resets_at": 1798761599}])
    )
    check(
        "numeric resets_at passes through verbatim",
        numeric_resets.get("windows")
        == [{"name": "week", "amount": 50, "usage_percentage": 5, "resets_at": 1798761599}],
        numeric_resets,
    )
    check(
        "absent windows stay absent",
        "windows" not in bridge.budget_event({"vibe_budget": {"usage_percentage": 5, "initial_budget": 10}}),
        "the windows key must not appear when the payload carries no windows array",
    )

    # 16c. A null amount is the API's unavailable-limit semantics, carried
    #      through verbatim (issue #47): the reporter's synthetic payload (a
    #      numeric month window beside a week window whose amount is None,
    #      numeric usage_percentage, included True - placeholder figures, no
    #      real account data) must parse, with the week window's amount
    #      carried as None - never omitted, never a sentinel, never invented
    #      as a numeric limit. Every other check on that window is unchanged.
    issue_payload = {
        "vibe_budget": {
            "initial_budget": 100,
            "usage_percentage": 0,
            "windows": [
                {"name": "month", "amount": 100, "usage_percentage": 0, "included": True},
                {"name": "week", "amount": None, "usage_percentage": 0, "included": True},
            ],
        }
    }
    issue_event = bridge.budget_event(issue_payload)
    check(
        "null weekly amount parses and carries None verbatim (issue #47)",
        issue_event.get("windows")
        == [
            {"name": "month", "amount": 100, "usage_percentage": 0, "included": True},
            {"name": "week", "amount": None, "usage_percentage": 0, "included": True},
        ],
        issue_event,
    )

    def malformed_windows_case(name, windows, expected):
        try:
            bridge.budget_event(_windows_payload(windows))
            check(f"malformed windows raise the real ValueError: {name}", False, "no ValueError raised")
        except ValueError as error:
            check(
                f"malformed windows raise the real ValueError: {name}",
                expected in str(error),
                str(error),
            )

    malformed_windows_case("windows not an array", {"name": "month"}, "windows must be an array")
    malformed_windows_case("entry not an object", ["month"], "windows[0] must be an object")
    malformed_windows_case(
        "missing name", [{"amount": 300, "usage_percentage": 5}], "windows[0] must have a string name"
    )
    malformed_windows_case(
        "non-string name", [{"name": 7, "amount": 300, "usage_percentage": 5}], "windows[0] must have a string name"
    )
    malformed_windows_case(
        "missing amount", [{"name": "month", "usage_percentage": 5}], "windows[0] must have a finite amount"
    )
    malformed_windows_case(
        "string amount",
        [{"name": "month", "amount": "300", "usage_percentage": 5}],
        "windows[0] must have a finite amount",
    )
    malformed_windows_case(
        "boolean amount",
        [{"name": "month", "amount": True, "usage_percentage": 5}],
        "windows[0] must have a finite amount",
    )
    malformed_windows_case(
        "missing usage_percentage", [{"name": "month", "amount": 300}], "windows[0] must have a finite usage_percentage"
    )
    malformed_windows_case(
        "nan usage_percentage",
        [{"name": "month", "amount": 300, "usage_percentage": float("nan")}],
        "windows[0] must have a finite usage_percentage",
    )
    malformed_windows_case(
        "string used",
        [{"name": "month", "amount": 300, "usage_percentage": 5, "used": "44"}],
        "windows[0] used must be a finite number",
    )
    malformed_windows_case(
        "boolean used",
        [{"name": "month", "amount": 300, "usage_percentage": 5, "used": False}],
        "windows[0] used must be a finite number",
    )
    malformed_windows_case(
        "non-string counts_for",
        [{"name": "month", "amount": 300, "usage_percentage": 5, "counts_for": 1}],
        "windows[0] counts_for must be a string",
    )
    malformed_windows_case(
        "non-boolean included",
        [{"name": "month", "amount": 300, "usage_percentage": 5, "included": "yes"}],
        "windows[0] included must be a boolean",
    )
    malformed_windows_case(
        "object resets_at",
        [{"name": "month", "amount": 300, "usage_percentage": 5, "resets_at": {"at": "now"}}],
        "windows[0] resets_at must be a string or number",
    )
    malformed_windows_case(
        "boolean resets_at",
        [{"name": "month", "amount": 300, "usage_percentage": 5, "resets_at": True}],
        "windows[0] resets_at must be a string or number",
    )
    malformed_windows_case(
        "second entry malformed",
        [
            {"name": "month", "amount": 300, "usage_percentage": 5},
            {"name": "week", "amount": 50, "usage_percentage": "5"},
        ],
        "windows[1] must have a finite usage_percentage",
    )

    # 21. The 3.2.2 platform-header resolution: the orchestration is pure over
    # injected deps, so the contract runs offline. platform_headers(mistral_credentials_fn,
    # resolve_snapshot_fn, config, api_base) returns None without a credential,
    # the PlatformCredentialRequired as-is (the caller maps the reason), or the
    # snapshot's headers. required_message never masks the real reason.
    import asyncio
    import types

    class FakeSnapshot:
        headers = {"Authorization": "Bearer live-token", "x-tenant": "t1"}

    class FakeRequired:
        reason = "reauthentication_required"

    class FakeCredentials:
        pass

    fake_credentials = FakeCredentials()
    seen_credentials = {}

    def fake_mistral(config, factory):
        return types.SimpleNamespace(credentials=fake_credentials)

    def fake_mistral_none(config, factory):
        return None

    async def fake_resolve_ok(credentials, url):
        seen_credentials["credentials"] = credentials
        seen_credentials["url"] = url
        return FakeSnapshot()

    async def fake_resolve_required(credentials, url):
        return FakeRequired()

    snapshot = asyncio.run(bridge.platform_headers(fake_mistral, fake_resolve_ok, None, "https://api.mistral.ai"))
    check(
        "platform_headers returns the snapshot (the caller extracts headers)",
        getattr(snapshot, "headers", None) == {"Authorization": "Bearer live-token", "x-tenant": "t1"},
        snapshot,
    )
    check(
        "platform_headers resolves through the account's own credentials",
        seen_credentials.get("credentials") is fake_credentials,
        seen_credentials,
    )
    check(
        "platform_headers passes the api_base url to the resolution",
        seen_credentials.get("url") == "https://api.mistral.ai",
        seen_credentials,
    )
    required = asyncio.run(bridge.platform_headers(fake_mistral, fake_resolve_required, None, "https://api.mistral.ai"))
    check(
        "platform_headers returns a credential refusal as-is",
        getattr(required, "reason", None) == "reauthentication_required",
        required,
    )
    nothing = asyncio.run(bridge.platform_headers(fake_mistral_none, fake_resolve_ok, None, "https://api.mistral.ai"))
    check("platform_headers returns None without a credential", nothing is None, nothing)
    message = bridge.required_message(FakeRequired())
    check(
        "required_message names the real reason",
        "reauthentication_required" in message,
        message,
    )
    check(
        "required_message carries the login command",
        "/opencode-mistral-vibe:accounts login" in message,
        message,
    )

    # An upstream edge failure (a Cloudflare 502 bad-gateway page from
    # api.mistral.ai) embeds a whole HTML document in the SDK error text:
    # the markup wall must not flood OpenCode's retry banner, but the real
    # cause - the page title, the SDK status line and the Cloudflare Ray
    # ID - must survive. Compaction must never mask: an HTML page without
    # a title or Ray ID keeps its original text verbatim.
    class _HtmlBodyResponse:
        status_code = 502
        request = _FakeRequest()
        headers = {"Retry-After": "60"}

    class _HtmlBodyError(Exception):
        raw_response = _HtmlBodyResponse()

        def __str__(self):
            return (
                'API error occurred: Status 502 Content-Type "text/html; charset=UTF-8". Body: '
                "<!DOCTYPE html><html><head><title>mistral.ai | 502: Bad gateway</title></head>"
                "<body>Bad gateway <span>Error code 502</span> "
                "Cloudflare Ray ID: <strong>0123456789abcdef</strong></body></html>"
            )

    result = bridge.bridge_error_message(_HtmlBodyError())
    check("html 502 status passes through", result.get("status") == 502, result)
    check(
        "html markup is elided from the user-facing message",
        "<html" not in result["message"] and "<body" not in result["message"] and "<!DOCTYPE" not in result["message"],
        result,
    )
    check("the real cause stays (page title)", "mistral.ai | 502: Bad gateway" in result["message"], result)
    check("the sdk status line stays", "Status 502" in result["message"], result)
    check("the cloudflare ray id stays", "0123456789abcdef" in result["message"], result)
    check("the exception class name stays", "_HtmlBodyError" in result["message"], result)
    check("html compaction states the elision", "HTML body elided" in result["message"], result)
    check(
        "retry-after header still forwarded on html errors",
        result.get("headers", {}).get("retry-after") == "60",
        result,
    )

    result = bridge.bridge_error_message(Exception("<html><body>weird edge page</body></html>"))
    check(
        "compaction never masks: title-less html keeps the original text",
        "weird edge page" in result["message"],
        result,
    )

    plain = Exception('HTTP 402: {"message":"billing_api_budget_exhausted"}')
    result = bridge.bridge_error_message(plain)
    check(
        "html-free messages stay untouched",
        'HTTP 402: {"message":"billing_api_budget_exhausted"}' in result["message"],
        result,
    )

    if failures:
        print(f"FAILED: {len(failures)}")
        sys.exit(1)
    print("ALL PASS")


if __name__ == "__main__":
    main()
