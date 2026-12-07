"""Headless Vibe OIDC sign-in driver, shipped with the plugin.

The Rust `vibe --setup` TUI cannot run without an interactive terminal: spawned
without a TTY it exits instantly ("Interactive mode needs a terminal"), the
browser never opens, and the launcher would blind-poll for the credential.
This driver instead uses vibe's own headless sign-in machinery
(vibe.setup.auth._oidc_service, shipped with vibe 3.1.3): it starts the OIDC
attempt, runs the loopback callback server (127.0.0.1:8766), exchanges the
code and saves the tokens through the keyring backend - exactly the
PYTHON_KEYRING_BACKEND / VIBE_FILE_KEYRING_PATH environment the plugin injects
(the Windows Credential Manager rejects the ~2KB token blob, mistral-vibe#841;
modeled on the proven vibe-oidc-login.py at the monorepo root).

Protocol on stdout (one line each, flushed):
  ATTEMPT: <id>      the sign-in attempt id
  AUTH_URL: <url>    once the authorization URL is ready (the browser is
                     opened by this driver; the printed URL is the fallback
                     when no browser can open)
  STATUS: completed | failed | timed_out | exception
  DETAIL: <real error detail>                            (failed paths)
  ERROR_TYPE: oidc_error | storage_error | unexpected_error  (failed paths)

Exit codes: 0 completed; 1 failed, timed_out or exception. The real cause is
always printed - never masked: an ImportError of vibe's private API surfaces
as the real module error, not as a generic message.
"""

import asyncio
import os
import sys
import webbrowser

# The OIDC experiment flag gates vibe's sign-in service (require_oidc_enabled);
# the plugin injects it, but this driver must also work standalone - set it
# BEFORE any vibe import reads the environment.
os.environ["VIBE_CLI_OIDC_ENABLED"] = "1"

POLL_SECONDS = 2.0
# The OIDC service bounds each attempt internally (asyncio.timeout(300)); this
# poll deadline just needs to outlast it so the attempt's own verdict wins.
POLL_DEADLINE_SECONDS = 320.0


async def run() -> int:
    from vibe.setup.auth._oidc_service import OidcService

    service = OidcService.from_env()
    attempt = await service.start()
    print(f"ATTEMPT: {attempt.attempt_id}", flush=True)
    url_printed = False
    waited = 0.0
    while waited < POLL_DEADLINE_SECONDS:
        current = service.poll(attempt.attempt_id)
        if not url_printed and current.authorization_url:
            url_printed = True
            print(f"AUTH_URL: {current.authorization_url}", flush=True)
            try:
                webbrowser.open(current.authorization_url)
            except Exception:  # noqa: BLE001 - the printed URL is the fallback; never kill the sign-in over it
                pass
        if current.status in ("completed", "failed"):
            print(f"STATUS: {current.status}", flush=True)
            if current.detail:
                print(f"DETAIL: {current.detail}", flush=True)
            if current.error_type:
                print(f"ERROR_TYPE: {current.error_type}", flush=True)
            return 0 if current.status == "completed" else 1
        await asyncio.sleep(POLL_SECONDS)
        waited += POLL_SECONDS
    print("STATUS: timed_out", flush=True)
    await service.cancel()
    return 1


if __name__ == "__main__":
    try:
        raise SystemExit(asyncio.run(run()))
    except Exception as exc:  # noqa: BLE001 - the real cause IS the protocol; print the module error verbatim
        print(f"STATUS: exception {type(exc).__name__}: {exc}", flush=True)
        sys.exit(1)
