import copy
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from pickup_observer import Observer
from pickup_tracking import PickupTracker, validate_direction

BASE = datetime(2026, 12, 16, 18, tzinfo=timezone.utc)
DEVICE = "38395f07-90c9-4ab4-a47e-a8881a3498fb"


def policy():
    return {"schema": "ojala_pickup_direction_v1", "sourceId": "ISOLATED_SYNTHETIC_TRACKER",
            "cameraName": "handoff", "deviceId": DEVICE, "coordinateBinding": "ISOLATED_FULL_FRAME_V1",
            "verifiedBy": "ISOLATED_TEST_ONLY", "verifiedAt": BASE.isoformat(), "directionVerified": True,
            "upstreamIdentityVerified": True, "upstreamObjectCoverageVerified": True,
            "coordinateSystem": "normalized_full_frame", "anchor": "bottom_center",
            "timezone": "America/Mazatlan", "startAfter": (BASE-timedelta(seconds=1)).isoformat(),
            "geometry": {"type": "line", "a": [.5, 0.], "b": [.5, 1.], "staffSign": 1},
            "minOriginSeconds": .2, "minDestinationSeconds": .2}


def obj(identity="cup-1", x=.25, size="pint", kind="cardboard", reliable=True, status="stable"):
    return {"trackId": identity, "objectKind": kind, "identityStatus": status,
            "box": [x-.025, .2, .05, .1], "confidence": .9, "size": size, "sizeReliable": reliable}


def frame(number, objects, seconds=None):
    p = policy()
    return {"sourceId": p["sourceId"], "cameraName": p["cameraName"], "coordinateBinding": p["coordinateBinding"],
            "frameId": f"actual-test-frame-{number}", "at": (BASE+timedelta(seconds=number*.3 if seconds is None else seconds)).isoformat(),
            "actualDetections": True, "detections": objects}


class TrackingTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.database = Path(self.tmp.name)/"pickups.sqlite3"
        self.t = PickupTracker(self.database, policy())

    def tearDown(self):
        self.t.close()
        self.tmp.cleanup()

    def cross(self, start=0, identity="cup-1", **kwargs):
        emitted = []
        for n, x in enumerate((.25, .25, .75, .75), start):
            emitted += self.t.frame(frame(n, [obj(identity, x=x, **kwargs)]))["events"]
        return emitted

    def count(self):
        return self.t.db.execute("SELECT count(*) FROM pickups").fetchone()[0]

    def test_pint_glass_and_cardboard_unknown_all_count(self):
        for n, args in enumerate(({"size": "pint"}, {"kind": "glass", "size": "chico"},
                                  {"kind": "glass", "size": "unknown"},
                                  {"kind": "cardboard", "size": "unknown"},
                                  {"kind": "glass", "size": "pint", "reliable": False})):
            events = self.cross(n*4, identity=f"cup-{n}", **args)
            self.assertEqual(len(events), 1)
            self.assertEqual(events[0]["size"], args.get("size") if args.get("reliable", True) else "unknown")
        self.assertEqual(self.count(), 5)

    def test_stationary_and_reverse_zero(self):
        for n, x in enumerate([.25]*6+[.75]*6+[.25]*6):
            # Separate identities avoid introducing a forward crossing in setup.
            self.t.frame(frame(n, [obj("quiet" if n < 6 else "reverse", x=x)]))
        self.assertEqual(self.count(), 0)

    def test_two_visible_stationary_glasses_are_not_deliveries(self):
        for n in range(12):
            self.t.frame(frame(n, [obj("glass-1",x=.2,kind="glass",size="unknown"),
                                  obj("glass-2",x=.35,kind="glass",size="mediano")]))
        self.assertEqual(self.count(),0)

    def test_zero_one_two_and_repeated_same_cup_forward(self):
        self.assertEqual(self.count(), 0)
        one = self.cross()
        self.assertEqual(self.count(), 1)
        # Reverse is not itself an event. New confirmed origin rearms the cup.
        self.t.frame(frame(4, [obj(x=.25)]))
        self.t.frame(frame(5, [obj(x=.25)]))
        self.assertEqual(self.count(), 1)
        self.t.frame(frame(6, [obj(x=.75)]))
        two = self.t.frame(frame(7, [obj(x=.75)]))["events"]
        self.assertEqual(self.count(), 2)
        self.assertNotEqual(one[0]["id"], two[0]["id"])

    def test_replay_and_restart_keep_same_ids(self):
        frames = [frame(n, [obj(x=x)]) for n, x in enumerate((.25, .25, .75, .75))]
        self.t.frame(frames[0]); self.t.frame(frames[1]); self.t.close()
        self.t = PickupTracker(self.database, policy())
        self.t.frame(frames[2])
        emitted = self.t.frame(frames[3])["events"]
        self.t.close(); self.t = PickupTracker(self.database, policy())
        for f in frames:
            self.assertEqual(self.t.frame(f)["status"], "replay")
        self.assertEqual(self.count(), 1)
        self.assertEqual(self.t.db.execute("SELECT id FROM pickups").fetchone()[0], emitted[0]["id"])

    def test_jitter_destination_requires_contiguous_confirmation(self):
        for n, x in enumerate((.25, .25, .75, .5, .75, .5, .75, .75, .5, .75, .75)):
            self.t.frame(frame(n, [obj(x=x)]))
        self.assertEqual(self.count(), 1)

    def test_gap_missing_ambiguity_new_identity_cannot_force_crossing(self):
        for mode in ("gap", "missing", "ambiguous", "new_identity", "low_confidence", "jump"):
            with self.subTest(mode=mode):
                t = PickupTracker(Path(self.tmp.name)/(mode+".sqlite3"), policy())
                try:
                    t.frame(frame(0, [obj()])); t.frame(frame(1, [obj()]))
                    if mode == "missing":
                        t.frame(frame(2, []))
                    elif mode == "ambiguous":
                        t.frame(frame(2, [obj(x=.5, status="ambiguous")]))
                    elif mode == "low_confidence":
                        bad = obj(x=.5); bad["confidence"] = .1
                        t.frame(frame(2, [bad]))
                    elif mode == "jump":
                        t.frame(frame(2, [obj(x=.75)], seconds=.31))
                    for n in (3, 4):
                        t.frame(frame(n, [obj("new" if mode == "new_identity" else "cup-1", x=.75)],
                                      seconds=n*.3+3 if mode == "gap" else None))
                    self.assertEqual(t.db.execute("SELECT count(*) FROM pickups").fetchone()[0], 0)
                finally:
                    t.close()

    def test_overlap_ambiguous_and_recovery_requires_fresh_origin(self):
        self.t.frame(frame(0, [obj()])); self.t.frame(frame(1, [obj()]))
        self.t.frame(frame(2, [obj(x=.75), obj("other", x=.75, kind="glass")]))
        self.t.frame(frame(3, [obj(x=.75)]))
        self.assertEqual(self.count(), 0)
        self.assertEqual(len(self.cross(4)), 1)

    def test_changed_frame_evidence_and_policy_rejected(self):
        f = frame(0, [obj()]); self.t.frame(f)
        changed = copy.deepcopy(f); changed["detections"][0]["confidence"] = .8
        with self.assertRaisesRegex(ValueError, "same_frame_id_evidence_conflict"):
            self.t.frame(changed)
        changed = policy(); changed["geometry"]["staffSign"] = -1
        with self.assertRaisesRegex(ValueError, "binding_changed"):
            PickupTracker(self.database, changed)

    def test_legacy_pickups_remain_unchanged(self):
        old_id = "a"*64
        with self.t.db:
            self.t.db.execute("INSERT INTO pickups VALUES(?,?,?)", (old_id, BASE.isoformat(), "pint"))
        self.cross()
        self.assertEqual(self.count(), 2)
        self.assertEqual(tuple(self.t.db.execute("SELECT * FROM pickups WHERE id=?", (old_id,)).fetchone()),
                         (old_id, BASE.isoformat(), "pint"))

    def test_no_timestamp_or_scene_total_or_unknown_geometry(self):
        bad = frame(0, []); bad.pop("at")
        with self.assertRaisesRegex(ValueError, "actual_sample_timestamp_required"):
            self.t.frame(bad)
        bad = frame(0, []); bad.pop("detections"); bad["sceneCount"] = 2
        with self.assertRaisesRegex(ValueError, "upstream_detection_list_required"):
            self.t.frame(bad)
        p = policy(); p.pop("geometry")
        with self.assertRaisesRegex(ValueError, "missing_explicit_directed_line_or_polygons"):
            validate_direction(p)
        p = policy(); p["directionVerified"] = False
        with self.assertRaisesRegex(ValueError, "missing_verified_staff_to_customer_direction"):
            validate_direction(p)

    def test_polygons_explicit_hysteresis(self):
        p = policy(); p["geometry"] = {"type": "polygons", "staff": [[.05,.05],[.45,.05],[.45,.9],[.05,.9]],
                                                    "customer": [[.55,.05],[.95,.05],[.95,.9],[.55,.9]]}
        t = PickupTracker(Path(self.tmp.name)/"polygon.sqlite3", p)
        try:
            events = []
            for n, x in enumerate((.25,.25,.5,.75,.75)):
                events += t.frame(frame(n,[obj(x=x)]))["events"]
            self.assertEqual(len(events), 1)
        finally:
            t.close()

    def test_event_commit_precedes_status_repair(self):
        observer = Observer(Path(self.tmp.name)/"observer", policy())
        try:
            for n in range(3):
                observer.process(frame(n,[obj(x=.25 if n<2 else .75)]))
            final = frame(3,[obj(x=.75)])
            with patch("pickup_observer.atomic", side_effect=OSError("synthetic status failure")):
                with self.assertRaises(OSError):
                    observer.process(final)
            self.assertEqual(observer.tracker.db.execute("SELECT count(*) FROM pickup_outbox").fetchone()[0], 1)
            observer.close(); observer = Observer(Path(self.tmp.name)/"observer", policy())
            self.assertEqual(observer.process(final)["status"], "replay")
            self.assertEqual(json.loads((Path(self.tmp.name)/"observer/status.json").read_text())["observed_pickups"], 1)
        finally:
            observer.close()


if __name__ == "__main__":
    unittest.main()
