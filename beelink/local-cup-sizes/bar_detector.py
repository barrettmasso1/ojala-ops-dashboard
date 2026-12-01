"""Local inference on the handoff counter, using original full-frame coordinates."""

import cv2
import numpy as np
import torch
from ultralytics import YOLO

def init(model_path):
    cv2.setNumThreads(1)
    torch.set_num_threads(1)
    return YOLO(str(model_path))

def analyze(model, raw, geometry, masks):
    frame = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR)
    h, w = frame.shape[:2]
    if [w,h] != [geometry['reference_width'],geometry['reference_height']]:
        raise ValueError('camera_resolution_changed')
    scale = np.array([w,h], dtype=np.float32)
    zone = np.asarray(geometry['polygon'], dtype=np.float32) * scale
    excluded = [np.asarray(m,dtype=np.float32) * scale for m in masks]
    left, top = np.maximum(0, np.floor(zone.min(axis=0) - scale*[.048,.039]).astype(int))
    right, bottom = np.minimum(scale.astype(int), np.ceil(zone.max(axis=0) + scale*[.0815,.0286]).astype(int))
    roi = frame[top:bottom,left:right]
    rh,rw = roi.shape[:2]
    views = [(0,0,roi),(round(rw*.091),round(rh*.056),roi[round(rh*.056):round(rh*.972),round(rw*.091):round(rw*.864)])]
    # Overlapping magnified views keep the small white cup visible at the back of the counter.
    tile_width = round(rw * .46)
    for fraction in (.02, .26, .50):
        start = round(rw * fraction)
        views.append((start, 0, roi[:, start:start + tile_width]))
    boxes,scores=[],[]
    for ox,oy,view in views:
        result = model.predict(view, imgsz=640,conf=.20,iou=.5,classes=[41],device='cpu',verbose=False)[0]
        for coords,score in zip(result.boxes.xyxy.tolist(),result.boxes.conf.tolist()):
            x,y,xx,yy=coords
            x,xx=x+ox+left,xx+ox+left
            y,yy=y+oy+top,yy+oy+top
            foot=(float((x+xx)/2),float(yy))
            if cv2.pointPolygonTest(zone,foot,False)<0 or any(cv2.pointPolygonTest(m,foot,False)>=0 for m in excluded):
                continue
            boxes.append([float(x),float(y),float(xx-x),float(yy-y)])
            scores.append(float(score))
    cups=[]
    for i in cv2.dnn.NMSBoxes(boxes,scores,.20,.40):
        x,y,b,c=boxes[int(i)]
        cups.append({'box':[x/w,y/h,b/w,c/h],'score':scores[int(i)]})
    cups.sort(key=lambda c:c['box'][0])
    people=[]
    if cups:
        result=model.predict(frame,imgsz=640,conf=.45,iou=.5,classes=[0],device='cpu',verbose=False)[0]
        for box,score in zip(result.boxes.xyxyn.tolist(),result.boxes.conf.tolist()):
            people.append({'box':box,'score':float(score)})
    return cups,people
