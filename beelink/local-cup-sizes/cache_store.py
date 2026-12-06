"""Durable, bounded local-cache updates; never updates the source ledger."""
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import stat
import tempfile

from cache_policy import PROTOCOL, CacheConflict, cache_decision, canonical, digest

MAX_CACHE_BYTES = 8 * 1024 * 1024


def _read_regular(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_CACHE_BYTES:
            raise CacheConflict("unsafe_cache_file")
        data = stream.read(MAX_CACHE_BYTES + 1)
        if len(data) > MAX_CACHE_BYTES:
            raise CacheConflict("cache_too_large")
        return data


def _fsync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _history_dir(path):
    try:
        path.mkdir(mode=0o700)
        _fsync_dir(path.parent)
    except FileExistsError:
        pass
    if not stat.S_ISDIR(path.lstat().st_mode):
        raise CacheConflict("unsafe_cache_history_directory")


def _immutable_file(path, data):
    """Create and sync an append-only record; refuse collisions/partial files."""
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)
    except FileExistsError:
        if _read_regular(path) != data:
            raise CacheConflict("cache_history_collision")
        # A previous interrupted attempt may have created bytes but failed at
        # fsync. Re-establish durability before trusting an existing backup.
        fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        _fsync_dir(path.parent)
        return False
    with os.fdopen(fd, "wb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    _fsync_dir(path.parent)
    return True


class CacheSession:
    def __init__(self, path, expected_key, algorithm):
        self.path = path
        self.key = expected_key
        self.algorithm = algorithm
        self.original = _read_regular(path)
        self.saved = None if self.original is None else json.loads(self.original)
        if self.original is not None and self.saved is None:
            raise CacheConflict("invalid_null_cache_document")
        self.decision = cache_decision(self.saved, expected_key, algorithm)
        self.prepared = False
        self.committed = False
        self.backup_sha256 = None

    @property
    def skip(self):
        return self.decision.skip

    def prepare_update(self):
        """Back up before inference; failures may retry the local computation.

        Only a completed result, including a completed abstention, stores the
        algorithm fingerprint. A crash cannot permanently freeze an observation.
        """
        if self.skip:
            return False
        if self.prepared or self.committed:
            raise CacheConflict("cache_update_already_prepared")
        if _read_regular(self.path) != self.original:
            raise CacheConflict("cache_changed_before_attempt")
        history = self.path.parent / "cache-history"
        _history_dir(history)
        if self.original is not None:
            self.backup_sha256 = digest(self.original)
            _immutable_file(history / (self.path.name + "." + self.backup_sha256 + ".backup.json"), self.original)
        self.prepared = True
        return True

    def commit(self, result):
        if not self.prepared or self.committed:
            raise CacheConflict("cache_update_not_committable")
        if not isinstance(result, dict) or result.get("key") != self.key or "assessment" not in result:
            raise CacheConflict("invalid_cache_result")
        if "algorithmFingerprint" in result and result["algorithmFingerprint"] != self.algorithm:
            raise CacheConflict("result_algorithm_mismatch")
        value = dict(result, algorithmFingerprint=self.algorithm, cacheProtocol=PROTOCOL)
        if self.backup_sha256 is not None:
            value["previousCacheSha256"] = self.backup_sha256
        data = canonical(value)
        if len(data) > MAX_CACHE_BYTES:
            raise CacheConflict("cache_result_too_large")
        fd, temp_name = tempfile.mkstemp(prefix="." + self.path.name + ".", suffix=".tmp", dir=self.path.parent)
        temp = Path(temp_name)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            if _read_regular(self.path) != self.original:
                raise CacheConflict("cache_changed_before_commit")
            os.replace(temp, self.path)
            _fsync_dir(self.path.parent)
            self.committed = True
        finally:
            if temp.exists():
                temp.unlink()  # Only this attempt's unpublished temporary file.


@contextmanager
def locked_cache(path, expected_key, algorithm):
    """Serialize cooperating workers; never write the source ledger or model."""
    path = Path(path)
    if not stat.S_ISDIR(path.parent.lstat().st_mode):
        raise CacheConflict("unsafe_cache_directory")
    fd = os.open(path.with_name(path.name + ".lock"), os.O_RDWR | os.O_CREAT | os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise CacheConflict("unsafe_cache_lock")
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield CacheSession(path, expected_key, algorithm)
    finally:
        os.close(fd)


def source_snapshot_unchanged(ledger, observation_id, expected_payload):
    """Fresh read: the worker's open result cursor can hold an older WAL snapshot.

    This is not a SQL+filesystem transaction. The existing downstream consumer
    must still preserve owner reviews/source exclusions at publication time.
    """
    db = sqlite3.connect(Path(ledger).resolve().as_uri() + "?mode=ro", uri=True, timeout=3)
    try:
        db.execute("PRAGMA query_only=ON")
        return db.execute("select payload from observations where id=?", (observation_id,)).fetchone() == (expected_payload,)
    finally:
        db.close()
