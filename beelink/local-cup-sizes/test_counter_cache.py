"""Isolated fixtures only: no camera, production cache, network or credentials."""
import ast
import concurrent.futures
import hashlib
import importlib.util
import json
from pathlib import Path
import sqlite3
import stat
import sys
import tempfile
import threading
import types
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from cache_policy import PROTOCOL, CacheConflict, algorithm_fingerprint, cache_decision, canonical, digest
from cache_store import locked_cache, source_snapshot_unchanged

A = algorithm_fingerprint(b"reference-v1", b"detector-v1")
B = algorithm_fingerprint(b"reference-v2", b"detector-v1")


class PolicyTests(unittest.TestCase):
    def test_deterministic(self):
        self.assertEqual(A, algorithm_fingerprint(b"reference-v1", b"detector-v1"))

    def test_reference_change(self):
        self.assertNotEqual(A, B)

    def test_detector_change(self):
        self.assertNotEqual(A, algorithm_fingerprint(b"reference-v1", b"detector-v2"))

    def test_protocol_change(self):
        self.assertNotEqual(A, algorithm_fingerprint(b"reference-v1", b"detector-v1", protocol="next"))

    def test_descriptor_change(self):
        first = algorithm_fingerprint(b"reference-v1", b"detector-v1", b"descriptor-v1")
        second = algorithm_fingerprint(b"reference-v1", b"detector-v1", b"descriptor-v2")
        self.assertNotEqual(first, second)

    def test_no_paths_or_images_in_fingerprint(self):
        expected = digest(canonical({"protocol": PROTOCOL, "sources": {
            "counter_reference.py": digest(b"reference-v1"), "bar_detector.py": digest(b"detector-v1")}}))
        self.assertEqual(A, expected)

    def test_legacy_null_replays(self):
        self.assertFalse(cache_decision({"key": "same", "assessment": None}, "same", A).skip)

    def test_current_null_skips(self):
        self.assertTrue(cache_decision({"key": "same", "assessment": None, "algorithmFingerprint": A}, "same", A).skip)

    def test_new_algorithm_null_replays(self):
        self.assertFalse(cache_decision({"key": "same", "assessment": None, "algorithmFingerprint": A}, "same", B).skip)

    def test_new_identity_null_replays(self):
        self.assertFalse(cache_decision({"key": "old", "assessment": None, "algorithmFingerprint": A}, "new", A).skip)

    def test_any_existing_assessment_preserved_for_same_identity(self):
        for assessment in ({"size": "mediano"}, {}, False, 0, "unexpected"):
            with self.subTest(assessment=assessment):
                self.assertTrue(cache_decision({"key": "same", "assessment": assessment}, "same", B).skip)

    def test_existing_assessment_new_identity_is_eligible(self):
        self.assertFalse(cache_decision({"key": "old", "assessment": {"size": "mediano"}}, "new", B).skip)

    def test_human_review_stays_protected_for_new_identity(self):
        self.assertTrue(cache_decision({"key": "old", "assessment": None, "ownerSizeReview": {"size": "chico"}}, "new", B).skip)

    def test_owner_review_preserved(self):
        self.assertTrue(cache_decision({"key": "same", "assessment": None, "ownerSizeReview": {"size": "chico"}}, "same", A).skip)

    def test_false_positive_preserved(self):
        self.assertTrue(cache_decision({"key": "same", "assessment": None, "sourceFalsePositive": True}, "same", A).skip)

    def test_unfamiliar_cache_preserved(self):
        self.assertTrue(cache_decision({"key": "same", "other": "metadata"}, "same", A).skip)

    def test_invalid_fingerprint_rejected(self):
        with self.assertRaises(ValueError):
            cache_decision(None, "same", "")

    def test_sources_must_be_bytes(self):
        with self.assertRaises(ValueError):
            algorithm_fingerprint("reference", b"detector")

    def test_policy_has_no_io_imports(self):
        tree = ast.parse((HERE / "cache_policy.py").read_text())
        imports = [n.module for n in ast.walk(tree) if isinstance(n, ast.ImportFrom)]
        imports += [a.name for n in ast.walk(tree) if isinstance(n, ast.Import) for a in n.names]
        self.assertEqual(set(imports), {"dataclasses", "hashlib", "json"})


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.path = self.root / "observation.json"
        self.original = b'{ "key": "identity", "assessment": null, "diagnostics": {"kept":true} }\n'
        self.path.write_bytes(self.original)

    def result(self, assessment=None):
        return {"key": "identity", "assessment": assessment, "sourceEventId": "fixture-only"}

    def test_backup_exact_before_commit_and_no_repeat(self):
        with locked_cache(self.path, "identity", A) as session:
            self.assertTrue(session.prepare_update())
            backups = list((self.root / "cache-history").glob("*.backup.json"))
            self.assertEqual(len(backups), 1)
            self.assertEqual(backups[0].read_bytes(), self.original)
            self.assertEqual(self.path.read_bytes(), self.original)
            session.commit(self.result())
        saved = json.loads(self.path.read_bytes())
        self.assertEqual(saved["key"], "identity")
        self.assertEqual(saved["algorithmFingerprint"], A)
        self.assertEqual(saved["previousCacheSha256"], digest(self.original))
        with locked_cache(self.path, "identity", A) as session:
            self.assertTrue(session.skip)
            self.assertFalse(session.prepare_update())

    def test_two_completed_algorithm_updates_keep_both_backups(self):
        for algorithm in (A, B):
            with locked_cache(self.path, "identity", algorithm) as session:
                self.assertTrue(session.prepare_update())
                session.commit(self.result())
        self.assertFalse(list((self.root / "cache-history").glob("*.attempt.json")))
        self.assertEqual(len(list((self.root / "cache-history").glob("*.backup.json"))), 2)

    def test_crashed_local_inference_can_retry_and_then_stays_completed(self):
        with self.assertRaisesRegex(RuntimeError, "fixture failure"):
            with locked_cache(self.path, "identity", A) as session:
                self.assertTrue(session.prepare_update())
                raise RuntimeError("fixture failure")
        self.assertEqual(self.path.read_bytes(), self.original)
        with locked_cache(self.path, "identity", A) as session:
            self.assertTrue(session.prepare_update())
            session.commit(self.result())
        with locked_cache(self.path, "identity", A) as session:
            self.assertTrue(session.skip)

    def test_existing_result_never_relabelled(self):
        self.path.write_bytes(canonical(self.result({"size": "mediano", "approved": True})))
        before = self.path.read_bytes()
        with locked_cache(self.path, "identity", B) as session:
            self.assertTrue(session.skip)
            self.assertFalse(session.prepare_update())
        self.assertEqual(self.path.read_bytes(), before)
        self.assertFalse((self.root / "cache-history").exists())

    def test_new_identity_reclassifies_existing_ai_result_with_exact_backup(self):
        old = canonical(self.result({"size": "mediano"}))
        self.path.write_bytes(old)
        with locked_cache(self.path, "new-identity", B) as session:
            self.assertFalse(session.skip)
            self.assertTrue(session.prepare_update())
            session.commit({"key": "new-identity", "assessment": None})
        self.assertEqual(json.loads(self.path.read_bytes())["key"], "new-identity")
        self.assertEqual(next((self.root / "cache-history").glob("*.backup.json")).read_bytes(), old)

    def test_external_change_during_inference_preserved(self):
        external = canonical(self.result({"size": "chico", "reviewer": "fixture-owner"}))
        with locked_cache(self.path, "identity", A) as session:
            self.assertTrue(session.prepare_update())
            self.path.write_bytes(external)
            with self.assertRaisesRegex(CacheConflict, "cache_changed_before_commit"):
                session.commit(self.result())
        self.assertEqual(self.path.read_bytes(), external)
        self.assertEqual(next((self.root / "cache-history").glob("*.backup.json")).read_bytes(), self.original)

    def test_external_change_before_claim_preserved(self):
        with locked_cache(self.path, "identity", A) as session:
            self.path.write_bytes(b'{"assessment":{"size":"litro"}}')
            with self.assertRaisesRegex(CacheConflict, "before_attempt"):
                session.prepare_update()

    def test_backup_failure_stops_without_claim_or_overwrite(self):
        with locked_cache(self.path, "identity", A) as session:
            with mock.patch("cache_store._immutable_file", side_effect=OSError("fixture disk full")):
                with self.assertRaises(OSError):
                    session.prepare_update()
        self.assertEqual(self.path.read_bytes(), self.original)
        self.assertFalse(list((self.root / "cache-history").glob("*.attempt.json")))

    def test_fsync_failure_preserves_original(self):
        with locked_cache(self.path, "identity", A) as session:
            self.assertTrue(session.prepare_update())
            with mock.patch("cache_store.os.fsync", side_effect=OSError("fixture fsync failure")):
                with self.assertRaises(OSError):
                    session.commit(self.result())
        self.assertEqual(self.path.read_bytes(), self.original)

    def test_history_collision_is_not_overwritten(self):
        history = self.root / "cache-history"
        history.mkdir()
        backup = history / (self.path.name + "." + digest(self.original) + ".backup.json")
        backup.write_bytes(b"wrong-history")
        with locked_cache(self.path, "identity", A) as session:
            with self.assertRaisesRegex(CacheConflict, "history_collision"):
                session.prepare_update()
        self.assertEqual(backup.read_bytes(), b"wrong-history")
        self.assertEqual(self.path.read_bytes(), self.original)

    def test_symlink_cache_rejected(self):
        link = self.root / "link.json"
        link.symlink_to(self.path)
        with self.assertRaises(OSError):
            with locked_cache(link, "identity", A):
                self.fail("symlink accepted")

    def test_symlink_history_rejected(self):
        elsewhere = self.root / "elsewhere"
        elsewhere.mkdir()
        (self.root / "cache-history").symlink_to(elsewhere, target_is_directory=True)
        with locked_cache(self.path, "identity", A) as session:
            with self.assertRaises(CacheConflict):
                session.prepare_update()
        self.assertEqual(list(elsewhere.iterdir()), [])

    def test_malformed_cache_not_replaced(self):
        for contents in (b"null", b"[1]", b"not-json"):
            self.path.write_bytes(contents)
            with self.assertRaises(ValueError):
                with locked_cache(self.path, "identity", A):
                    self.fail("malformed cache accepted")
            self.assertEqual(self.path.read_bytes(), contents)

    def test_secure_permissions(self):
        with locked_cache(self.path, "identity", A) as session:
            session.prepare_update()
            session.commit(self.result())
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE((self.root / "cache-history").stat().st_mode), 0o700)
        for p in (self.root / "cache-history").iterdir():
            self.assertEqual(stat.S_IMODE(p.stat().st_mode), 0o600)

    def test_new_cache_creation(self):
        new = self.root / "new.json"
        with locked_cache(new, "identity", A) as session:
            self.assertTrue(session.prepare_update())
            session.commit(self.result())
        self.assertEqual(json.loads(new.read_bytes())["algorithmFingerprint"], A)

    def test_result_identity_change_rejected(self):
        with locked_cache(self.path, "identity", A) as session:
            session.prepare_update()
            with self.assertRaises(CacheConflict):
                session.commit({"key": "other", "assessment": None})
        self.assertEqual(self.path.read_bytes(), self.original)

    def test_commit_requires_claim_and_only_once(self):
        with locked_cache(self.path, "identity", A) as session:
            with self.assertRaises(CacheConflict):
                session.commit(self.result())
            session.prepare_update()
            session.commit(self.result())
            with self.assertRaises(CacheConflict):
                session.commit(self.result())

    def test_parallel_workers_only_one_inference(self):
        start = threading.Barrier(2)
        inferred = []
        def worker():
            start.wait(timeout=5)
            with locked_cache(self.path, "identity", A) as session:
                if not session.skip and session.prepare_update():
                    inferred.append(1)
                    session.commit(self.result())
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(worker) for _ in range(2)]
            for future in futures:
                future.result(timeout=5)
        self.assertEqual(len(inferred), 1)

    def test_fresh_sqlite_reader_sees_review_hidden_by_existing_wal_snapshot(self):
        ledger = self.root / "source.sqlite3"
        writer = sqlite3.connect(ledger)
        self.addCleanup(writer.close)
        writer.execute("PRAGMA journal_mode=WAL")
        writer.execute("create table observations(id text primary key,payload text)")
        writer.executemany("insert into observations values(?,?)", [("a", "original"), ("b", "other")])
        writer.commit()
        reader = sqlite3.connect(ledger.as_uri() + "?mode=ro", uri=True)
        self.addCleanup(reader.close)
        cursor = reader.execute("select id,payload from observations order by id")
        self.assertEqual(cursor.fetchone(), ("a", "original"))
        self.assertTrue(source_snapshot_unchanged(ledger, "a", "original"))
        writer.execute("update observations set payload=? where id='a'", ('{"ownerSizeReview":{"size":"chico"}}',))
        writer.commit()
        self.assertEqual(reader.execute("select payload from observations where id='a'").fetchone(), ("original",))
        self.assertFalse(source_snapshot_unchanged(ledger, "a", "original"))
        cursor.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
