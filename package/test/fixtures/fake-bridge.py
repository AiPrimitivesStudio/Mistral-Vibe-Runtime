"""Scripted bridge used by the process.ts unit tests.

Speaks the same NDJSON protocol as src/bridge.py but acts out the scenario
named in the request (or in the FAKE_BRIDGE_SCENARIO environment variable).
Run with: python -u fake-bridge.py
"""

import json
import os
import sys
import time

CATALOG = {
    "type": "catalog",
    "version": "3.1.3",
    "source": "remote",
    "prices_source": "remote",
    "models": [
        {
            "id": "fake-model",
            "name": "Fake Model",
            "context": 1000,
            "output": 100,
            "images": False,
            "efforts": [],
            "authenticated": True,
        },
        {
            "id": "zai-glm-5-3-flash",
            "name": "GLM Flash",
            "context": 2000,
            "output": 200,
            "images": False,
            "efforts": ["low", "high"],
            "authenticated": True,
            "price": {"input": 0.15, "output": 0.5, "cache_read": 0.03},
        },
        {
            "id": "deepseek-v4-1-flash-1017",
            "name": "DeepSeek Flash",
            "context": 2000,
            "output": 200,
            "images": False,
            "efforts": ["low", "medium", "high"],
            "authenticated": True,
            "price": {"input": 0.3, "output": 1.2, "cache_read": 0.007},
        },
        {
            "id": "zai-glm-5-3-flash-vibe-free",
            "name": "GLM Flash Free",
            "context": 2000,
            "output": 200,
            "images": False,
            "efforts": ["low", "high"],
            "authenticated": True,
        },
        {
            "id": "hidden-model",
            "name": "Hidden Model",
            "context": 1000,
            "output": 100,
            "images": False,
            "efforts": [],
            "authenticated": True,
            "hidden": True,
        },
    ],
}

RESULT = {
    "type": "result",
    "parts": [{"type": "text", "text": "fake answer"}],
    "finish_reason": "stop",
    "usage": {
        "input_tokens": 1,
        "output_tokens": 2,
        "cached_input_tokens": 0,
        "cache_write_tokens": 0,
        "reasoning_tokens": 0,
    },
}

BUDGET = {
    "type": "budget",
    "usage_percentage": 42.5,
    "initial_budget": 10,
    "currency": "USD",
    "reset_at": 1798761599,
}

EXTRA_MODEL = {
    "id": "mistral-large-3",
    "name": "Mistral Large 3",
    "context": 128000,
    "output": 8192,
    "images": False,
    "efforts": ["low", "high"],
    "authenticated": True,
}

# Counts the catalog-appears probes served by THIS process; the file-backed
# path below makes the count deterministic across the pool's cold spawns and
# warm workers.
catalog_probes = 0

# The file-backed counter is shared by concurrent bridge workers (the
# two-account refresh probes both accounts at the same moment), so its
# read-modify-write runs under an O_EXCL lockfile next to the counter file.
# The critical section is a few syscalls; a lock older than this timeout means
# its holder died mid-probe and is broken so acquisition can restart.
PROBE_LOCK_TIMEOUT_SECONDS = 5.0
PROBE_LOCK_RETRY_SLEEP_SECONDS = 0.001


def _acquire_probe_lock(lock_file):
    """Take the probe-counter lockfile (True) or report it unusable here (False).

    os.O_CREAT | os.O_EXCL is atomic on Windows and POSIX alike, so two
    processes can never both hold the lock. Retry with a tiny sleep, bounded
    by the timeout: past it the lock is stale (the holder died inside the
    critical section), so it is unlinked and the acquisition restarts with a
    fresh timeout budget.
    """
    deadline = time.monotonic() + PROBE_LOCK_TIMEOUT_SECONDS
    while True:
        try:
            handle = os.open(lock_file, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            if time.monotonic() < deadline:
                time.sleep(PROBE_LOCK_RETRY_SLEEP_SECONDS)
                continue
            try:
                os.unlink(lock_file)
            except OSError:
                pass
            deadline = time.monotonic() + PROBE_LOCK_TIMEOUT_SECONDS
            continue
        except OSError:
            return False
        os.close(handle)
        return True


def _release_probe_lock(lock_file):
    try:
        os.unlink(lock_file)
    except OSError:
        pass


def next_catalog_probe():
    """Probe index of a catalog-appears request (0 = the first probe).

    File-backed (FAKE_BRIDGE_CATALOG_COUNTER_FILE) when the test provides a
    counter file, so the count survives process boundaries; otherwise in-process.
    The file-backed read-modify-write is locked: the two-account refresh runs
    both bridge workers concurrently, and without the lock both can read the
    counter before either writes - sharing an index and losing an increment.
    """
    global catalog_probes
    counter_file = os.environ.get("FAKE_BRIDGE_CATALOG_COUNTER_FILE")
    if counter_file:
        lock_file = counter_file + ".lock"
        locked = _acquire_probe_lock(lock_file)
        try:
            try:
                with open(counter_file) as handle:
                    count = int(handle.read().strip() or "0")
            except (OSError, ValueError):
                count = 0
            with open(counter_file, "w") as handle:
                handle.write(str(count + 1))
        finally:
            if locked:
                _release_probe_lock(lock_file)
        return count
    count = catalog_probes
    catalog_probes += 1
    return count


def send(value):
    sys.stdout.write(json.dumps(value) + "\n")


if "--warm" in sys.argv and os.environ.get("FAKE_BRIDGE_WARM_PID_FILE"):
    with open(os.environ["FAKE_BRIDGE_WARM_PID_FILE"], "w") as handle:
        handle.write(str(os.getpid()))

line = sys.stdin.readline()
try:
    request = json.loads(line)
except Exception:  # noqa: BLE001 - any malformed stdin acts out the invalid-json scenario
    request = {"scenario": "invalid-json"}
if not request.get("scenario") and os.environ.get("FAKE_BRIDGE_SCENARIO"):
    request["scenario"] = os.environ["FAKE_BRIDGE_SCENARIO"]

if request.get("pidFile"):
    with open(request["pidFile"], "w") as handle:
        handle.write(str(os.getpid()))

scenario = request.get("scenario")

if scenario == "invalid-json":
    sys.stdout.write("this is not json\n")
elif scenario == "schema-invalid":
    send({"type": "catalog", "version": "3.1.3", "models": [{"id": "x", "authenticated": "not-a-boolean"}]})
elif scenario == "bridge-error":
    send({"type": "error", "message": "boom from fake bridge", "status": 402})
elif scenario == "bridge-error-headers":
    send(
        {
            "type": "error",
            "message": "SDKError: API error occurred: Status 429. Body: {'code': '1300'}",
            "status": 429,
            "headers": {
                "retry-after": "5",
                "retry-after-ms": "5000",
                "x-ratelimit-remaining-req-minute": "0",
            },
            "url": "https://api.mistral.ai/v1/chat/completions",
        }
    )
elif scenario == "bridge-error-no-retry-after":
    send(
        {
            "type": "error",
            "message": "SDKError: API error occurred: Status 429. Body: {'code': '1300'}",
            "status": 429,
            "headers": {"x-ratelimit-remaining-req-minute": "0"},
            "url": "https://api.mistral.ai/v1/chat/completions",
        }
    )
elif scenario == "bridge-error-no-status":
    send({"type": "error", "message": "no status in this failure"})
elif scenario == "model-gone":
    send(
        {
            "type": "error",
            "status": 404,
            "message": "Model ghost-model is not in Vibe's model catalog for this account - the catalog "
            "was refreshed just now. Pick a current model from the model list; it refreshes automatically.",
        }
    )
elif scenario == "unauthenticated-catalog":
    send(dict(CATALOG, source="local", models=[dict(CATALOG["models"][0], authenticated=False)]))
elif scenario == "data-after-terminal":
    send(RESULT)
    send({"type": "text", "text": "unexpected"})
elif scenario == "no-terminal":
    pass
elif scenario == "nonzero-exit":
    send({"type": "text", "text": "partial"})
    sys.exit(3)
elif scenario == "trailing-bytes":
    sys.stdout.write(json.dumps(RESULT) + "\ntrailing without newline")
elif scenario == "oversized":
    sys.stdout.write("x" * (33 * 1024 * 1024) + "\n")
elif scenario == "hang":
    send({"type": "text", "text": "working..."})
    import time

    time.sleep(600)
elif scenario == "hang-silent":
    # Fully silent wedge: sends NOTHING and sleeps - the zero-events idle
    # case (the retryable-408 path); "hang" streams one event first and
    # stays the partial-stream no-retry guard.
    time.sleep(600)
elif scenario == "slow-stream":
    # A live stream with gaps under the request idle bound: every event
    # resets the bound, so the run must complete.
    import time

    send({"type": "text", "text": "one"})
    time.sleep(0.05)
    send({"type": "text", "text": "two"})
    time.sleep(0.05)
    send({"type": "text", "text": "three"})
    time.sleep(0.05)
    send(RESULT)
elif scenario == "stalled-after-send":
    # The real bridge's shape when the API call itself goes silent: the phase
    # breadcrumbs are already on stderr, then nothing. The idle-bound error
    # must name the last stage instead of leaving a mystery.
    for stage in ("start", "ready", "credentials", "sent"):
        sys.stderr.write(f"phase:{stage}\n")
        sys.stderr.flush()
    import time

    time.sleep(600)
elif scenario == "budget-error":
    send(
        {
            "type": "error",
            "message": "SDKError: API error occurred: Status 403. Body: {'code': '2002'}",
            "status": 403,
            "url": "https://api.mistral.ai/v1/billing/budget",
        }
    )
elif scenario == "env-echo":
    send(dict(RESULT, parts=[{"type": "text", "text": os.environ.get("VIBE_FILE_KEYRING_PATH", "<unset>")}]))
elif scenario == "catalog-appears":
    if next_catalog_probe() == 0:
        send(CATALOG)
    else:
        send(dict(CATALOG, models=CATALOG["models"] + [EXTRA_MODEL]))
elif scenario == "stream":
    send({"type": "reasoning", "text": "thinking"})
    send({"type": "text", "text": "Hel"})
    send({"type": "text", "text": "lo"})
    send(RESULT)
else:
    if request.get("type") == "budget":
        send(BUDGET)
    else:
        send(CATALOG if request.get("type") == "probe" else RESULT)
sys.stdout.flush()
