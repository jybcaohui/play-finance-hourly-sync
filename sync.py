"""Trigger the public monitoring site's existing sync and verify the saved run."""
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = "https://play-finance-byoc.sinergi-jaya-3120.chatgpt.site"
DEADLINE = time.monotonic() + 12 * 60


def request(path, method="GET", payload=None, token=None):
    for delay in (0, 2, 5, 10):
        if delay:
            time.sleep(delay)
        if time.monotonic() >= DEADLINE:
            raise TimeoutError("sync exceeded its 12-minute deadline")
        try:
            headers = {"Accept": "application/json"}
            if token:
                headers["Authorization"] = "Bearer " + token
            body = None
            if payload is not None:
                headers["Content-Type"] = "application/json"
                body = json.dumps(payload).encode()
            req = urllib.request.Request(BASE + path, data=body, method=method, headers=headers)
            with urllib.request.urlopen(req, timeout=60) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            if error.code == 409 and payload is None:
                return request("/api/state")
            if error.code not in (409, 429, 500, 502, 503, 504):
                raise
            last_error = error
        except (OSError, ValueError) as error:
            last_error = error
    raise RuntimeError(f"{method} {path} failed") from last_error


def identity_token():
    endpoint = os.environ["ACTIONS_ID_TOKEN_REQUEST_URL"]
    query = urllib.parse.urlencode({"audience": "play-finance-sync-receipt"})
    req = urllib.request.Request(
        endpoint + ("&" if "?" in endpoint else "?") + query,
        headers={"Authorization": "Bearer " + os.environ["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]},
    )
    with urllib.request.urlopen(req, timeout=15) as response:
        return json.load(response)["value"]


def sync():
    before = request("/api/state")
    if before.get("pending"):
        state = before
    else:
        # The workflow is the hourly timer. Avoid the browser refresh
        # throttle, which can skip a run when GitHub starts a little early.
        state = request("/api/sync?force=1", "POST")
    if not state.get("run"):
        raise RuntimeError("site did not report a run")
    if not state.get("pending") and state.get("run") == before.get("run"):
        raise RuntimeError("sync did not start or resume a run")
    stalls = 0
    while state.get("pending"):
        cursor = state["run"]
        position = (cursor, len(state["pending"]), state["pending"][0])
        query = urllib.parse.urlencode({"continue": cursor})
        state = request("/api/sync?" + query, "POST")
        pending = state.get("pending") or []
        next_position = (state.get("run"), len(pending), pending[0] if pending else None)
        stalls = stalls + 1 if next_position == position else 0
        if stalls >= 5:
            raise RuntimeError(f"run {cursor} stopped advancing")
        if stalls:
            time.sleep(3)
    saved = request("/api/state")
    if saved.get("run") != state.get("run") or saved.get("pending") or not saved.get("completed"):
        raise RuntimeError("the completed run could not be read back from storage")
    batch = saved.get("batch") or {}
    if not batch.get("total") or not batch.get("success"):
        raise RuntimeError("the persisted run recorded no successful store checks")
    event = os.environ.get("GITHUB_EVENT_NAME")
    if event == "schedule":
        run_id = os.environ["GITHUB_RUN_ID"]
        request("/api/sync/receipt", "POST", {"siteRun": saved["run"]}, token=identity_token())
        receipt = request("/api/state").get("lastScheduledSync") or {}
        if receipt.get("githubRun") != run_id or receipt.get("siteRun") != saved["run"]:
            raise RuntimeError("the automatic run receipt was not persisted")
    elif event == "push":
        try:
            request("/api/sync/receipt", "POST", {"siteRun": saved["run"]}, token=identity_token())
        except urllib.error.HTTPError as error:
            if error.code != 422:
                raise
            print("GitHub workflow identity verified. Push run correctly rejected as a scheduled receipt.")
        else:
            raise RuntimeError("a push run was accepted as an automatic receipt")
    failed_sources = (saved.get("coverage") or {}).get("catalogFailures", []) + (saved.get("backfill") or {}).get("failed", [])
    if failed_sources:
        print("::warning title=Source coverage::" + ", ".join(failed_sources))
    print(f"run={saved['run']} completed={saved['completed']} batch={batch} pending=0")


def check_schedule():
    now = int(time.time() * 1000)
    hour = 3600000
    expected = (now - 55 * 60000) // hour * hour + 35 * 60000
    receipt = request("/api/state").get("lastScheduledSync") or {}
    if receipt.get("slot", 0) < expected:
        raise RuntimeError("No verified scheduled sync receipt for the latest elapsed hourly slot")
    print(f"Scheduled run {receipt['githubRun']} persisted at {receipt['completed']}")


if __name__ == "__main__":
    import sys
    if "--health" in sys.argv:
        check_schedule()
    else:
        sync()
