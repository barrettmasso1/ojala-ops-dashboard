"""Detect the two locally calibrated stemmed glass profiles on the handoff counter."""
import hashlib
import json
from pathlib import Path

import cv2
import numpy as np

SIZES = ('chico', 'mediano')
SCALES = (.90, 1., 1.10)
MIN_SCORE = .68
MIN_MARGIN = .08


def sha(data):
    return hashlib.sha256(data).hexdigest()


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False)


def pixels(raw):
    image = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_GRAYSCALE)
    if image is None:
        raise ValueError('invalid_frame')
    return image


def contrast(image):
    gray = image.astype(np.float32)
    return gray - cv2.GaussianBlur(gray, (0, 0), 2.5)


def overlap(a, b):
    x, y, w, h = a
    u, v, m, n = b
    area = max(0, min(x+w, u+m)-max(x, u)) * max(0, min(y+h, v+n)-max(y, v))
    return area / (w*h + m*n - area)


class GlassMatcher:
    def __init__(self, path):
        path = Path(path)
        self.model = json.loads(path.read_text())
        self.fingerprint = sha(canonical(self.model).encode())
        self.templates = []
        self.width, self.height = self.model['resolution']
        dims = np.array([self.width, self.height], dtype=np.float32)
        self.zone = np.asarray(self.model['zone'], dtype=np.float32) * dims
        self.masks = [np.asarray(mask, dtype=np.float32)*dims for mask in self.model['masks']]
        for size in SIZES:
            ref = self.model['references'][size]
            raw = (path.parent / (ref['imageSha256'] + '.jpg')).read_bytes()
            if sha(raw) != ref['imageSha256']:
                raise ValueError('invalid_glass_reference')
            x, y, w, h = ref['box']
            crop = pixels(raw)[y:y+h, x:x+w]
            for scale in SCALES:
                template = contrast(cv2.resize(crop, (round(w*scale), round(h*scale))))
                self.templates.append((size, template))

    def detect(self, raw):
        frame = pixels(raw)
        if frame.shape != (self.height, self.width):
            raise ValueError('camera_resolution_changed')
        x0 = max(0, int(self.zone[:, 0].min())-65)
        y0 = max(0, int(self.zone[:, 1].min())-120)
        x1 = min(self.width, int(self.zone[:, 0].max())+65)
        y1 = min(self.height, int(self.zone[:, 1].max())+5)
        roi = contrast(frame[y0:y1, x0:x1])
        candidates = []
        for size, template in self.templates:
            h, w = template.shape
            response = cv2.matchTemplate(roi, template, cv2.TM_CCOEFF_NORMED)
            for _ in range(12):
                _, score, _, (x, y) = cv2.minMaxLoc(response)
                if score < MIN_SCORE - MIN_MARGIN:
                    break
                response[max(0,y-h//2):y+h//2+1,max(0,x-w//2):x+w//2+1] = -1
                box = [x+x0, y+y0, w, h]
                foot = (float(box[0]+w/2), float(box[1]+h))
                if cv2.pointPolygonTest(self.zone, foot, False) < 0 or any(
                    cv2.pointPolygonTest(mask, foot, False) >= 0 for mask in self.masks):
                    continue
                candidates.append((float(score), size, box))
        accepted = []
        for score, size, box in sorted(candidates, key=lambda row: -row[0]):
            if score < MIN_SCORE or any(overlap(box, obj['box']) > .20 for obj in accepted):
                continue
            other = max((value for value, label, area in candidates
                         if label != size and overlap(box, area) > .20), default=MIN_SCORE-MIN_MARGIN)
            if score-other < MIN_MARGIN:
                continue
            accepted.append(dict(size=size, box=box, score=round(score, 5)))
        return accepted
