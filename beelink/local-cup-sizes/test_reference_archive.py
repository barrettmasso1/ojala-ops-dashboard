"""File-integrity fixtures; does not train/activate any calibration."""
import json
import os
from pathlib import Path
import tempfile
import types
import unittest
from unittest.mock import patch

from reference_archive import (ArchiveError, RESERVE_BYTES, archive_reference_model,
    archive_recovered_subset, archived_original, canonical, digest, publish_verified_model)


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)/"archive"
        self.raw = b"\xff\xd8fixture-original\xff\xd9"
        self.sha = digest(self.raw)
        self.feature = {"imageSha256": self.sha, "cropSha256": digest(b"original-pixels"),
                        "box": [.1, .2, .3, .4], "width": 640, "height": 480,
                        "hog": [.1, .2], "colors": [.3, .4]}
        self.model = {"protocol": "ojala_counter_references_v1", "references": [{"size": "chico", "feature": self.feature}]}
        self.free = patch("reference_archive.shutil.disk_usage", return_value=types.SimpleNamespace(free=RESERVE_BYTES+1024**3))
        self.free.start(); self.addCleanup(self.free.stop)

    def guard(self, root, needed):
        self.assertEqual(root, self.root)
        self.assertGreater(needed, 0)

    def descriptor(self, raw, box, sha):
        self.assertEqual(raw, self.raw); self.assertEqual(sha, self.sha)
        self.assertEqual(box, self.feature["box"])
        return json.loads(json.dumps(self.feature))

    def archive(self, **kwargs):
        args = dict(model=self.model, original_frames={self.sha: self.raw},
                    archive_root=self.root, feature_extractor=self.descriptor,
                    storage_guard=self.guard)
        args.update(kwargs)
        return archive_reference_model(**args)

    def test_original_raw_model_and_manifest_preserved_without_mutation(self):
        before = canonical(self.model)
        receipt = self.archive()
        self.assertEqual(archived_original(self.root, self.sha), self.raw)
        self.assertEqual(canonical(self.model), before)
        manifest = json.loads((self.root/"manifests"/(receipt["modelSha256"]+".json")).read_bytes())
        self.assertEqual(manifest["references"][0]["cropSha256"], self.feature["cropSha256"])
        self.assertEqual(manifest["distinctOriginalFrames"], 1)
        self.assertEqual((self.root/"originals"/(self.sha+".jpg")).stat().st_mode & 0o777, 0o400)

    def test_idempotence_does_not_rewrite_originals_or_manifest(self):
        first = self.archive()
        times = {p: p.stat().st_mtime_ns for p in self.root.rglob("*") if p.is_file()}
        self.assertEqual(first, self.archive())
        self.assertEqual(times, {p: p.stat().st_mtime_ns for p in times})

    def test_missing_original_blocks_before_any_archive_creation(self):
        with self.assertRaisesRegex(ArchiveError, "original_reference_bytes_missing"):
            self.archive(original_frames={})
        self.assertFalse(self.root.exists())

    def test_hash_mismatch_blocks(self):
        with self.assertRaisesRegex(ArchiveError, "original_reference_hash_mismatch"):
            self.archive(original_frames={self.sha: self.raw+b"changed"})
        self.assertFalse(self.root.exists())

    def test_descriptor_mismatch_blocks(self):
        bad = dict(self.feature, hog=[.9, .9])
        with self.assertRaisesRegex(ArchiveError, "original_reference_descriptor_mismatch"):
            self.archive(feature_extractor=lambda *_: bad)
        self.assertFalse(self.root.exists())

    def test_descriptor_error_is_sanitized(self):
        def bad(*_):
            raise ValueError("secret-path-and-token")
        with self.assertRaisesRegex(ArchiveError, "^original_reference_descriptor_invalid$"):
            self.archive(feature_extractor=bad)

    def test_unrelated_frames_are_not_saved(self):
        self.archive(original_frames={self.sha: self.raw, digest(b"unused"): b"unused"})
        self.assertEqual(len(list((self.root/"originals").glob("*.jpg"))), 1)

    def test_repeated_reference_uses_one_original(self):
        model = dict(self.model, references=[self.model["references"][0], self.model["references"][0]])
        receipt = self.archive(model=model)
        self.assertEqual(receipt["referenceCount"], 2)
        self.assertEqual(receipt["distinctOriginalFrames"], 1)

    def test_archive_inside_git_is_forbidden(self):
        (Path(self.temporary.name)/".git").write_text("fixture-worktree")
        with self.assertRaisesRegex(ArchiveError, "raw_frames_must_not_enter_git"):
            self.archive()

    def test_public_archive_directory_is_rejected(self):
        self.root.mkdir(mode=0o755)
        # The service uses umask0077; make this deliberately unsafe fixture
        # explicit instead of depending on the test process's default umask.
        self.root.chmod(0o755)
        with self.assertRaisesRegex(ArchiveError, "private_archive_directory_required"):
            self.archive()

    def test_symlink_archive_is_rejected(self):
        other = Path(self.temporary.name)/"other"; other.mkdir(mode=0o700)
        self.root.symlink_to(other, target_is_directory=True)
        with self.assertRaisesRegex(ArchiveError, "symlink_path_rejected"):
            self.archive()

    def test_eight_gib_reserve_not_lowered(self):
        with patch("reference_archive.shutil.disk_usage", return_value=types.SimpleNamespace(free=RESERVE_BYTES)):
            with self.assertRaisesRegex(ArchiveError, "eight_gib_reserve_required"):
                self.archive()
        self.assertFalse((self.root/"originals").exists())

    def test_archive_conflict_not_overwritten(self):
        self.archive()
        path = self.root/"originals"/(self.sha+".jpg")
        path.chmod(0o600); path.write_bytes(b"tampered")
        with self.assertRaisesRegex(ArchiveError, "immutable_archive_conflict"):
            self.archive()
        self.assertEqual(path.read_bytes(), b"tampered")

    def test_publish_verifies_archive_and_exact_model(self):
        receipt = self.archive()
        output = Path(self.temporary.name)/"published"/"model.json"
        result = publish_verified_model(self.model, output, self.root, receipt, storage_guard=self.guard)
        self.assertFalse(result["existingModelReplaced"])
        self.assertEqual(output.read_bytes(), canonical(self.model))
        before = output.stat().st_mtime_ns
        publish_verified_model(self.model, output, self.root, receipt, storage_guard=self.guard)
        self.assertEqual(output.stat().st_mtime_ns, before)

    def test_different_existing_model_is_never_replaced(self):
        receipt = self.archive()
        parent = Path(self.temporary.name)/"published"; parent.mkdir(mode=0o700)
        output = parent/"model.json"; output.write_bytes(b"original-model"); output.chmod(0o600)
        with self.assertRaisesRegex(ArchiveError, "existing_model_would_change"):
            publish_verified_model(self.model, output, self.root, receipt, storage_guard=self.guard)
        self.assertEqual(output.read_bytes(), b"original-model")

    def test_tampered_original_prevents_publication(self):
        receipt = self.archive()
        path = self.root/"originals"/(self.sha+".jpg")
        path.chmod(0o600); path.write_bytes(b"tampered")
        output = Path(self.temporary.name)/"published"/"model.json"
        with self.assertRaisesRegex(ArchiveError, "archived_original_hash_mismatch"):
            publish_verified_model(self.model, output, self.root, receipt, storage_guard=self.guard)
        self.assertFalse(output.exists())

    def test_provenance_preserves_scaling_and_recording_offset(self):
        origin = dict(recordingSegment="2026-11-30/clip.mp4", offsetSeconds=.4,
                      sourceResolution=[1280, 720], frameResolution=[2304, 1296])
        receipt = self.archive(provenance={self.sha: origin})
        manifest = json.loads((self.root/"manifests"/(receipt["modelSha256"]+".json")).read_bytes())
        self.assertEqual(manifest["references"][0]["source"], origin)

    def test_secret_or_absolute_provenance_rejected(self):
        for origin in ({"url": "rtsp://credential"}, {"recordingSegment": "/private/file"},
                       {"recordingSegment": "../escape"}):
            with self.assertRaises(ArchiveError):
                self.archive(provenance={self.sha: origin})

    def test_changed_model_cannot_reuse_receipt(self):
        receipt = self.archive()
        model = dict(self.model, newField=True)
        with self.assertRaisesRegex(ArchiveError, "archive_receipt_mismatch"):
            publish_verified_model(model, Path(self.temporary.name)/"model.json", self.root, receipt, storage_guard=self.guard)

    def test_existing_uuid_guard_failure_stops_before_writes(self):
        def fail(*_):
            raise ValueError("external_filesystem_identity_mismatch")
        with self.assertRaisesRegex(ValueError, "external_filesystem_identity_mismatch"):
            self.archive(storage_guard=fail)
        self.assertFalse(self.root.exists())

    def test_staging_paths_retained_for_existing_concurrent_storage_guard(self):
        self.archive()
        original = self.root/"originals"/(self.sha+".jpg")
        staging = list((self.root/"originals"/".staging").iterdir())
        self.assertEqual(len(staging), 1)
        self.assertEqual(staging[0].stat().st_ino, original.stat().st_ino)

    def test_partial_recovery_records_missing_and_is_never_publishable(self):
        missing = digest(b"missing-original")
        model = dict(self.model, references=self.model["references"]+[
            dict(size="mediano", feature=dict(self.feature, imageSha256=missing))])
        before = canonical(model)
        receipt = archive_recovered_subset(model, {self.sha: self.raw}, self.root,
            feature_extractor=self.descriptor, storage_guard=self.guard)
        self.assertEqual(canonical(model), before)
        self.assertFalse(receipt["productionEligible"])
        self.assertEqual(receipt["recoveredReferenceCount"], 1)
        self.assertEqual(receipt["originalReferenceCount"], 2)
        self.assertEqual(receipt["missingOriginalHashes"], [missing])
        document = json.loads((self.root/"models"/(receipt["modelSha256"]+".json")).read_bytes())
        self.assertEqual(document["originalModel"], model)
        with self.assertRaisesRegex(ArchiveError, "non_production_archive_cannot_be_published"):
            publish_verified_model(document, Path(self.temporary.name)/"should-not-exist.json",
                                   self.root, receipt, storage_guard=self.guard)
        self.assertFalse((Path(self.temporary.name)/"should-not-exist.json").exists())

    def test_partial_archive_does_not_call_complete_when_all_raws_available(self):
        with self.assertRaisesRegex(ArchiveError, "partial_recovery_requires"):
            archive_recovered_subset(self.model, {self.sha: self.raw}, self.root,
                feature_extractor=self.descriptor, storage_guard=self.guard)
        self.assertFalse(self.root.exists())


if __name__ == "__main__":
    unittest.main()
