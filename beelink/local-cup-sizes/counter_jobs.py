"""Estimate sizes on original Frigate evidence and stage revisions for compatible dashboards."""
import argparse
import json
import os
import sqlite3
import sys
import time
from datetime import datetime
from pathlib import Path
from urllib.request import urlopen
from zoneinfo import ZoneInfo

import bar_detector
import counter_reference
import size_classifier
from bar_detector import analyze, init
from cache_policy import algorithm_fingerprint
from cache_store import locked_cache, source_snapshot_unchanged
from counter_reference import VERSION, classify
from size_classifier import canonical, sha

from native_sync import NativeHttp, SyncError


def advertised_model(client):
    data=client.capabilities()
    return data.get('counterSizeCalibrationSha256') if data.get('counterSizeClassificationProtocol')==VERSION else None


def camera_masks(binding):
    with urlopen('http://127.0.0.1:5000/api/config',timeout=3) as response:
        camera=json.load(response)['cameras']['handoff']
    def points(value):
        numbers=list(map(float,value.split(',')))
        return [list(pair) for pair in zip(numbers[::2],numbers[1::2],strict=True)]
    geometry=dict(name='handoff_zone',coordinate_system='normalized',membership_rule='box_bottom_center',
                  reference_width=camera['detect']['width'],reference_height=camera['detect']['height'],
                  polygon=points(camera['zones']['handoff_zone']['coordinates']))
    if sha(canonical(geometry))!=binding['zoneSha256']:
        raise ValueError('camera_geometry_changed')
    masks=camera['objects']['filters']['cup'].get('mask') or []
    return geometry,[points(v) for v in ([masks] if isinstance(masks,str) else masks)]


def temperature():
    meters=[float((p/'temp').read_text())/1000 for p in Path('/sys/class/thermal').glob('thermal_zone*')
            if (p/'type').read_text().strip() in ('x86_pkg_temp','cpu-thermal','coretemp')]
    return max(meters) if meters else None


def atomic(path,value):
    temp=path.with_suffix('.tmp')
    temp.write_text(canonical(value))
    os.replace(temp,path)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    for key in ('ledger','model','weights','cache'):
        parser.add_argument('--'+key,type=Path,required=True)
    parser.add_argument('--sync-config',required=True,type=Path)
    parser.add_argument('--start-date',required=True)
    args=parser.parse_args()
    sync=json.loads(args.sync_config.read_text())
    client=NativeHttp(sync['apiOrigin'],sync['machineCredentialFile'],sync['storeId'])
    os.umask(0o077)
    args.cache.mkdir(mode=0o700,parents=True,exist_ok=True)
    model=json.loads(args.model.read_text())
    fingerprint=sha(canonical(model))
    algorithm=algorithm_fingerprint(Path(counter_reference.__file__).read_bytes(),
                                    Path(bar_detector.__file__).read_bytes(),
                                    Path(size_classifier.__file__).read_bytes())
    if sha(args.weights.read_bytes())!=model['localizerSha256']:
        raise ValueError('unexpected_localizer_weights')
    detector=init(args.weights)
    root=args.ledger.parent
    db=sqlite3.connect(args.ledger.resolve().as_uri()+'?mode=ro',uri=True,timeout=3)
    next_check=0
    while True:
        if time.monotonic()>=next_check:
            try:
                enabled=advertised_model(client)==fingerprint
                atomic(args.cache/'capability.json',dict(enabled=enabled,model=fingerprint,checkedAt=time.time()))
            except (OSError,ValueError,KeyError,SyncError):
                pass
            next_check=time.monotonic()+30
        try:
            temp=temperature()
            if temp is None or temp>=95:
                time.sleep(5)
                continue
            geom,masks=camera_masks(model['binding'])
            mask_hash=sha(canonical(masks))
            day=datetime.now(ZoneInfo('America/Mazatlan')).date().isoformat()
            # Keep completed diagnostics available across a midnight or an offline deployment.
            for source,raw in db.execute("select id,payload from observations where day>=? and day<=? and json_extract(payload,'$.verification')='same_frame_local_cv' order by day desc,source_id desc",(args.start_date,day)):
                row=json.loads(raw)
                if row.get('ownerSizeReview') or row.get('sourceFalsePositive'):
                    continue
                proof=row['sameFrameEvidence']
                key=sha(canonical([fingerprint,mask_hash,proof['imageSha256'],proof['targetBox']]))
                path=args.cache/(source+'.json')
                with locked_cache(path,key,algorithm) as cached:
                    if cached.skip:
                        continue
                    # Replayed backlogs must obey the existing thermal guard
                    # between images, not only once before an entire backlog.
                    current_temperature=temperature()
                    if current_temperature is None or current_temperature>=95:
                        break
                    image=root/'evidence'/(proof['imageSha256']+'.jpg')
                    if image.is_symlink() or not image.is_file() or image.stat().st_size>8*1024*1024:
                        continue
                    pixels=image.read_bytes()
                    if sha(pixels)!=proof['imageSha256']:
                        continue
                    # A changed source (including a human review or false-positive
                    # flag) must not receive a result from this stale snapshot.
                    if not source_snapshot_unchanged(args.ledger,source,raw):
                        continue
                    if not cached.prepare_update():
                        continue
                    cups,_=analyze(detector,pixels,geom,masks)
                    try:
                        assessment=classify(pixels,cups,row,model)
                    except ValueError:
                        assessment=None
                    if not source_snapshot_unchanged(args.ledger,source,raw):
                        continue
                    cached.commit(dict(key=key,sourceEventId=row['sourceEventId'],imageSha256=proof['imageSha256'],
                                       targetBox=proof['targetBox'],model=fingerprint,assessment=assessment))
                    print(row['sourceEventId'],assessment['size'] if assessment else 'unknown',flush=True)
        except (OSError,ValueError,KeyError,sqlite3.Error) as exc:
            print('Classification retry',type(exc).__name__,flush=True)
        time.sleep(5)


if __name__=='__main__':
    main()
