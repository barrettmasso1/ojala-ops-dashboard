import tempfile
import unittest
from pathlib import Path
from glass_worker import Observations, sha


class TrackingTests(unittest.TestCase):
    def test_stable_cup_retries_and_restart_preserve_one_observation(self):
        with tempfile.TemporaryDirectory() as folder:
            db = Path(folder)/'test.db'
            tracker = Observations(db, 'test-device', 'model')
            cup = dict(box=[100,100,40,45], size='chico', score=.9)
            def frame(number, visible, contents=None):
                raw = (contents or str(number)).encode()
                tracker.frame(1700000000+number, sha(raw), [cup] if visible else [], raw)
            frame(0, True)
            frame(3, True, '0')
            self.assertEqual(tracker.db.execute('SELECT count(*) FROM observations').fetchone()[0], 0)
            frame(6, True)
            tracker.db.close()
            tracker = Observations(db, 'test-device', 'model')
            frame(9, True)
            frame(12, True)
            self.assertEqual(tracker.db.execute('SELECT count(*) FROM observations').fetchone()[0], 1)
            for t in (15,18,21): frame(t, False)
            frame(24, True)
            frame(27, True)
            self.assertEqual(tracker.db.execute('SELECT count(*) FROM observations').fetchone()[0], 2)
            tracker.db.close()
