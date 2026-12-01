"""Read local size estimates without revising a native event until the receiving app supports them."""
import json
import time
from pathlib import Path


def staged_counter_size(folder, track, evidence, *, require_server=True):
    if not evidence or track.get('sourceFalsePositive') or track.get('ownerSizeReview'):
        return None
    try:
        folder=Path(folder)
        item=json.loads((folder/(track['observationId']+'.json')).read_text())
        value=item.get('assessment')
        if not value or item['sourceEventId']!=track['sourceEventId'] or item['targetBox']!=evidence['targetBox']:
            return None
        if value['imageSha256']!=evidence['imageSha256'] or value['zoneSha256']!=evidence['sourceZoneSha256']:
            return None
        if require_server:
            cap=json.loads((folder/'capability.json').read_text())
            if not cap['enabled'] or cap['model']!=value['modelSha256'] or abs(time.time()-cap['checkedAt'])>180:
                return None
        return value
    except (OSError,ValueError,KeyError,TypeError):
        return None
