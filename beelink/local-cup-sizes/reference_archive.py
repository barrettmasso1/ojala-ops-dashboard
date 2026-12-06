"""Local immutable source-frame archive for future size calibrations.

No inference, network, credential access or regeneration of missing originals.
The caller supplies the original bytes and the existing descriptor function.
Only references verified against those bytes can be published. Images must
remain in a private local directory outside any Git worktree.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import tempfile

SCHEMA = "ojala_counter_reference_archive_v1"
RECOVERY_SCHEMA = "ojala_counter_reference_recovery_subset_v1"
PUBLISHABLE_PROTOCOL = "ojala_counter_references_v1"
RESERVE_BYTES = 8 * 1024**3
MAX_IMAGE_BYTES = 8 * 1024**2
MAX_MODEL_BYTES = 2 * 1024**2
SIZES = frozenset(("chico", "mediano", "pint", "litro"))


class ArchiveError(ValueError):
    pass


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def _hash(value):
    return isinstance(value, str) and re.fullmatch(r"[a-f0-9]{64}", value) is not None


def _path(path):
    path = Path(path)
    if not path.is_absolute() or ".." in path.parts:
        raise ArchiveError("absolute_archive_path_required")
    if any(p.is_symlink() for p in (path, *path.parents)):
        raise ArchiveError("symlink_path_rejected")
    return path


def _private_directory(path):
    path = _path(path)
    if any((p/".git").exists() for p in (path, *path.parents)):
        raise ArchiveError("raw_frames_must_not_enter_git")
    path.mkdir(parents=True, mode=0o700, exist_ok=True)
    info = path.stat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ArchiveError("private_archive_directory_required")
    return path


def _read_private(path, limit):
    path = _path(path)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError as exc:
        raise ArchiveError("archive_file_unreadable") from None
    with os.fdopen(fd, "rb") as handle:
        info = os.fstat(handle.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_mode & 0o077 or info.st_size > limit):
            raise ArchiveError("archive_file_unsafe")
        raw = handle.read(limit+1)
    if len(raw) > limit:
        raise ArchiveError("archive_file_too_large")
    return raw


def _fsync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _write_once(path, raw):
    """Durable create-if-absent; existing contents are never replaced.

    Staging links are deliberately retained. The existing external-storage
    guard scans concurrently and rejects unexpected disappearing paths; this
    archiver must not alter that guard's allowlist. Staging uses hard links, so
    its data blocks are shared, while capacity checks conservatively count twice.
    """
    path = _path(path)
    _private_directory(path.parent)
    if path.exists() or path.is_symlink():
        if _read_private(path, len(raw)) != raw:
            raise ArchiveError("immutable_archive_conflict")
        return
    staging = _private_directory(path.parent/".staging")
    fd, pending = tempfile.mkstemp(prefix="archive-", dir=staging)
    pending = Path(pending)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(raw)
            handle.flush()
            os.fsync(handle.fileno())
            os.fchmod(handle.fileno(), 0o400)
        try:
            os.link(pending, path, follow_symlinks=False)
        except FileExistsError:
            if _read_private(path, len(raw)) != raw:
                raise ArchiveError("immutable_archive_conflict") from None
        _fsync_directory(path.parent)
    finally:
        # Never unlink a path while verify_emergency may be enumerating it.
        # An interrupted staging file is retained, but is never used as final.
        _fsync_directory(staging)


def _metadata(value):
    """Whitelist non-secret source provenance; never archive configs/URLs."""
    if value is None:
        return None
    allowed = {"recordingSegment", "offsetSeconds", "sourceResolution", "frameResolution"}
    if not isinstance(value, dict) or set(value)-allowed:
        raise ArchiveError("unsupported_source_provenance")
    clean = json.loads(canonical(value))
    segment = clean.get("recordingSegment")
    if segment is not None and (not isinstance(segment, str) or not segment
            or len(segment) > 512 or segment.startswith("/") or ".." in Path(segment).parts
            or ":" in segment or "?" in segment or "@" in segment):
        raise ArchiveError("invalid_recording_provenance")
    for key in ("sourceResolution", "frameResolution"):
        if key in clean and (not isinstance(clean[key], list) or len(clean[key]) != 2
                or any(type(n) is not int or not 1 <= n <= 16384 for n in clean[key])):
            raise ArchiveError("invalid_recording_provenance")
    if "offsetSeconds" in clean and (type(clean["offsetSeconds"]) not in (int, float)
                                    or not 0 <= clean["offsetSeconds"] <= 86400):
        raise ArchiveError("invalid_recording_provenance")
    return clean


def archive_reference_model(model, original_frames, archive_root, *, feature_extractor,
                            storage_guard, provenance=None):
    """Verify every reference and archive RAWs/model/manifest before publication.

    original_frames maps SHA-256 to original bytes, never regenerated images.
    feature_extractor is the SAME existing descriptor(raw, box, image_sha).
    No fallback to thumbnails, embedded features or re-encoded frames exists.
    The manifest is separate: the model, its hashes and owner labels are intact.
    """
    if (not isinstance(model, dict) or not isinstance(original_frames, dict)
            or not callable(storage_guard)):
        raise ArchiveError("invalid_reference_archive_input")
    references = model.get("references")
    if not isinstance(references, list) or not 1 <= len(references) <= 100:
        raise ArchiveError("references_required")
    model_raw = canonical(model)
    if len(model_raw) > MAX_MODEL_BYTES:
        raise ArchiveError("model_too_large")
    model_sha = digest(model_raw)
    verified, manifest_refs = {}, []
    for index, reference in enumerate(references):
        if not isinstance(reference, dict) or reference.get("size") not in SIZES:
            raise ArchiveError("invalid_reference_label")
        feature = reference.get("feature")
        if not isinstance(feature, dict) or not _hash(feature.get("imageSha256")):
            raise ArchiveError("reference_image_hash_required")
        image_sha = feature["imageSha256"]
        raw = original_frames.get(image_sha)
        if not isinstance(raw, bytes) or not raw:
            raise ArchiveError("original_reference_bytes_missing")
        if len(raw) > MAX_IMAGE_BYTES or digest(raw) != image_sha:
            raise ArchiveError("original_reference_hash_mismatch")
        if not raw.startswith(b"\xff\xd8") or not raw.endswith(b"\xff\xd9"):
            raise ArchiveError("original_reference_not_jpeg")
        try:
            observed = feature_extractor(raw, feature["box"], image_sha)
        except (ValueError, KeyError, TypeError):
            raise ArchiveError("original_reference_descriptor_invalid") from None
        if canonical(observed) != canonical(feature) or not _hash(feature.get("cropSha256")):
            raise ArchiveError("original_reference_descriptor_mismatch")
        verified[image_sha] = raw
        item = {"index": index, "size": reference["size"], "imageSha256": image_sha,
                "relativePath": "originals/"+image_sha+".jpg",
                "bytes": len(raw), "cropSha256": feature["cropSha256"],
                "box": feature["box"], "width": feature["width"], "height": feature["height"]}
        origin = _metadata((provenance or {}).get(image_sha))
        if origin is not None:
            item["source"] = origin
        manifest_refs.append(item)
    manifest = {"protocol": SCHEMA, "modelSha256": model_sha,
                "modelRelativePath": "models/"+model_sha+".json",
                "distinctOriginalFrames": len(verified), "references": manifest_refs,
                "ownerLabelsUnmodified": True, "originalBytesUnmodified": True,
                "productionCountsChanged": False}
    if model.get("protocol") == RECOVERY_SCHEMA:
        manifest.update(purpose="recovery_only_not_a_complete_calibration", productionEligible=False,
                        originalModelSha256=model["originalModelSha256"],
                        originalReferenceCount=model["originalReferenceCount"],
                        recoveredReferenceCount=len(references),
                        missingOriginalHashes=model["missingOriginalHashes"])
    manifest_raw = canonical(manifest)
    root = _path(archive_root)
    needed = 2*(sum(map(len, verified.values())) + len(model_raw)+len(manifest_raw))+1024**2
    # The installation supplies the EXISTING UUID/quota/reserve guard. No
    # defaults, fallback storage or weakening of that guard is permitted.
    storage_guard(root, needed)
    root = _private_directory(root)
    if shutil.disk_usage(root).free - needed < RESERVE_BYTES:
        raise ArchiveError("eight_gib_reserve_required")
    for image_sha, raw in verified.items():
        _write_once(root/"originals"/(image_sha+".jpg"), raw)
    _write_once(root/"models"/(model_sha+".json"), model_raw)
    _write_once(root/"manifests"/(model_sha+".json"), manifest_raw)
    return {"protocol": SCHEMA, "modelSha256": model_sha,
            "manifestSha256": digest(manifest_raw), "distinctOriginalFrames": len(verified),
            "referenceCount": len(references), "rawFramesPrivate": True}


def archive_recovered_subset(original_model, original_frames, archive_root, *,
                              feature_extractor, storage_guard, provenance=None):
    """Preserve verified surviving RAWs without pretending calibration is complete.

    Keeps the complete original model as context, unmodified. The outer recovery
    document contains only references whose original bytes are supplied, names
    every missing original hash and is rejected by publish_verified_model.
    """
    if (not isinstance(original_model, dict) or not isinstance(original_frames, dict)
            or not isinstance(original_model.get("references"), list)):
        raise ArchiveError("invalid_recovery_source_model")
    refs = original_model["references"]
    hashes = []
    for ref in refs:
        image_sha = ref.get("feature", {}).get("imageSha256") if isinstance(ref, dict) else None
        if not _hash(image_sha):
            raise ArchiveError("reference_image_hash_required")
        hashes.append(image_sha)
    missing = sorted(set(hashes)-set(original_frames))
    recovered = [r for r, h in zip(refs, hashes) if h in original_frames]
    if not missing or not recovered:
        raise ArchiveError("partial_recovery_requires_survivors_and_missing_originals")
    recovery = {"protocol": RECOVERY_SCHEMA, "productionEligible": False,
                "modelReplacementAllowed": False, "originalModel": original_model,
                "originalModelSha256": digest(canonical(original_model)),
                "originalReferenceCount": len(refs), "references": recovered,
                "missingOriginalHashes": missing}
    receipt = archive_reference_model(recovery, original_frames, archive_root,
        feature_extractor=feature_extractor, storage_guard=storage_guard, provenance=provenance)
    return dict(receipt, purpose="recovery_only_not_a_complete_calibration",
                productionEligible=False, originalModelSha256=recovery["originalModelSha256"],
                originalReferenceCount=len(refs), recoveredReferenceCount=len(recovered),
                missingOriginalHashes=missing)


def archived_original(archive_root, image_sha):
    if not _hash(image_sha):
        raise ArchiveError("invalid_original_hash")
    raw = _read_private(Path(archive_root)/"originals"/(image_sha+".jpg"), MAX_IMAGE_BYTES)
    if digest(raw) != image_sha:
        raise ArchiveError("archived_original_hash_mismatch")
    return raw


def publish_verified_model(model, output, archive_root, receipt, *, storage_guard):
    """Only publish an archived model to a NEW path (or verify identical bytes).

    Changing an existing model requires a separately reviewed installation.
    This function deliberately has no overwrite/force option.
    """
    if not isinstance(model, dict) or model.get("protocol") != PUBLISHABLE_PROTOCOL:
        raise ArchiveError("non_production_archive_cannot_be_published")
    model_raw = canonical(model)
    model_sha = digest(model_raw)
    if not isinstance(receipt, dict) or receipt.get("modelSha256") != model_sha:
        raise ArchiveError("archive_receipt_mismatch")
    root = _path(archive_root)
    if not callable(storage_guard):
        raise ArchiveError("existing_storage_guard_required")
    storage_guard(root, 2*len(model_raw)+1024**2)
    saved_model = _read_private(root/"models"/(model_sha+".json"), MAX_MODEL_BYTES)
    saved_manifest = _read_private(root/"manifests"/(model_sha+".json"), MAX_MODEL_BYTES)
    if saved_model != model_raw or digest(saved_manifest) != receipt.get("manifestSha256"):
        raise ArchiveError("archive_manifest_mismatch")
    manifest = json.loads(saved_manifest)
    if manifest.get("protocol") != SCHEMA or manifest.get("modelSha256") != model_sha:
        raise ArchiveError("archive_manifest_mismatch")
    for ref in manifest["references"]:
        archived_original(root, ref["imageSha256"])
    output = _path(output)
    if output.exists() and _read_private(output, MAX_MODEL_BYTES) != model_raw:
        raise ArchiveError("existing_model_would_change")
    _write_once(output, model_raw)
    return {"status": "archived_model_published_or_verified", "modelSha256": model_sha,
            "existingModelReplaced": False, "productionRecordsChanged": False}
