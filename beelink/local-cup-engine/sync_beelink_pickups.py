#!/usr/bin/env python3
"""Durable provisional crossing sender using the EXISTING NativeHttp and receiver.

Uncertain dispatches are receipt-only forever: absence is not permission to resend.
No credentials/configuration are changed. --verify/--check are offline; sending and
--receipt-only are explicit operations for the actual Beelink, never a daemon.
"""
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
from zoneinfo import ZoneInfo

from collector import atomic
from native_sync import NativeHttp, SyncError
from pickup_tracking import VERSION, canonical, digest, epoch, require

ROOT = Path("/tmp/externo/home-ojala")
OBSERVER = ROOT / "frigate/cup-preview-live/pickup-observer"
AGENT = ROOT / "ojala-active-evidence-20261017/recovery-debug-20261102/agent"
STATE = ROOT / "ojala-visible-cups/pickup-sync-state"
ZONE = ZoneInfo("America/Mazatlan")
PROTOCOL = "ojala_beelink_pickup_readings_v1"
AUTHORITY = "provisional_local_pickups"
ORIGIN = "https://ojaladarsh-m6piugsr.manus.space"
SIZES = {"chico", "mediano", "pint", "litro", "unknown"}


def validate_events(events, day, observed):
    require(isinstance(events, list) and len(events) <= 5000, "pickup_event_limit_or_type")
    known = {}
    for event in events:
        require(isinstance(event, dict) and set(event) == {"id", "at", "size"}, "pickup_event_shape")
        require(isinstance(event["id"], str) and re.fullmatch(r"[a-f0-9]{64}", event["id"]), "pickup_event_id")
        require(event["id"] not in known, "pickup_event_duplicate")
        require(event["size"] in SIZES, "pickup_event_size")
        ts = epoch(event["at"])
        require(ts <= observed and datetime.fromtimestamp(ts, ZONE).date().isoformat() == day,
                "pickup_event_date")
        known[event["id"]] = event
    return known


def validate_report(report):
    require(isinstance(report, dict) and set(report) == {"deviceId", "businessDate", "observedAt", "events"},
            "pickup_report_shape")
    require(isinstance(report["deviceId"], str) and re.fullmatch(r"[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}", report["deviceId"]),
            "pickup_device_id")
    ts = epoch(report["observedAt"])
    require(datetime.fromtimestamp(ts, ZONE).date().isoformat() == report["businessDate"], "pickup_report_date")
    validate_events(report["events"], report["businessDate"], ts)
    return report


def collect(observer: Path, now: datetime):
    """Read a consistent cumulative event list; never infer crossings from totals.

    Legacy status is readable for offline diagnosis, but CLI ingestion additionally
    requires the verified adapter version. Legacy IDs already in SQLite survive.
    """
    status = json.loads((observer / "status.json").read_text())
    if status.get("status") != "provisional_tracking":
        return None
    observed = datetime.fromisoformat(status["observed_at"].replace("Z", "+00:00"))
    if observed.tzinfo is None or not timedelta(0) <= now - observed <= timedelta(seconds=12):
        return None
    day = observed.astimezone(ZONE).date().isoformat()
    path = observer / "pickups.sqlite3"
    rows = []
    if path.is_file():
        with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=2)) as db:
            rows = db.execute("SELECT id, at, label FROM pickups ORDER BY at,id").fetchall()
    # SQLite substr(at) is incorrect for UTC samples near local midnight.
    events = [{"id": identity, "at": at, "size": label if label in SIZES else "unknown"}
              for identity, at, label in rows
              if datetime.fromtimestamp(epoch(at), ZONE).date().isoformat() == day]
    if len(events) != status.get("observed_pickups"):
        return None
    validate_events(events, day, observed.timestamp())
    return {"businessDate": day, "observedAt": observed.isoformat(), "events": events}


def collect_reports(observer: Path, now: datetime):
    current = collect(observer, now)
    if current is None:
        return []
    grouped = {}
    with closing(sqlite3.connect((observer / "pickups.sqlite3").resolve().as_uri()+"?mode=ro", uri=True)) as db:
        for identity, at, label in db.execute("SELECT id,at,label FROM pickups ORDER BY at,id"):
            ts = epoch(at)
            require(ts <= epoch(current["observedAt"]), "pickup_source_event_after_observation")
            day = datetime.fromtimestamp(ts, ZONE).date().isoformat()
            grouped.setdefault(day, []).append({"id": identity, "at": at, "size": label if label in SIZES else "unknown"})
    reports = []
    for day, events in sorted(grouped.items()):
        if day != current["businessDate"]:
            # Actual last confirmed sample, not today's clock applied to an old day.
            observed = max(events, key=lambda event: epoch(event["at"]))["at"]
            validate_events(events, day, epoch(observed))
            reports.append({"businessDate": day, "observedAt": observed, "events": events})
    return reports + [current]


def matched(receipt, report, store_id):
    """Accept append-full receipts, never a conflicting/shared ID or wrong scope."""
    validate_report(report)
    if receipt is None:
        return False
    require(isinstance(receipt, dict), "pickup_receipt_shape")
    require(receipt.get("protocol") == PROTOCOL and receipt.get("authority") == AUTHORITY and
            type(receipt.get("storeId")) is int and receipt["storeId"] == store_id and
            receipt.get("deviceId") == report["deviceId"] and
            receipt.get("businessDate") == report["businessDate"], "pickup_receipt_scope")
    observed = epoch(receipt.get("observedAt"))
    require(datetime.fromtimestamp(observed, ZONE).date().isoformat() == report["businessDate"],
            "pickup_receipt_date")
    by_id = validate_events(receipt.get("events"), report["businessDate"], observed)
    require(type(receipt.get("total")) is int and receipt["total"] == len(by_id), "pickup_receipt_total")
    for event in report["events"]:
        if event["id"] in by_id:
            require(by_id[event["id"]] == event, "pickup_receipt_same_id_conflict")
    return observed >= epoch(report["observedAt"]) and all(by_id.get(e["id"]) == e for e in report["events"])


class PickupSync:
    def __init__(self, state: Path, config, transport=None):
        self.root, self.cfg, self.http = Path(state), config, transport
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.db = sqlite3.connect(self.root / "pickup-sync.sqlite3", timeout=10)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS reports(seq INTEGER PRIMARY KEY AUTOINCREMENT,
                scope TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, report TEXT NOT NULL,
                status TEXT NOT NULL, receipt TEXT, reason TEXT);
            CREATE TABLE IF NOT EXISTS known_events(scope TEXT NOT NULL, id TEXT NOT NULL,
                event TEXT NOT NULL, PRIMARY KEY(scope,id));
            CREATE TABLE IF NOT EXISTS sender_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        """)
        scope = canonical({"deviceId": config["deviceId"], "storeId": config["storeId"]})
        old_scope = self.db.execute("SELECT value FROM sender_meta WHERE key='config_scope'").fetchone()
        require(old_scope is None or old_scope["value"] == scope, "pickup_sender_scope_changed_requires_migration")
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO sender_meta VALUES('config_scope',?)", (scope,))
        # An existing auth hold is NEVER cleared by migration, install or restart.
        old_ack = self.root / "ack.json"
        migrated = self.db.execute("SELECT value FROM sender_meta WHERE key='legacy_ack_imported'").fetchone()
        if old_ack.exists() and not migrated:
            old = json.loads(old_ack.read_text())
            validate_report(old)
            self.prepare(old, legacy=True)
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO sender_meta VALUES('legacy_ack_imported','1')")

    def close(self):
        self.db.close()

    def scope(self, report):
        require(report["deviceId"] == self.cfg["deviceId"], "pickup_config_device_mismatch")
        return report["deviceId"] + "/" + report["businessDate"]

    def prepare(self, report, legacy=False):
        validate_report(report)
        scope = self.scope(report)
        text = canonical(report)
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            known = {r["id"]: json.loads(r["event"]) for r in
                     self.db.execute("SELECT id,event FROM known_events WHERE scope=?", (scope,))}
            supplied = {e["id"]: e for e in report["events"]}
            for identity, event in supplied.items():
                require(identity not in known or known[identity] == event, "pickup_same_id_evidence_conflict")
            require(set(known) <= set(supplied), "pickup_report_regression_missing_prior_events")
            if known == supplied:
                row = self.db.execute("SELECT seq FROM reports WHERE scope=? ORDER BY seq DESC LIMIT 1", (scope,)).fetchone()
                if row:
                    return row["seq"]
            for event in report["events"]:
                self.db.execute("INSERT OR IGNORE INTO known_events VALUES(?,?,?)", (scope, event["id"], canonical(event)))
            state = "legacy_acknowledged" if legacy else "pending"
            self.db.execute("INSERT OR IGNORE INTO reports(scope,hash,report,status) VALUES(?,?,?,?)",
                            (scope, digest(report), text, state))
            return self.db.execute("SELECT seq FROM reports WHERE hash=?", (digest(report),)).fetchone()["seq"]

    def summary(self):
        return [dict(r) for r in self.db.execute("SELECT seq,scope,status,reason FROM reports ORDER BY seq")]

    def acknowledge(self, seq, receipt):
        row = self.db.execute("SELECT report FROM reports WHERE seq=?", (seq,)).fetchone()
        report = json.loads(row["report"])
        require(matched(receipt, report, self.cfg["storeId"]), "pickup_receipt_unconfirmed")
        with self.db:
            self.db.execute("UPDATE reports SET status='acknowledged',receipt=?,reason=NULL WHERE seq=?",
                            (canonical(receipt), seq))
        # Compatibility diagnostic only. The SQLite receipt is authoritative.
        try:
            atomic(self.root / "ack.json", report)
        except OSError:
            pass

    def cycle(self, receipt_only=False):
        with (self.root / "cycle.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return self._cycle(receipt_only)

    def _cycle(self, receipt_only=False):
        if self.cfg.get("networkEnabled") is not True:
            return {"status": "disabled", "networkAttempted": False}
        if (self.root / "authorization-hold.json").exists():
            return {"status": "authorization_hold", "networkAttempted": False, "blindRetryAllowed": False}
        row = self.db.execute("SELECT * FROM reports WHERE status NOT IN ('acknowledged','legacy_acknowledged') ORDER BY seq LIMIT 1").fetchone()
        if row is None:
            return {"status": "idle", "networkAttempted": False}
        if row["status"] == "blocked":
            return {"status": "blocked", "reason": row["reason"], "networkAttempted": False, "blindRetryAllowed": False}
        if receipt_only and row["status"] == "pending":
            return {"status": "pending_not_dispatched", "networkAttempted": False}
        require(self.http is not None, "pickup_transport_required")
        report = json.loads(row["report"])
        seq = row["seq"]
        was_unknown = row["status"] == "delivery_unknown"
        # Commit unknown BEFORE ANY network I/O. A crash even before the POST is
        # conservatively held for reconciliation; no automatic replay is safe.
        if not was_unknown:
            with self.db:
                self.db.execute("UPDATE reports SET status='delivery_unknown',reason='dispatch_committed_before_io' WHERE seq=?", (seq,))
        attempted = False
        try:
            attempted = True
            capabilities = self.http._request("GET", "frigate.beelinkPickupCapabilities")
            require(capabilities.get("protocol") == PROTOCOL and capabilities.get("authority") == AUTHORITY,
                    "pickup_receiver_contract")
            if was_unknown:
                receipt = self.http._request("POST", "frigate.beelinkPickupReceipt", {
                    "apiKey": self.http._key(), "deviceId": report["deviceId"],
                    "businessDate": report["businessDate"],
                }).get("receipt")
            else:
                receipt = self.http._request("POST", "frigate.ingestBeelinkPickups", {"apiKey": self.http._key(), **report})
            if not matched(receipt, report, self.cfg["storeId"]):
                with self.db:
                    self.db.execute("UPDATE reports SET reason='exact_receipt_pending_no_resend' WHERE seq=?", (seq,))
                return {"status": "delivery_unknown", "networkAttempted": True, "resent": False, "blindRetryAllowed": False}
            self.acknowledge(seq, receipt)
            return {"status": "acknowledged", "seq": seq, "networkAttempted": True,
                    "resent": False, "pickups": len(report["events"])}
        except (SyncError, ValueError, KeyError, TypeError, OSError) as exc:
            reason = str(exc)
            if reason in {"http_401", "http_403"}:
                atomic(self.root / "authorization-hold.json", {"reason": reason, "seq": seq})
            blocked = (reason in {"http_401", "http_403", "http_400", "http_404", "http_405",
                                  "http_301", "http_302", "http_303", "http_307", "http_308",
                                  "pickup_receiver_contract", "private_key_permissions", "credential_scope_mismatch",
                                  "machine_credential_missing"} or reason.startswith("pickup_receipt_") or
                       reason.startswith("pickup_event_"))
            state = "blocked" if blocked else "delivery_unknown"
            safe_reason = reason if re.fullmatch(r"(?:http_[0-9]{3}|[a-z_]+)", reason) else type(exc).__name__
            with self.db:
                self.db.execute("UPDATE reports SET status=?,reason=? WHERE seq=? AND status!='acknowledged'", (state, safe_reason, seq))
            return {"status": state, "reason": safe_reason, "networkAttempted": attempted,
                    "resent": False, "blindRetryAllowed": False}


def acknowledge_observer(observer: Path, sync: PickupSync):
    """Repair source-queue markers from verified, durable receipts. No network."""
    database = observer / "pickups.sqlite3"
    if not database.exists():
        return
    with closing(sqlite3.connect(database, timeout=10)) as db:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pickup_outbox'").fetchone():
            return
        with db:
            for report_row in sync.db.execute("SELECT report,receipt FROM reports WHERE status='acknowledged'"):
                report = json.loads(report_row["report"])
                receipt = json.loads(report_row["receipt"])
                require(matched(receipt, report, sync.cfg["storeId"]), "pickup_durable_ack_corrupt")
                for event in report["events"]:
                    row = db.execute("SELECT at,label FROM pickups WHERE id=?", (event["id"],)).fetchone()
                    if row is not None:
                        label = row[1] if row[1] in SIZES else "unknown"
                        require((row[0], label) == (event["at"], event["size"]), "pickup_source_ack_same_id_conflict")
                        db.execute("UPDATE pickup_outbox SET status='acknowledged' WHERE id=?", (event["id"],))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--observer", type=Path, default=OBSERVER)
    parser.add_argument("--state", type=Path, default=STATE)
    parser.add_argument("--config", type=Path, default=AGENT / "ledger-config.private.json")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--check", "--checkonly", action="store_true", dest="check")
    modes.add_argument("--verify", action="store_true", help="offline config, observer and durable queue diagnostics")
    modes.add_argument("--receipt-only", action="store_true", help="network readback only; never ingest")
    args = parser.parse_args(argv)
    os.umask(0o077)
    # Only documented default external paths need the historical mount guard;
    # explicit install paths may reside elsewhere on the Beelink.
    paths = (args.observer, args.state, args.config)
    if any(p == default for p, default in zip(paths, (OBSERVER, STATE, AGENT / "ledger-config.private.json"))):
        if not os.path.ismount("/tmp/externo"):
            print('{"status":"closed","reason":"external_storage_unavailable","networkAttempted":false}')
            return 1
    try:
        cfg = json.loads(args.config.read_text())
        require(cfg.get("apiOrigin", "").rstrip("/") == ORIGIN and type(cfg.get("storeId")) is int and cfg["storeId"] == 1,
                "pickup_destination_scope_unavailable")
        require(isinstance(cfg.get("deviceId"), str), "pickup_config_device_missing")
        require(isinstance(cfg.get("machineCredentialFile"), str), "pickup_config_credential_path_missing")
        if args.verify or args.check:
            status = json.loads((args.observer / "status.json").read_text())
            report = collect(args.observer, datetime.now(ZONE))
            queue = []
            database = args.state / "pickup-sync.sqlite3"
            if database.exists():
                with closing(sqlite3.connect(database.resolve().as_uri()+"?mode=ro", uri=True)) as db:
                    queue = [dict(zip(("seq", "status", "reason"), r)) for r in db.execute("SELECT seq,status,reason FROM reports ORDER BY seq")]
            ready = (status.get("observer_version") == VERSION and report is not None and
                     status.get("actual_upstream_detections") is True and status.get("device_id") == cfg["deviceId"])
            print(json.dumps({"status": "offline_verified" if ready else "not_ready",
                              "networkAttempted": False, "freshObservation": report is not None,
                              "adapterVersion": status.get("observer_version"), "pickups": len(report["events"]) if report else None,
                              "authorizationHold": (args.state / "authorization-hold.json").exists(), "queue": queue}))
            return 0 if ready else 1
        require(cfg.get("networkEnabled") is True, "pickup_network_disabled")
        args.state.mkdir(mode=0o700, parents=True, exist_ok=True)
        with (args.state / "sender.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            sync = PickupSync(args.state, cfg)
            try:
                if not args.receipt_only:
                    status = json.loads((args.observer / "status.json").read_text())
                    require(status.get("observer_version") == VERSION and status.get("actual_upstream_detections") is True,
                            "missing_integrated_verified_crossing_observer")
                    require(status.get("device_id") == cfg["deviceId"], "pickup_observer_device_mismatch")
                    for report in collect_reports(args.observer, datetime.now(ZONE)):
                        report["deviceId"] = cfg["deviceId"]
                        sync.prepare(report)
                sync.http = NativeHttp(cfg["apiOrigin"].rstrip("/"), cfg["machineCredentialFile"], cfg["storeId"])
                result = sync.cycle(receipt_only=args.receipt_only)
                acknowledge_observer(args.observer, sync)
                print(json.dumps(result))
                return 0 if result["status"] in {"idle", "acknowledged", "pending_not_dispatched"} else 1
            finally:
                sync.close()
    except (ValueError, KeyError, TypeError, OSError, sqlite3.Error) as exc:
        reason = str(exc) if isinstance(exc, ValueError) else type(exc).__name__
        print(json.dumps({"status": "closed", "reason": reason, "networkAttempted": False}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
