"""Trigger the public monitoring site's existing sync and verify the saved run."""
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request

BASE = "https://play-finance-byoc.sinergi-jaya-3120.chatgpt.site"
DEADLINE = time.monotonic() + 12 * 60


def request(path, method="GET", payload=None):
    for delay in (0, 2, 5, 10):
        if delay:
            time.sleep(delay)
        if time.monotonic() >= DEADLINE:
            raise TimeoutError("sync exceeded its 12-minute deadline")
        try:
            headers = {"Accept": "application/json"}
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
            if path == "/api/sync/receipt":
                try:
                    details = json.load(error)
                except (OSError, ValueError):
                    details = {}
                code = details.get("code", "unavailable") if isinstance(details, dict) else "unavailable"
                print(f"Receipt request returned HTTP {error.code} ({code})", flush=True)
                if error.code == 409 and code != "receipt_write_conflict":
                    raise RuntimeError(f"could not record receipt: HTTP 409 ({code})") from error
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


def automatic_source():
    event = os.environ.get("GITHUB_EVENT_NAME")
    if event == "schedule":
        return "github-schedule"
    if event == "workflow_dispatch" and os.environ.get("SYNC_TRIGGER") == "cron-job.org":
        return "cron-job.org"
    return None


def hourly_plan(state, now, source):
    slot = (now + 30_000 - 35 * 60_000) // 3_600_000 * 3_600_000 + 35 * 60_000
    if not source:
        return {"slot": slot, "base": "run", "diandian": "skip"}
    synced = (state.get("lastScheduledSync") or {}).get("slot", 0) >= slot
    checked = state.get("diandianSync") or {}
    checked_slot = checked.get("slot")
    if checked_slot is None:
        checked_slot = (checked.get("completed", 0) - 35 * 60_000) // 3_600_000 * 3_600_000 + 35 * 60_000
    diandian_done = checked_slot >= slot and checked.get("failed") == 0
    daytime = (slot // 3_600_000 + 8) % 24 in (9, 13, 17)
    return {"slot": slot, "base": "skip" if synced else "run", "diandian": "run" if daytime and not diandian_done else "skip"}


def plan_hourly_run():
    source = automatic_source()
    state = request("/api/state") if source else {}
    plan = hourly_plan(state, int(time.time() * 1000), source)
    if os.environ.get("DIANDIAN_PAUSED") == "true":
        plan["diandian"] = "skip"
        print("Diandian is paused while provider access is restricted.", flush=True)
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        for key, value in plan.items():
            output.write(f"{key}={value}\n")
    print(f"Hourly plan: source={source or 'manual/push'} {plan}", flush=True)


def sync():
    before = request("/api/state")
    event = os.environ.get("GITHUB_EVENT_NAME")
    if event == "push":
        try:
            request("/api/sync/receipt", "POST", {"siteRun": before["run"], "identityToken": identity_token()})
        except urllib.error.HTTPError as error:
            if error.code != 422:
                raise
            print("GitHub workflow identity verified. Push run correctly rejected as a scheduled receipt.", flush=True)
        else:
            raise RuntimeError("a push run was accepted as an automatic receipt")
    recent_run = before.get("run", 0) >= int(time.time() * 1000) - 15 * 60_000
    if before.get("pending") and recent_run:
        state = before
    else:
        # The workflow is the hourly timer. Avoid the browser refresh
        # throttle, which can skip a run when GitHub starts a little early.
        state = request("/api/sync?force=1&github=1", "POST")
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
        stalls = stalls + 1 if next_position == position and not state.get("stepBusy") else 0
        if stalls >= 5:
            raise RuntimeError(f"run {cursor} stopped advancing")
        if stalls or state.get("stepBusy"):
            time.sleep(3)
    saved = request("/api/state")
    site_run = state["run"]
    completed = next((r for r in saved.get("recentCompletions", []) if r["run"] == site_run), None)
    if completed is None and saved.get("run") == site_run and not saved.get("pending"):
        completed = saved
    if completed is None or completed.get("completed", 0) < site_run:
        raise RuntimeError("the completed run could not be read back from storage")
    batch = completed.get("batch") or {}
    if not batch.get("total") or not batch.get("success"):
        raise RuntimeError("the persisted run recorded no successful store checks")
    source = automatic_source()
    if source:
        run_id = os.environ["GITHUB_RUN_ID"]
        request("/api/sync/receipt", "POST", {"siteRun": site_run, "identityToken": identity_token(), "trigger": source})
        receipt = request("/api/state").get("lastScheduledSync") or {}
        if receipt.get("githubRun") != run_id or receipt.get("siteRun") != site_run:
            raise RuntimeError("the automatic run receipt was not persisted")
        print(f"Verified scheduled receipt: githubRun={run_id} siteRun={site_run} slot={receipt['slot']}", flush=True)
    failed_sources = completed.get("failedSources")
    if failed_sources is None:
        failed_sources = (completed.get("coverage") or {}).get("catalogFailures", []) + (completed.get("backfill") or {}).get("failed", [])
    if failed_sources:
        print("::warning title=Source coverage::" + ", ".join(failed_sources))
    print(f"run={site_run} completed={completed['completed']} batch={batch} pending=0")


def check_schedule():
    now = int(time.time() * 1000)
    hour = 3600000
    expected = (now - 55 * 60000) // hour * hour + 35 * 60000
    receipt = request("/api/state").get("lastScheduledSync") or {}
    if receipt.get("slot", 0) < expected:
        raise RuntimeError("No verified scheduled sync receipt for the latest elapsed hourly slot")
    print(f"Scheduled run {receipt['githubRun']} persisted at {receipt['completed']}")


def save_diandian_check(filename):
    with open(filename, encoding="utf-8") as source:
        report = json.load(source)
    report["identityToken"] = identity_token()
    source = automatic_source()
    if source:
        report["trigger"] = source
        report["slot"] = int(os.environ["SYNC_SLOT"])
    receipt = request("/api/sync/diandian", "POST", report)
    saved = request("/api/state").get("diandianSync") or {}
    if receipt.get("githubRun") != os.environ["GITHUB_RUN_ID"] or receipt != saved:
        raise RuntimeError("Diandian cross-check receipt could not be read back from storage")
    print(f"Verified Diandian receipt: {json.dumps(saved, ensure_ascii=False)}", flush=True)


def reserve_diandian_access():
    slot = int(os.environ["SYNC_SLOT"])
    permit = request("/api/sync/diandian/reserve", "POST", {
        "slot": slot, "trigger": automatic_source(), "identityToken": identity_token(),
    })
    allowed = permit.get("allowed") is True
    if allowed:
        with open(os.path.join(os.environ["RUNNER_TEMP"], "diandian-plan.json"), "w", encoding="utf-8") as plan:
            json.dump(permit, plan, ensure_ascii=False)
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as result:
        result.write(f"allowed={'true' if allowed else 'false'}\n")
        if allowed:
            result.write(f"max_reads={int(permit['maxReads'])}\nend_at={int(permit['endAt'])}\n")
    print("Diandian window reserved." if allowed else f"Diandian skipped: {permit.get('reason')}", flush=True)


if __name__ == "__main__":
    import sys
    if "--health" in sys.argv:
        check_schedule()
    elif "--plan" in sys.argv:
        plan_hourly_run()
    elif "--reserve-diandian" in sys.argv:
        reserve_diandian_access()
    elif len(sys.argv) == 3 and sys.argv[1] == "--diandian":
        save_diandian_check(sys.argv[2])
    else:
        sync()
