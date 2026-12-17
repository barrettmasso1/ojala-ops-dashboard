#!/usr/bin/env python3
"""Integration adapter, NOT an installed camera detector or tracker.

Embedded API: Observer(observer_path, verified_direction).process(actual_frame).
CLI: offline JSONL ingestion or local verification; never starts a worker/network.
"""
from __future__ import annotations

import argparse
import fcntl
import json
import os
from pathlib import Path

from collector import atomic
from pickup_tracking import PickupTracker, VERSION, validate_direction


class Observer:
    def __init__(self, observer: Path, direction):
        self.root = Path(observer)
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.tracker = PickupTracker(self.root / "pickups.sqlite3", direction)

    def close(self):
        self.tracker.close()

    def process(self, frame):
        result = self.tracker.frame(frame)
        # A status write failure leaves the event durable. A replay repairs status.
        if result["status"] != "historical_or_out_of_order_no_crossing":
            atomic(self.root / "status.json", self.tracker.status())
        return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--observer", required=True, type=Path)
    parser.add_argument("--direction", required=True, type=Path)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--verify", action="store_true", help="local configuration only; no database mutation or network")
    mode.add_argument("--input-jsonl", type=Path, help="finite adapter ingestion, NOT camera inference")
    args = parser.parse_args(argv)
    os.umask(0o077)
    try:
        cfg = validate_direction(json.loads(args.direction.read_text()))
        if args.verify:
            print(json.dumps({"status": "adapter_contract_valid", "version": VERSION,
                              "cameraTrackerInstalled": False, "networkAttempted": False,
                              "upstreamLiveVerifiedByThisCommand": False}))
            return 0
        args.observer.mkdir(parents=True, exist_ok=True, mode=0o700)
        with (args.observer / "adapter.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            observer = Observer(args.observer, cfg)
            try:
                count = 0
                with args.input_jsonl.open() as stream:
                    for line in stream:
                        if line.strip():
                            result = observer.process(json.loads(line))
                            count += len(result["events"])
                print(json.dumps({"status": "finite_adapter_ingestion", "newCrossings": count,
                                  "version": VERSION, "networkAttempted": False}))
            finally:
                observer.close()
        return 0
    except (OSError, ValueError, KeyError) as exc:
        # Exact missing requirements are observable, without leaking credentials.
        reason = str(exc) if isinstance(exc, ValueError) else type(exc).__name__
        print(json.dumps({"status": "closed", "reason": reason, "networkAttempted": False}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
