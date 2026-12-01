"""Record stable stemmed-glass sightings and send the original observations to OJALÁ."""
import argparse
import json
import os
import shutil
import sqlite3
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import urlopen
from zoneinfo import ZoneInfo

import cv2

from glass_vision import GlassMatcher, canonical, overlap, sha

ZONE = ZoneInfo('America/Mazatlan')
FRIGATE = 'http://127.0.0.1:5000/api'


def utc(ts):
    return datetime.fromtimestamp(ts, timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


class Observations:
    def __init__(self, database, device, fingerprint):
        self.db = sqlite3.connect(database, timeout=8)
        self.pending_images = {}
        self.evidence = Path(database).parent/'glass-evidence'
        self.evidence.mkdir(mode=0o700, exist_ok=True)
        self.device = device
        self.fingerprint = fingerprint
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS observations (
                id TEXT PRIMARY KEY, day TEXT NOT NULL, event TEXT NOT NULL, received INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS tracking (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
        """)

    def retain(self, digest, raw):
        target = self.evidence/(digest+'.jpg')
        if target.exists():
            if sha(target.read_bytes()) != digest:
                raise ValueError('glass_evidence_checksum')
            return
        if shutil.disk_usage(self.evidence).free < 1024**3:
            raise OSError('glass_evidence_space')
        with tempfile.NamedTemporaryFile(dir=self.evidence, delete=False) as tmp:
            try:
                tmp.write(raw)
                tmp.flush()
                os.fsync(tmp.fileno())
                os.replace(tmp.name, target)
            finally:
                Path(tmp.name).unlink(missing_ok=True)

    def frame(self, ts, digest, objects, raw):
        if sha(raw) != digest:
            raise ValueError('glass_frame_checksum')
        day = datetime.fromtimestamp(ts, ZONE).date().isoformat()
        with self.db:
            previous = self.db.execute('SELECT value FROM tracking WHERE id=1').fetchone()
            state = json.loads(previous[0]) if previous else {}
            if state.get('day') != day or state.get('model') != self.fingerprint:
                state = dict(day=day, model=self.fingerprint, tracks=[])
            if ts <= state.get('at', 0) or digest == state.get('hash'):
                return
            tracks = state['tracks']
            available = set(range(len(tracks)))
            for obj in sorted(objects, key=lambda item: -item['score']):
                candidates = [(overlap(obj['box'], tracks[i]['lastBox']), i) for i in available
                              if obj['size'] == tracks[i]['size']]
                similarity, index = max(candidates, default=(0, -1))
                if similarity < .18:
                    self.pending_images[digest] = raw
                    tracks.append(self.start(ts, digest, obj))
                    continue
                available.remove(index)
                track = tracks[index]
                if not track['registered'] and (ts-track['firstAt'] > 15 or track['hash'] not in self.pending_images):
                    self.pending_images[digest] = raw
                    tracks[index] = self.start(ts, digest, obj)
                    continue
                track.update(lastBox=obj['box'], misses=0)
                if track['registered'] or ts-track['firstAt'] < 1:
                    continue
                box = track['firstBox']
                event_id = sha((self.device+'/glass/'+track['hash']+'/' + ','.join(map(str, box))).encode())
                record = dict(eventId=event_id, deviceId=self.device, cameraName='handoff', businessDate=day,
                              modelSha256=self.fingerprint, size=obj['size'], firstAt=utc(track['firstAt']),
                              observedAt=utc(ts), firstImageSha256=track['hash'], secondImageSha256=digest,
                              targetBox=box, minScoreMilli=round(1000*min(track['score'], obj['score'])))
                self.retain(track['hash'], self.pending_images[track['hash']])
                self.retain(digest, raw)
                self.db.execute('INSERT OR IGNORE INTO observations(id, day, event) VALUES(?,?,?)',
                                (event_id, day, canonical(record)))
                track['registered'] = True
            for i in available:
                tracks[i]['misses'] += 1
            state.update(at=ts, hash=digest, tracks=[t for t in tracks if t['misses'] < 3])
            pending = {t['hash'] for t in state['tracks'] if not t['registered']}
            self.pending_images = {h: data for h, data in self.pending_images.items() if h in pending}
            self.db.execute('INSERT OR REPLACE INTO tracking(id,value) VALUES(1,?)', (canonical(state),))

    @staticmethod
    def start(ts, digest, obj):
        return dict(size=obj['size'], firstAt=ts, hash=digest, firstBox=obj['box'], lastBox=obj['box'],
                    score=obj['score'], misses=0, registered=False)

    def sync_one(self, client):
        row = self.db.execute('SELECT id,event FROM observations WHERE received=0 ORDER BY rowid LIMIT 1').fetchone()
        if row is None:
            return
        event_id, raw = row
        record = json.loads(raw)
        receipt = client._request('POST', 'frigate.submitGlassObservation',
                                  {'apiKey':client._key(), 'record':record})
        if (receipt.get('persisted') is not True or receipt.get('storeId') != client.store_id
                or receipt.get('record') != record):
            raise ValueError('glass_receipt_mismatch')
        with self.db:
            self.db.execute('UPDATE observations SET received=1 WHERE id=? AND event=?', (event_id, raw))

def points(value):
    points = list(map(float, value.split(',')))
    return [list(v) for v in zip(points[::2], points[1::2], strict=True)]


def healthy_camera(model):
    with urlopen(FRIGATE+'/config', timeout=4) as res:
        camera = json.load(res)['cameras']['handoff']
    masks = camera['objects']['filters']['cup'].get('mask') or []
    if isinstance(masks, str):
        masks = [masks]
    if (points(camera['zones']['handoff_zone']['coordinates']) != model['zone']
            or [points(m) for m in masks] != model['masks']
            or [camera['detect']['width'], camera['detect']['height']] != model['resolution']):
        raise ValueError('glass_camera_geometry_changed')


def processor_ready():
    values = [float((sensor/'temp').read_text())/1000 for sensor in Path('/sys/class/thermal').glob('thermal_zone*')
              if (sensor/'type').read_text().strip() in ('x86_pkg_temp','cpu-thermal','coretemp')]
    return bool(values) and max(values) < 95


def main():
    parser = argparse.ArgumentParser()
    for option in ('model','database','config'):
        parser.add_argument('--'+option, required=True, type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    cv2.setNumThreads(1)
    matcher = GlassMatcher(args.model)
    cfg = json.loads(args.config.read_text())
    from native_sync import NativeHttp
    state = Observations(args.database, cfg['deviceId'], matcher.fingerprint)
    def send_pending():
        transport = NativeHttp(cfg['apiOrigin'], cfg['machineCredentialFile'], cfg['storeId'])
        sender = Observations(args.database, cfg['deviceId'], matcher.fingerprint)
        while True:
            try:
                sender.sync_one(transport)
                time.sleep(3)
            except (OSError, ValueError, KeyError, RuntimeError, sqlite3.Error) as error:
                print('Glass upload:', type(error).__name__, flush=True)
                time.sleep(20)

    threading.Thread(target=send_pending, name='glass-upload', daemon=True).start()
    next_geometry = 0
    while True:
        start = time.monotonic()
        try:
            if start >= next_geometry:
                healthy_camera(matcher.model)
                next_geometry = start+30
            with urlopen(FRIGATE+'/stats', timeout=3) as res:
                camera = json.load(res)['cameras']['handoff']
            if camera['camera_fps'] > 0 and processor_ready():
                with urlopen(FRIGATE+'/handoff/latest.jpg?height=1296&quality=90', timeout=3) as res:
                    raw = res.read(2_000_001)
                if 0 < len(raw) <= 2_000_000:
                    ts = time.time()
                    state.frame(ts, sha(raw), matcher.detect(raw), raw)
        except (OSError, ValueError, KeyError, cv2.error) as error:
            print('Glass capture:', type(error).__name__, flush=True)
        time.sleep(max(.2, 3-(time.monotonic()-start)))


if __name__ == '__main__':
    main()
