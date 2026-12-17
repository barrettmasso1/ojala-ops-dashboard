import copy
from datetime import timedelta
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from native_sync import SyncError
from pickup_observer import Observer
from sync_beelink_pickups import AUTHORITY, PROTOCOL, PickupSync, acknowledge_observer, collect, collect_reports, matched, main
from test_pickup_tracking import BASE, DEVICE, frame, obj, policy


def report(events=None, number=10):
    return {"deviceId": DEVICE, "businessDate": "2026-12-16", "observedAt": (BASE+timedelta(seconds=number)).isoformat(),
            "events": events if events is not None else [{"id": "a"*64, "at": BASE.isoformat(), "size": "pint"}]}


def receipt(document):
    return {"protocol": PROTOCOL, "authority": AUTHORITY, "storeId": 1,
            **copy.deepcopy(document), "total": len(document["events"])}


class FakeHttp:
    def __init__(self, state=None):
        self.saved = state
        self.posts = 0
        self.reads = 0
        self.failure = None
        self.db = None

    def _key(self):
        return "ISOLATED_FAKE_NOT_A_CREDENTIAL"

    def _request(self, method, procedure, data=None):
        if self.db is not None:
            assert self.db.execute("SELECT status FROM reports ORDER BY seq LIMIT 1").fetchone()[0] == "delivery_unknown"
        if self.failure in ("http_401", "http_403"):
            raise SyncError(self.failure)
        if procedure == "frigate.beelinkPickupCapabilities":
            if self.failure == "bad_contract":
                return {}
            if self.failure == "before_io":
                raise SyncError("network_or_response_uncertain")
            return {"protocol": PROTOCOL, "authority": AUTHORITY}
        if procedure == "frigate.ingestBeelinkPickups":
            self.posts += 1
            if self.failure == "before_persist":
                raise SyncError("http_503")
            document = {k: v for k, v in data.items() if k != "apiKey"}
            self.saved = receipt(document)
            if self.failure == "lost_ack":
                raise SyncError("network_or_response_uncertain")
            return self.saved
        if procedure == "frigate.beelinkPickupReceipt":
            self.reads += 1
            return {"receipt": self.saved}
        raise AssertionError(procedure)


class SyncTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.cfg = {"deviceId": DEVICE, "storeId": 1, "networkEnabled": True}
        self.http = FakeHttp()
        self.s = PickupSync(self.root, self.cfg, self.http)

    def tearDown(self):
        self.s.close()
        self.tmp.cleanup()

    def test_success_marker_before_every_io_replay_no_post(self):
        seq = self.s.prepare(report()); self.http.db = self.s.db
        self.assertEqual(self.s.cycle()["status"], "acknowledged")
        self.http.db = None
        self.assertEqual(self.s.prepare(report(number=20)), seq)
        self.assertEqual(self.s.cycle()["status"], "idle")
        self.assertEqual(self.http.posts, 1)

    def test_lost_ack_restart_receipt_only_no_resend(self):
        self.s.prepare(report()); self.http.failure = "lost_ack"
        self.assertEqual(self.s.cycle()["status"], "delivery_unknown")
        self.s.close(); self.s = PickupSync(self.root, self.cfg, self.http)
        self.http.failure = None
        self.assertEqual(self.s.cycle(receipt_only=True)["status"], "acknowledged")
        self.assertEqual((self.http.posts, self.http.reads), (1, 1))

    def test_failure_before_send_or_persist_absent_receipt_never_blind_retry(self):
        for failure in ("before_io", "before_persist"):
            with self.subTest(failure=failure):
                t = FakeHttp(); t.failure = failure
                s = PickupSync(self.root/failure, self.cfg, t)
                try:
                    s.prepare(report()); self.assertEqual(s.cycle()["status"], "delivery_unknown")
                    posts = t.posts; t.failure = None
                    for _ in range(5):
                        self.assertEqual(s.cycle()["status"], "delivery_unknown")
                    self.assertEqual(t.posts, posts)
                finally:
                    s.close()

    def test_old_partial_append_receipt_and_full_same_id_conflict(self):
        a = report()["events"][0]
        b = {"id": "b"*64, "at": (BASE+timedelta(seconds=1)).isoformat(), "size": "unknown"}
        document = report([a,b]); seq = self.s.prepare(document)
        with self.s.db:
            self.s.db.execute("UPDATE reports SET status='delivery_unknown' WHERE seq=?", (seq,))
        self.http.saved = receipt(report([a]))
        self.assertEqual(self.s.cycle()["status"], "delivery_unknown")
        self.http.saved = receipt(report([a,b], 20))
        self.assertEqual(self.s.cycle()["status"], "acknowledged")
        self.assertEqual(self.http.posts, 0)
        conflicting = receipt(report([dict(a, size="litro"), b], 20))
        with self.assertRaisesRegex(ValueError, "same_id_conflict"):
            matched(conflicting, document, 1)

    def test_append_full_receipt_permits_additional_events(self):
        extra = {"id": "b"*64, "at": (BASE+timedelta(seconds=1)).isoformat(), "size": "unknown"}
        self.assertTrue(matched(receipt(report(report()["events"]+[extra],20)), report(),1))
        bad = receipt(report()); bad["storeId"] = True
        with self.assertRaisesRegex(ValueError,"receipt_scope"):
            matched(bad,report(),1)

    def test_auth_401_403_hold_persists_restart_and_receipt_only(self):
        for code in ("http_401", "http_403"):
            with self.subTest(code=code):
                t = FakeHttp(); t.failure = code
                s = PickupSync(self.root/code, self.cfg, t)
                s.prepare(report()); self.assertEqual(s.cycle()["status"], "blocked")
                s.close(); s = PickupSync(self.root/code, self.cfg, t)
                try:
                    t.failure = None
                    self.assertEqual(s.cycle(receipt_only=True)["status"], "authorization_hold")
                    self.assertEqual(t.posts+t.reads, 0)
                finally:
                    s.close()

    def test_contract_wrong_and_identity_conflict_blocked(self):
        self.s.prepare(report()); self.http.failure="bad_contract"
        self.assertEqual(self.s.cycle()["status"],"blocked")
        self.http.failure=None
        self.assertEqual(self.s.cycle()["networkAttempted"],False)
        with self.assertRaisesRegex(ValueError,"same_id_evidence_conflict"):
            self.s.prepare(report([dict(report()["events"][0],size="unknown")]))

    def test_append_queue_does_not_overtake_unknown_dispatch(self):
        self.s.prepare(report()); self.http.failure="lost_ack"; self.s.cycle()
        extra = {"id":"b"*64,"at":(BASE+timedelta(seconds=1)).isoformat(),"size":"unknown"}
        self.s.prepare(report(report()["events"]+[extra],20))
        self.http.failure=None
        self.assertEqual(self.s.cycle()["status"],"acknowledged")
        self.assertEqual(self.http.posts,1)
        self.assertEqual(self.s.cycle()["status"],"acknowledged")
        self.assertEqual(self.http.posts,2)
        self.assertEqual(len(self.http.saved["events"]),2)
        self.s.close(); self.s=PickupSync(self.root,self.cfg,self.http)
        self.assertEqual(self.s.cycle()["status"],"idle")

    def test_regression_and_legacy_ack_migration(self):
        self.s.prepare(report())
        with self.assertRaisesRegex(ValueError,"regression"):
            self.s.prepare(report([],20))
        legacy=self.root/"legacy"; legacy.mkdir()
        (legacy/"ack.json").write_text(json.dumps(report()))
        (legacy/"authorization-hold.json").write_text('{"reason":"http_403"}')
        s=PickupSync(legacy,self.cfg,self.http)
        try:
            self.assertEqual(s.summary()[0]["status"],"legacy_acknowledged")
            self.assertEqual(s.cycle()["status"],"authorization_hold")
        finally:s.close()

    def test_receipt_only_pending_does_not_post(self):
        self.s.prepare(report())
        self.assertEqual(self.s.cycle(receipt_only=True)["status"],"pending_not_dispatched")
        self.assertEqual(self.http.posts+self.http.reads,0)

    def test_adapter_collect_and_utc_local_midnight(self):
        root=self.root/"observer"; observer=Observer(root,policy())
        try:
            for n,x in enumerate((.25,.25,.75,.75)):
                observer.process(frame(n,[obj(x=x)]))
            actual=collect(root,BASE+timedelta(seconds=1))
            self.assertEqual(len(actual["events"]),1)
            # 00:00 UTC is still the previous Mazatlan business date.
            at="2026-12-17T00:00:00+00:00"
            with observer.tracker.db:
                observer.tracker.db.execute("INSERT INTO pickups VALUES(?,?,?)",("b"*64,at,"unknown"))
            (root/"status.json").write_text(json.dumps({"status":"provisional_tracking","observed_at":at,"observed_pickups":2}))
            actual=collect(root,BASE+timedelta(hours=6,seconds=1))
            self.assertEqual(actual["businessDate"],"2026-12-16")
            self.assertEqual(len(actual["events"]),2)
        finally:observer.close()

    def test_prior_day_recovery_uses_real_last_event_timestamp(self):
        root=self.root/"observer";observer=Observer(root,policy())
        try:
            for n,x in enumerate((.25,.25,.75,.75)):
                observer.process(frame(n,[obj(x=x)]))
            at="2026-12-17T08:00:00+00:00"
            (root/"status.json").write_text(json.dumps({"status":"provisional_tracking","observed_at":at,"observed_pickups":0}))
            from datetime import datetime
            reports=collect_reports(root,datetime.fromisoformat(at)+timedelta(seconds=1))
            self.assertEqual([r["businessDate"] for r in reports],["2026-12-16","2026-12-17"])
            self.assertEqual(reports[0]["observedAt"],reports[0]["events"][-1]["at"])
            self.assertEqual([len(r["events"]) for r in reports],[1,0])
        finally:observer.close()

    def test_verified_durable_ack_repairs_source_outbox_without_send(self):
        root=self.root/"observer";observer=Observer(root,policy())
        try:
            for n,x in enumerate((.25,.25,.75,.75)):
                observer.process(frame(n,[obj(x=x)]))
            document=collect(root,BASE+timedelta(seconds=1));document["deviceId"]=DEVICE
            self.s.prepare(document);self.s.cycle()
            self.assertEqual(observer.tracker.db.execute("SELECT status FROM pickup_outbox").fetchone()[0],"pending")
            acknowledge_observer(root,self.s);acknowledge_observer(root,self.s)
            self.assertEqual(observer.tracker.db.execute("SELECT status FROM pickup_outbox").fetchone()[0],"acknowledged")
            self.assertEqual(self.http.posts,1)
        finally:observer.close()

    def test_cli_verify_no_native_http_or_key_io(self):
        cfg=dict(self.cfg,apiOrigin="https://ojaladarsh-m6piugsr.manus.space",machineCredentialFile="/does/not/exist")
        config=self.root/"private.json";config.write_text(json.dumps(cfg))
        root=self.root/"observer";observer=Observer(root,policy())
        try:observer.process(frame(0,[]))
        finally:observer.close()
        # observation old => honest not_ready, but no network/credential handling.
        with patch("sync_beelink_pickups.NativeHttp",side_effect=AssertionError("NETWORK FORBIDDEN")):
            self.assertEqual(main(["--observer",str(root),"--state",str(self.root/"state"),"--config",str(config),"--verify"]),1)
        self.assertFalse((self.root/"state").exists())


if __name__ == "__main__":
    unittest.main()
