"""Counter calibration for verified Frigate observations. Reference frames stay on the camera PC."""
import math
from size_classifier import canonical, descriptor, sha
from ledger import overlap

VERSION = 'ojala_counter_references_v1'
LIMIT = .15
MIN_GAP = .032


def scores(feature, reference):
    if (feature['width'], feature['height']) != (reference['width'], reference['height']):
        raise ValueError('frame_resolution_mismatch')
    x,y,w,h = feature['box']
    rx,ry,rw,rh = reference['box']
    shape = .72 * abs(math.log(h / rh)) + .28 * abs(math.log(w / rw))
    appearance = max(0.,1 - sum(a*b for a,b in zip(feature['hog'],reference['hog'])))
    color = sum(abs(a-b) for a,b in zip(feature['colors'],reference['colors'])) / 2
    return .61 * shape + .27 * appearance + .12 * color, appearance, color


def classify(raw, proposals, observation, model):
    proof=observation.get('sameFrameEvidence')
    if not proof or observation.get('sourceFalsePositive') or observation.get('ownerSizeReview'):
        return None
    binding=model['binding']
    if any(observation.get(k)!=binding[k] for k in ('cameraName','deviceId','detectorModelSha256')):
        return None
    if binding['zoneSha256']!=proof['sourceZoneSha256'] or sha(raw)!=proof['imageSha256']:
        return None
    ordered=sorted(((overlap(p['box'],proof['targetBox']),i,p) for i,p in enumerate(proposals)),reverse=True)
    if not ordered or ordered[0][0]<.33 or (len(ordered)>1 and ordered[0][0]-ordered[1][0]<.12):
        return None
    iou,_,target=ordered[0]
    feature=descriptor(raw,target['box'],proof['imageSha256'])
    ranked={}
    for ref in model['references']:
        item=ref['feature']
        if item['imageSha256']==feature['imageSha256']:
            continue
        val,appearance,color=scores(feature,item)
        prior=ranked.get(ref['size'])
        if prior is None or val<prior[0]:
            ranked[ref['size']]=(val,ref,appearance,color)
    if len(ranked)!=4:
        return None
    candidates=sorted(ranked.items(),key=lambda item:item[1][0])
    size,(best,ref,appearance,color)=candidates[0]
    gap=candidates[1][1][0]-best
    if best>LIMIT or gap<MIN_GAP or appearance>.40 or color>.43:
        return None
    return dict(size=size,status='classified',basis='local_reference_estimate',reason='matched_owner_labeled_local_references',
                classifierVersion=VERSION,modelSha256=sha(canonical(model)),imageSha256=proof['imageSha256'],
                referenceImageSha256=ref['feature']['imageSha256'],referenceCropSha256=ref['feature']['cropSha256'],
                detectorSha256=model['localizerSha256'],zoneSha256=binding['zoneSha256'],matchedBox=target['box'],
                localizationScore=target['score'],targetIoU=round(iou,7),distance=round(best,7),margin=round(gap,7),
                provisional=True,generalizationValidated=False,externalAiUsed=False,notACertifiedVolume=True)
