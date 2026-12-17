#!/usr/bin/env python3
"""Stage adapter code ONLY. Never replace an unknown observer or start services.

Requires explicit actual paths and preserves existing SQLite, config and auth
holds. Rollback removes only this staged package; NEVER restores stale databases.
"""
from __future__ import annotations

import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import tempfile

FILES = ("pickup_tracking.py", "pickup_observer.py", "sync_beelink_pickups.py",
         "native_sync.py", "collector.py", "ledger.py")
VERSION = "ojala_pickup_tracking_v1"


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def require(test, reason):
    if not test:
        raise ValueError(reason)


def inspect(observer, state, config, direction=None):
    require(config.is_file() and not config.is_symlink(), "existing_private_config_required")
    require(config.stat().st_mode & 0o077 == 0, "existing_private_config_permissions_required")
    cfg = json.loads(config.read_text())
    for key in ("apiOrigin", "storeId", "deviceId", "machineCredentialFile"):
        require(key in cfg, "existing_private_config_missing_"+key)
    require(observer.is_dir(), "existing_observer_directory_required")
    database = observer / "pickups.sqlite3"
    require(database.is_file(), "existing_observer_pickups_sqlite_required")
    with closing(sqlite3.connect(database.resolve().as_uri()+"?mode=ro", uri=True)) as db:
        columns = {r[1] for r in db.execute("PRAGMA table_info(pickups)")}
        require({"id", "at", "label"} <= columns, "existing_pickups_schema_mismatch")
        require(db.execute("PRAGMA quick_check").fetchone()[0] == "ok", "existing_pickups_database_integrity")
        total = db.execute("SELECT count(*) FROM pickups").fetchone()[0]
    direction_reason = "missing_direction_config"
    if direction is not None:
        try:
            from pickup_tracking import validate_direction
            p = validate_direction(json.loads(direction.read_text()))
            require(p["deviceId"] == cfg["deviceId"], "direction_device_mismatch")
            direction_reason = None
        except (OSError, ValueError, KeyError) as exc:
            direction_reason = str(exc) if isinstance(exc, ValueError) else type(exc).__name__
    return {"version": VERSION, "existingPickupRows": total, "directionMissing": direction_reason,
            "observerSourceIntegration": "unknown_not_in_repository", "workerEnabled": False,
            "networkAttempted": False, "authorizationHold": (state/"authorization-hold.json").exists(),
            "configSha256": sha(config)}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--observer", type=Path)
    parser.add_argument("--state", type=Path)
    parser.add_argument("--config", type=Path)
    parser.add_argument("--direction", type=Path)
    parser.add_argument("--target", type=Path)
    parser.add_argument("--manifest", required=True, type=Path)
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument("--preflight", action="store_true")
    modes.add_argument("--install", action="store_true")
    modes.add_argument("--rollback", action="store_true")
    args = parser.parse_args(argv)
    os.umask(0o077)
    try:
        if args.rollback:
            manifest = json.loads(args.manifest.read_text())
            require(manifest.get("version") == VERSION and manifest.get("operation") == "stage_only", "rollback_manifest_contract")
            target = Path(manifest["target"])
            require(target.exists() and not target.is_symlink(), "rollback_staged_directory_missing")
            require(set(p.name for p in target.iterdir()) == set(manifest["files"]), "rollback_package_has_unowned_files")
            for name, expected in manifest["files"].items():
                require(Path(name).name == name and not (target/name).is_symlink() and sha(target/name) == expected,
                        "rollback_staged_file_changed_"+name)
            for name in manifest["files"]:
                (target/name).unlink()
            target.rmdir()
            print(json.dumps({"status": "staged_package_removed", "sqliteConfigAuthHoldsPreserved": True,
                              "networkAttempted": False, "liveUpstreamHookRequiresSeparateReversal": True}))
            return 0
        require(all(p is not None and p.is_absolute() for p in (args.observer,args.state,args.config)), "explicit_absolute_observer_state_config_required")
        info = inspect(args.observer,args.state,args.config,args.direction)
        if args.preflight:
            print(json.dumps({"status": "staging_preflight", **info}))
            return 0
        target=args.target
        require(target is not None and target.is_absolute(), "explicit_absolute_new_package_target_required")
        target=target.resolve()
        require(not target.exists(), "target_must_not_exist_no_overwrite")
        require(target.parent.is_dir(), "target_parent_must_exist")
        for protected in (args.observer.resolve(),args.state.resolve(),args.config.resolve()):
            require(target != protected and protected not in target.parents and target not in protected.parents,
                    "target_must_be_separate_from_observer_state_config")
        require(not args.manifest.exists() and args.manifest.parent.is_dir(), "new_manifest_with_existing_parent_required")
        source=Path(__file__).resolve().parent
        staging=Path(tempfile.mkdtemp(prefix=".pickup-stage-",dir=target.parent))
        try:
            hashes={}
            for name in FILES:
                shutil.copyfile(source/name,staging/name);os.chmod(staging/name,0o600);hashes[name]=sha(staging/name)
            os.replace(staging,target)
            manifest={"version":VERSION,"operation":"stage_only","target":str(target),"files":hashes,
                      "observer":str(args.observer.resolve()),"state":str(args.state.resolve()),"config":str(args.config.resolve()),**info}
            with args.manifest.open("x") as output:
                output.write(json.dumps(manifest,indent=2)+"\n");output.flush();os.fsync(output.fileno())
        except Exception:
            if staging.exists():shutil.rmtree(staging)
            # Target stays staged if manifest writing fails: never remove unknown live data.
            raise
        print(json.dumps({"status":"adapter_staged_not_integrated",**info,"target":str(target)}))
        return 0
    except (OSError,ValueError,KeyError,sqlite3.Error) as exc:
        print(json.dumps({"status":"closed","reason":str(exc) if isinstance(exc,ValueError) else type(exc).__name__,
                          "networkAttempted":False,"workerEnabled":False}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
