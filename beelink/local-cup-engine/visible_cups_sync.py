#!/usr/bin/env python3
"""Send real visible-cups JSONL as snapshots, not tracks or physical deliveries.
One-shot helper for the installed operator; never changes legacy holds or starts a daemon.
"""
from __future__ import annotations
import argparse, fcntl, hashlib, json, os, re
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo
from collector import atomic
from ledger import require, InvalidEvidence
from native_sync import NativeHttp, SyncError

PROTOCOL = 'ojala_visible_cup_readings_v1'

def send_visible_file(transport, config, source, journal, time_zone):
    if config.get('networkEnabled') is not True:
        return {'status': 'disabled', 'networkAttempted': False}
    raw = source.read_bytes()
    require(0 < len(raw) <= 524288, 'visible_source_size')
    text = raw.decode('utf-8'); digest = hashlib.sha256(raw).hexdigest()
    expected = []
    for line in text.splitlines():
        if not line.strip(): continue
        row = json.loads(line)
        require(set(row) == {'observed_at', 'visible_cups', 'labels'}, 'visible_source_fields')
        at = datetime.fromisoformat(row['observed_at'])
        require(at.tzinfo is not None, 'visible_time_required')
        require(type(row['visible_cups']) is int and 0 <= row['visible_cups'] <= 1000, 'visible_count_invalid')
        require(isinstance(row['labels'], list) and len(row['labels']) == row['visible_cups'], 'visible_labels_invalid')
        require(all(isinstance(x, str) and 0 < len(x) <= 128 for x in row['labels']), 'visible_label_invalid')
        expected.append((at.astimezone(timezone.utc), row['visible_cups'], row['labels']))
    require(bool(expected) and len(expected) <= 2000, 'visible_reading_limit')
    days = sorted({at.astimezone(ZoneInfo(time_zone)).date().isoformat() for at, _, _ in expected})
    cap = transport._request('GET', 'frigate.visibleCupReadingsCapabilities')
    for name, value in {'protocol': PROTOCOL, 'authority': 'visible_snapshot_only', 'credentialScoped': True,
                        'createsPhysicalCounts': False, 'createsSales': False, 'sumsSnapshots': False}.items():
        require(cap.get(name) == value and type(cap.get(name)) is type(value), 'visible_capability_' + name)
    def readback():
        records = []
        for day in days:
            receipt = transport._request('POST', 'frigate.visibleCupReadingsReceipt',
                {'apiKey': transport._key(), 'deviceId': config['deviceId'], 'businessDate': day}).get('receipt')
            if receipt is None: continue
            require(receipt.get('storeId') == config['storeId'] and receipt.get('deviceId') == config['deviceId']
                    and receipt.get('businessDate') == day and receipt.get('authority') == 'visible_snapshot_only', 'visible_receipt_scope')
            records.extend(receipt['records'])
        return all(sum(1 for record in records if datetime.fromisoformat(record['observedAt'].replace('Z', '+00:00')) == at
                       and record['visibleCups'] == count and record['labels'] == labels) == 1 for at, count, labels in expected)
    old = json.loads(journal.read_text()) if journal.exists() else {}
    try:
        already_received = readback()
    except SyncError as exc:
        if not re.fullmatch(r'http_5[0-9]{2}', str(exc)) or old.get('status') in ('unknown', 'acknowledged'):
            raise
        # Never dispatched: a failed GET is not absence; conditional creation can
        # still be attempted after negotiation. Pin uncertainty before sending.
        already_received = False
    if already_received:
        atomic(journal, {'sourceFileSha256': digest, 'status': 'acknowledged'})
        return {'status': 'received', 'readingsPersisted': len(expected), 'sourceFileSha256': digest,
                'networkAttempted': True, 'physicalDeliveryCountCreated': False, 'salesCreated': False}
    if old.get('sourceFileSha256') == digest and old.get('status') in ('unknown', 'acknowledged'):
        return {'status': 'awaiting_exact_readback', 'networkAttempted': True, 'resent': False}
    # Durable uncertain marker BEFORE I/O. A lost ACK is reconciled, not resent.
    atomic(journal, {'sourceFileSha256': digest, 'status': 'unknown'})
    reply = transport._request('POST', 'frigate.ingestVisibleCupReadings',
        {'apiKey': transport._key(), 'deviceId': config['deviceId'], 'jsonlText': text})
    require(reply.get('success') is True and reply.get('receipt', {}).get('sourceFileSha256') == digest, 'visible_application_unconfirmed')
    require(readback(), 'visible_readback_unconfirmed')
    atomic(journal, {'sourceFileSha256': digest, 'status': 'acknowledged'})
    return {'status': 'received', 'readingsPersisted': len(expected), 'sourceFileSha256': digest,
            'networkAttempted': True, 'physicalDeliveryCountCreated': False, 'salesCreated': False}

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--config', required=True, type=Path); p.add_argument('--file', required=True, type=Path)
    p.add_argument('--timezone', required=True); a = p.parse_args(); os.umask(0o077)
    config = json.loads(a.config.read_text()); root = Path(config['stateRoot'])
    transport = NativeHttp(config['apiOrigin'], config['machineCredentialFile'], config['storeId'])
    digest = hashlib.sha256(a.file.read_bytes()).hexdigest()
    with (root / 'visible-cups-sync.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            result = send_visible_file(transport, config, a.file, root / ('visible-cups-' + digest + '.json'), a.timezone)
        except (InvalidEvidence, SyncError, OSError, ValueError, KeyError, TypeError) as exc:
            code = str(exc) if re.fullmatch(r'http_\d{3}|visible_[a-z_]+', str(exc)) else 'visible_send_unconfirmed'
            result = {'status': 'authorization_hold' if code in ('http_401', 'http_403') else 'unconfirmed',
                      'reason': code, 'networkAttempted': True, 'blindRetryAllowed': False}
    print(json.dumps(result, ensure_ascii=False))

if __name__ == '__main__': main()
