"""Send the live sampler's provisional pickups using the registered Beelink identity."""
from __future__ import annotations

import argparse
from contextlib import closing
from datetime import datetime, timedelta
import fcntl
import json
import os
from pathlib import Path
import re
import sqlite3
import time
from zoneinfo import ZoneInfo

from collector import atomic
from native_sync import NativeHttp, SyncError

ROOT = Path("/tmp/externo/home-ojala")
OBSERVER = ROOT / "frigate/cup-preview-live/pickup-observer"
AGENT = ROOT / "ojala-active-evidence-20261017/recovery-debug-20261102/agent"
STATE = ROOT / "ojala-visible-cups/pickup-sync-state"
ZONE = ZoneInfo("America/Mazatlan")
PROTOCOL = "ojala_beelink_pickup_readings_v1"
AUTHORITY = "provisional_local_pickups"
ORIGIN = "https://ojaladarsh-m6piugsr.manus.space"
SIZES = {"chico", "mediano", "pint", "litro"}


def collect(observer: Path, now: datetime):
    status = json.loads((observer / "status.json").read_text())
    if status["status"] != "provisional_tracking":
        return None
    observed = datetime.fromisoformat(status["observed_at"])
    if observed.tzinfo is None or not timedelta(0) <= now - observed <= timedelta(seconds=12):
        return None
    day = observed.astimezone(ZONE).date().isoformat()
    path = observer / "pickups.sqlite3"
    rows = []
    if path.is_file():
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=2)) as db:
            rows = db.execute(
                "SELECT id, at, label FROM pickups WHERE substr(at,1,10)=? ORDER BY at,id",
                (day,),
            ).fetchall()
    if len(rows) != status["observed_pickups"]:
        return None
    events = [
        {"id": identity, "at": at, "size": label if label in SIZES else "unknown"}
        for identity, at, label in rows
    ]
    return {"businessDate": day, "observedAt": observed.isoformat(), "events": events}


def matched(receipt, report, store_id):
    if not receipt:
        return False
    if (receipt.get("protocol") != PROTOCOL or receipt.get("authority") != AUTHORITY or
        receipt.get("storeId") != store_id or receipt.get("deviceId") != report["deviceId"] or
        receipt.get("businessDate") != report["businessDate"]):
        raise ValueError("pickup_receipt_scope")
    events = receipt["events"]
    by_id = {e["id"]: e for e in events}
    if receipt["total"] != len(events) or len(by_id) != len(events):
        raise ValueError("pickup_receipt_duplicate")
    return (
        datetime.fromisoformat(receipt["observedAt"]) >= datetime.fromisoformat(report["observedAt"])
        and all(by_id.get(e["id"]) == e for e in report["events"])
    )


def send(http, report, store_id):
    capabilities = http._request("GET", "frigate.beelinkPickupCapabilities")
    if capabilities.get("protocol") != PROTOCOL or capabilities.get("authority") != AUTHORITY:
        raise ValueError("pickup_receiver_contract")
    try:
        receipt = http._request("POST", "frigate.ingestBeelinkPickups", {"apiKey": http._key(), **report})
        if matched(receipt, report, store_id):
            return receipt
    except SyncError as exc:
        if not re.fullmatch(r"http_5[0-9]{2}", str(exc)):
            raise
    for delay in (.3, 1.0):
        time.sleep(delay)
        try:
            receipt = http._request("POST", "frigate.beelinkPickupReceipt", {
                "apiKey": http._key(), "deviceId": report["deviceId"],
                "businessDate": report["businessDate"],
            }).get("receipt")
            if matched(receipt, report, store_id):
                return receipt
        except SyncError as exc:
            if not re.fullmatch(r"http_5[0-9]{2}", str(exc)):
                raise
    raise ValueError("pickup_receipt_unconfirmed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    if not os.path.ismount("/tmp/externo"):
        raise SystemExit("External storage unavailable")
    report = collect(OBSERVER, datetime.now(ZONE))
    if not report:
        print('{"status":"no_fresh_pickup_observation"}')
        return 0
    if args.check:
        print(json.dumps({"status": "check", "observedAt": report["observedAt"], "pickups": len(report["events"])}))
        return 0
    cfg = json.loads((AGENT / "ledger-config.private.json").read_text())
    if cfg["apiOrigin"].rstrip("/") != ORIGIN or cfg["storeId"] != 1 or cfg.get("networkEnabled") is not True:
        raise SystemExit("Pickup destination is unavailable")
    report["deviceId"] = cfg["deviceId"]
    STATE.mkdir(mode=0o700, exist_ok=True)
    ack_file = STATE / "ack.json"
    auth_hold = STATE / "authorization-hold.json"
    with (STATE / "sender.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if auth_hold.exists():
            return 1
        previous = json.loads(ack_file.read_text()) if ack_file.exists() else None
        if previous and previous["businessDate"] == report["businessDate"] and previous["events"] == report["events"]:
            if datetime.fromisoformat(report["observedAt"]) - datetime.fromisoformat(previous["observedAt"]) < timedelta(minutes=1):
                return 0
        http = NativeHttp(cfg["apiOrigin"], cfg["machineCredentialFile"], cfg["storeId"])
        try:
            send(http, report, cfg["storeId"])
        except SyncError as exc:
            code = str(exc)
            if code in {"http_401", "http_403"}:
                atomic(auth_hold, {"reason": code})
            print(json.dumps({"status": "unconfirmed", "reason": code if re.fullmatch(r"http_[0-9]{3}", code) else "network_error"}))
            return 1
        except (KeyError, TypeError, ValueError):
            print('{"status":"pickup_receipt_unconfirmed"}')
            return 1
        atomic(ack_file, report)
        print(json.dumps({"status": "received", "pickups": len(report["events"]), "observedAt": report["observedAt"]}))
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
