"""Trigger the public monitoring site's existing sync and verify the saved run."""
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = "https://play-finance-byoc.sinergi-jaya-3120.chatgpt.site"
DEADLINE = time.monotonic() + 12 * 60


def request(path, method="GET"):
    for delay in (0, 2, 5, 10):
        if delay:
            time.sleep(delay)
        if time.monotonic() >= DEADLINE:
            raise TimeoutError("sync exceeded its 12-minute deadline")
        try:
            req = urllib.request.Request(BASE + path, method=method, headers={"Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=60) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            if error.code == 409:
                return request("/api/state")
            if error.code not in (429, 500, 502, 503, 504):
                raise
            last_error = error
        except (OSError, ValueError) as error:
            last_error = error
    raise RuntimeError(f"{method} {path} failed") from last_error


def sync():
    before = request("/api/state")
    if before.get("pending"):
        state = before
    else:
        # A manual run explicitly validates the current deployment.
        trigger = "force=1" if os.environ.get("GITHUB_EVENT_NAME") != "schedule" else "auto=1"
        state = request(f"/api/sync?{trigger}", "POST")
    if not state.get("run"):
        raise RuntimeError("site did not report a run")
    if not state.get("pending") and state.get("run") == before.get("run"):
        if os.environ.get("GITHUB_EVENT_NAME") != "schedule" or not state.get("completed"):
            raise RuntimeError("manual validation did not start or resume a run")
        print("The hourly run is already saved.")
        return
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
    print(f"run={saved['run']} completed={saved['completed']} batch={batch} pending=0")


if __name__ == "__main__":
    sync()
