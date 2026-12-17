"""ISOLATED synthetic fixture generator. Never submit these reports to production."""
from datetime import timedelta
import json
from pathlib import Path
import tempfile
import unittest

from pickup_tracking import PickupTracker
from test_pickup_tracking import BASE, DEVICE, frame, obj, policy


def generate():
    with tempfile.TemporaryDirectory() as temp:
        tracker = PickupTracker(Path(temp)/"isolated.sqlite3", policy())
        try:
            reports = []
            def snapshot(n):
                events = [{"id": r["id"], "at": r["at"], "size": r["label"]}
                          for r in tracker.db.execute("SELECT id,at,label FROM pickups ORDER BY at,id")]
                reports.append({"deviceId": DEVICE, "businessDate": "2026-12-16",
                                "observedAt": (BASE+timedelta(seconds=n*.3)).isoformat(), "events": events})
            tracker.frame(frame(0, [])); snapshot(0)
            detections = []
            for n,x in enumerate((.25,.25,.75,.75), 1):
                f=frame(n,[obj("ISOLATED-pint-cardboard",x=x,size="pint")]);detections.append(f);tracker.frame(f)
            snapshot(4)
            for n,x in enumerate((.25,.25,.75,.75), 5):
                f=frame(n,[obj("ISOLATED-glass-unknown",x=x,size="unknown",kind="glass")]);detections.append(f);tracker.frame(f)
            snapshot(8)
            return {"isolation": "ISOLATED_SYNTHETIC_ONLY_NOT_CAMERA_NOT_PRODUCTION",
                    "generatedBy": "pickup_tracking.PickupTracker (actual production core)",
                    "notLiveEvidence": True, "mustNeverIngestProduction": True,
                    "direction": policy(), "detections": detections, "reports": reports,
                    "totals": [len(r["events"]) for r in reports]}
        finally:tracker.close()


class FixturesTests(unittest.TestCase):
    def test_reproducible_zero_one_two(self):
        a,b=generate(),generate()
        self.assertEqual(a,b)
        self.assertEqual(a["totals"],[0,1,2])
        self.assertEqual([e["size"] for e in a["reports"][2]["events"]],["pint","unknown"])
        self.assertEqual(a["reports"][1]["events"][0],a["reports"][2]["events"][0])


if __name__ == "__main__":
    import sys
    if len(sys.argv)==2:
        Path(sys.argv[1]).write_text(json.dumps(generate(),indent=2)+"\n")
    else:unittest.main()
