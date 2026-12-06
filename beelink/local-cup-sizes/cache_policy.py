"""Version abstention caches without relabeling prior assessments.

Pure decisions and hashes: no I/O, model loading, decoding or approval operations.
"""
from dataclasses import dataclass
import hashlib
import json


PROTOCOL = "ojala_counter_abstention_cache_v1"


class CacheConflict(ValueError):
    """Preserve the cache and require inspection instead of overwriting it."""


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def digest(value):
    return hashlib.sha256(value).hexdigest()


def algorithm_fingerprint(counter_reference_source, bar_detector_source, size_classifier_source=None, *, protocol=PROTOCOL):
    """Hash implementation bytes and policy protocol, never paths or secrets."""
    if not isinstance(counter_reference_source, bytes) or not isinstance(bar_detector_source, bytes):
        raise ValueError("algorithm_sources_must_be_bytes")
    if not isinstance(protocol, str) or not protocol:
        raise ValueError("cache_protocol_required")
    sources = {
        "counter_reference.py": digest(counter_reference_source),
        "bar_detector.py": digest(bar_detector_source),
    }
    if size_classifier_source is not None:
        if not isinstance(size_classifier_source, bytes):
            raise ValueError("descriptor_source_must_be_bytes")
        sources["size_classifier.py"] = digest(size_classifier_source)
    return digest(canonical({
        "protocol": protocol,
        "sources": sources,
    }))


@dataclass(frozen=True)
class Decision:
    skip: bool
    reason: str


def cache_decision(saved, expected_key, algorithm):
    """Preserve positive/protected records; replay only unversioned/stale nulls."""
    if not isinstance(expected_key, str) or not expected_key:
        raise ValueError("cache_key_required")
    if not isinstance(algorithm, str) or len(algorithm) != 64 or any(c not in "0123456789abcdef" for c in algorithm):
        raise ValueError("algorithm_fingerprint_required")
    if saved is None:
        return Decision(False, "new_observation")
    if not isinstance(saved, dict):
        raise CacheConflict("invalid_cache_object")
    if saved.get("ownerSizeReview") or saved.get("sourceFalsePositive"):
        return Decision(True, "protected_observation")
    # Fail closed on unfamiliar formats. A changed image/model/mask/box is a
    # legitimately new identity, as in the original worker, not a code replay.
    if "assessment" not in saved:
        return Decision(True, "unrecognized_cache_preserved")
    if saved.get("key") != expected_key:
        return Decision(False, "observation_identity_changed")
    if saved["assessment"] is not None:
        return Decision(True, "existing_assessment_preserved")
    if saved.get("algorithmFingerprint") == algorithm:
        return Decision(True, "abstention_already_evaluated")
    return Decision(False, "abstention_algorithm_changed")
