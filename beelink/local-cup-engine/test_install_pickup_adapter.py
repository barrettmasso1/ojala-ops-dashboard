import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

import install_pickup_adapter as installer
from test_pickup_tracking import DEVICE


class InstallerTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.root=Path(self.tmp.name)
        self.observer=self.root/"observer";self.observer.mkdir()
        self.state=self.root/"state";self.state.mkdir()
        self.config=self.root/"private.json"
        self.config.write_text(json.dumps({"apiOrigin":"https://ojaladarsh-m6piugsr.manus.space","deviceId":DEVICE,"storeId":1,"machineCredentialFile":"/not/read"}))
        self.config.chmod(0o600)
        self.hold=self.state/"authorization-hold.json";self.hold.write_text('{"reason":"http_403"}')
        self.database=self.observer/"pickups.sqlite3"
        with sqlite3.connect(self.database) as db:
            db.execute("CREATE TABLE pickups(id TEXT PRIMARY KEY,at TEXT,label TEXT)")
            db.execute("INSERT INTO pickups VALUES(?,?,?)",("a"*64,"2026-12-16T18:00:00+00:00","pint"))
        self.before={str(p):p.read_bytes() for p in (self.database,self.hold,self.config)}
        self.target=self.root/"package";self.manifest=self.root/"manifest.json"
        self.flags=["--observer",str(self.observer),"--state",str(self.state),"--config",str(self.config),"--manifest",str(self.manifest)]

    def tearDown(self):self.tmp.cleanup()

    def preserved(self):
        for p,data in self.before.items():self.assertEqual(Path(p).read_bytes(),data)

    def test_preflight_does_not_touch_missing_direction_or_live_files(self):
        with patch("native_sync.NativeHttp",side_effect=AssertionError("NETWORK FORBIDDEN")):
            self.assertEqual(installer.main(self.flags+["--preflight"]),0)
        self.preserved();self.assertFalse(self.manifest.exists())

    def test_staging_and_rollback_preserve_sqlite_config_holds(self):
        self.assertEqual(installer.main(self.flags+["--install","--target",str(self.target)]),0)
        self.preserved();self.assertTrue(self.target.exists())
        self.assertEqual(installer.main(["--rollback","--manifest",str(self.manifest)]),0)
        self.preserved();self.assertFalse(self.target.exists())

    def test_refuses_existing_observer_overwrite_and_modified_rollback(self):
        self.assertEqual(installer.main(self.flags+["--install","--target",str(self.observer)]),1)
        self.assertEqual(installer.main(self.flags+["--install","--target",str(self.target)]),0)
        (self.target/"pickup_tracking.py").write_text("changed\n")
        self.assertEqual(installer.main(["--rollback","--manifest",str(self.manifest)]),1)
        self.assertTrue(self.target.exists());self.preserved()


if __name__=="__main__":unittest.main()
