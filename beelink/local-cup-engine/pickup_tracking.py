"""Durable directed crossings from real, independently detected serving objects.

No camera IO, inference, size-based admission, automatic identity association, or
scene counts. An upstream tracker MUST supply stable incarnation IDs and actual
sample timestamps. Geometry is supplied and verified by the integrator, never
inferred from the image or borrowed from the provisional optical policy.
"""
from __future__ import annotations

from datetime import datetime
import hashlib
import json
import math
from pathlib import Path
import sqlite3
from zoneinfo import ZoneInfo

VERSION = "ojala_pickup_tracking_v1"
SIZES = {"chico", "mediano", "pint", "litro"}
KINDS = {"cardboard", "glass", "cup"}


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def require(test, reason):
    if not test:
        raise ValueError(reason)


def epoch(value):
    require(isinstance(value, str), "actual_sample_timestamp_required")
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    require(dt.tzinfo is not None, "actual_sample_timestamp_timezone_required")
    return dt.timestamp()


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def point(value):
    return (isinstance(value, list) and len(value) == 2 and
            all(finite(v) and 0 <= v <= 1 for v in value))


def validate_direction(config):
    require(isinstance(config, dict), "missing_direction_config")
    require(config.get("schema") == "ojala_pickup_direction_v1", "missing_direction_schema")
    for key in ("sourceId", "cameraName", "deviceId", "coordinateBinding", "verifiedBy", "verifiedAt"):
        require(isinstance(config.get(key), str) and bool(config[key].strip()), "missing_direction_" + key)
    epoch(config["verifiedAt"])
    require(config.get("directionVerified") is True, "missing_verified_staff_to_customer_direction")
    require(config.get("upstreamIdentityVerified") is True, "missing_verified_upstream_identity")
    require(config.get("upstreamObjectCoverageVerified") is True,
            "missing_verified_cardboard_and_glass_object_coverage")
    require(config.get("coordinateSystem") == "normalized_full_frame", "missing_normalized_full_frame_coordinates")
    require(config.get("anchor") == "bottom_center", "missing_bottom_center_anchor")
    require(config.get("timezone") == "America/Mazatlan", "missing_business_timezone_America_Mazatlan")
    # A cutover excludes historical samples whose legacy pickups cannot be mapped.
    epoch(config.get("startAfter"))
    geometry = config.get("geometry")
    require(isinstance(geometry, dict), "missing_explicit_directed_line_or_polygons")
    if geometry.get("type") == "line":
        require(point(geometry.get("a")) and point(geometry.get("b")) and geometry["a"] != geometry["b"],
                "missing_directed_line_endpoints")
        require(type(geometry.get("staffSign")) is int and geometry["staffSign"] in (-1, 1),
                "missing_directed_line_staffSign")
    elif geometry.get("type") == "polygons":
        for key in ("staff", "customer"):
            poly = geometry.get(key)
            require(isinstance(poly, list) and 3 <= len(poly) <= 32 and all(point(p) for p in poly),
                    "missing_directed_polygon_" + key)
            area = sum(poly[i][0]*poly[(i+1) % len(poly)][1] -
                       poly[(i+1) % len(poly)][0]*poly[i][1] for i in range(len(poly)))
            require(abs(area) > 1e-8, "degenerate_directed_polygon_" + key)
    else:
        raise ValueError("missing_explicit_directed_line_or_polygons")
    defaults = {"hysteresis": .025, "minConfidence": .5, "minOriginObservations": 2,
                "minDestinationObservations": 2, "minOriginSeconds": .2,
                "minDestinationSeconds": .2, "maxGapSeconds": 1.,
                "maxTransitSeconds": 4., "maxSpeedNormalizedPerSecond": 2.,
                "identityOverlapThreshold": .4}
    result = dict(config)
    for key, default in defaults.items():
        value = config.get(key, default)
        require(finite(value) and value > 0, "invalid_direction_" + key)
        if key.endswith("Observations"):
            require(type(value) is int and value >= 2, "invalid_direction_" + key)
        result[key] = value
    require(result["hysteresis"] < .25 and result["minConfidence"] <= 1 and
            result["identityOverlapThreshold"] <= 1, "invalid_direction_thresholds")
    require(result["maxTransitSeconds"] >= result["maxGapSeconds"], "invalid_transit_gap_policy")
    return result


def inside(p, polygon):
    x, y = p
    answer = False
    for i, (ax, ay) in enumerate(polygon):
        bx, by = polygon[(i + 1) % len(polygon)]
        if (ay > y) != (by > y) and x < (bx-ax)*(y-ay)/(by-ay)+ax:
            answer = not answer
    return answer


def edge_distance(p, polygon):
    values = []
    for i, a in enumerate(polygon):
        b = polygon[(i + 1) % len(polygon)]
        vx, vy = b[0]-a[0], b[1]-a[1]
        t = max(0, min(1, ((p[0]-a[0])*vx+(p[1]-a[1])*vy)/(vx*vx+vy*vy))) if vx or vy else 0
        values.append(math.hypot(p[0]-a[0]-t*vx, p[1]-a[1]-t*vy))
    return min(values)


def side(p, config):
    g, h = config["geometry"], config["hysteresis"]
    if g["type"] == "line":
        a, b = g["a"], g["b"]
        distance = ((b[0]-a[0])*(p[1]-a[1])-(b[1]-a[1])*(p[0]-a[0])) / math.dist(a, b)
        if abs(distance) <= h:
            return "neutral"
        return "staff" if distance * g["staffSign"] > 0 else "customer"
    staff, customer = inside(p, g["staff"]), inside(p, g["customer"])
    if staff and customer:
        return "ambiguous"
    for name, contained in (("staff", staff), ("customer", customer)):
        if contained and edge_distance(p, g[name]) > h:
            return name
    return "neutral"


def overlap(a, b):
    x, y, w, h = a
    u, v, m, n = b
    area = max(0, min(x+w, u+m)-max(x, u))*max(0, min(y+h, v+n)-max(y, v))
    return area / (w*h+m*n-area)


def validate_frame(frame, config):
    require(isinstance(frame, dict), "upstream_frame_required")
    for key in ("sourceId", "cameraName", "coordinateBinding"):
        require(frame.get(key) == config[key], "upstream_scope_mismatch_" + key)
    require(isinstance(frame.get("frameId"), str) and bool(frame["frameId"]), "stable_frame_id_required")
    epoch(frame.get("at"))
    require(frame.get("actualDetections") is True, "actual_object_detections_required")
    objects = frame.get("detections")
    require(isinstance(objects, list) and len(objects) <= 200, "upstream_detection_list_required")
    identities = set()
    for obj in objects:
        require(isinstance(obj, dict), "detection_object_required")
        identity = obj.get("trackId")
        require(isinstance(identity, str) and bool(identity) and len(identity) <= 256,
                "stable_upstream_track_incarnation_required")
        require(identity not in identities, "duplicate_track_id_in_frame")
        identities.add(identity)
        require(obj.get("objectKind") in KINDS, "independent_cardboard_glass_cup_detection_required")
        require(obj.get("identityStatus") in ("stable", "ambiguous"), "explicit_identity_status_required")
        box = obj.get("box")
        require(isinstance(box, list) and len(box) == 4 and all(finite(v) for v in box), "actual_detection_box_required")
        x, y, w, h = box
        require(0 <= x < 1 and 0 <= y < 1 and w > 0 and h > 0 and
                x+w <= 1 and y+h <= 1, "normalized_full_frame_box_required")
        require(finite(obj.get("confidence")) and 0 <= obj["confidence"] <= 1,
                "actual_detection_confidence_required")
    return frame


class PickupTracker:
    """Append-only compatible pickups table; persisted per-track FSM and replay log.

    A consumed crossing is rearmed only by a NEW confirmed origin episode. A
    reverse movement never inserts a pickup. Missing/ambiguous samples disarm;
    no new identity is forced onto an old object after an occlusion.
    """
    def __init__(self, database: Path, config):
        self.config = validate_direction(config)
        self.policy = digest(self.config)
        self.db = sqlite3.connect(database, timeout=10)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS pickups(id TEXT PRIMARY KEY, at TEXT NOT NULL, label TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS pickup_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS pickup_tracks(id TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS pickup_frames(id TEXT PRIMARY KEY, at TEXT NOT NULL, hash TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS pickup_proofs(id TEXT PRIMARY KEY, proof TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS pickup_outbox(id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'pending');
        """)
        old = self.db.execute("SELECT value FROM pickup_meta WHERE key='policy'").fetchone()
        require(old is None or old["value"] == self.policy, "direction_or_upstream_binding_changed_requires_new_state")
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO pickup_meta VALUES('policy',?)", (self.policy,))
        # Existing legacy rows are deliberately neither relabeled nor renumbered.

    def close(self):
        self.db.close()

    @staticmethod
    def reset(state, reason):
        for key in ("originStart", "originAt", "destinationAt", "originPoint"):
            state.pop(key, None)
        state.update(originCount=0, destinationCount=0, armed=False, reason=reason)

    def frame(self, frame):
        validate_frame(frame, self.config)
        cfg = self.config
        frame_key = digest([cfg["sourceId"], cfg["cameraName"], frame["frameId"]])
        fingerprint = digest(frame)
        ts = epoch(frame["at"])
        emitted = []
        with self.db:
            # BEGIN IMMEDIATE serializes replay check, FSM and event commit.
            self.db.execute("BEGIN IMMEDIATE")
            previous = self.db.execute("SELECT hash FROM pickup_frames WHERE id=?", (frame_key,)).fetchone()
            if previous:
                require(previous["hash"] == fingerprint, "same_frame_id_evidence_conflict")
                return {"status": "replay", "events": []}
            last = self.db.execute("SELECT value FROM pickup_meta WHERE key='lastAt'").fetchone()
            if ts <= epoch(cfg["startAfter"]) or (last and ts <= float(last["value"])):
                return {"status": "historical_or_out_of_order_no_crossing", "events": []}
            objects = frame["detections"]
            ambiguous = {o["trackId"] for o in objects if o["identityStatus"] != "stable"}
            for i, obj in enumerate(objects):
                for other in objects[i+1:]:
                    if overlap(obj["box"], other["box"]) >= cfg["identityOverlapThreshold"]:
                        ambiguous.update((obj["trackId"], other["trackId"]))
            present = {o["trackId"] for o in objects}
            for row in self.db.execute("SELECT id,value FROM pickup_tracks").fetchall():
                state = json.loads(row["value"])
                if state["trackId"] not in present:
                    self.reset(state, "missing_detection_pending_new_origin")
                    self.db.execute("UPDATE pickup_tracks SET value=? WHERE id=?", (canonical(state), row["id"]))
            for obj in objects:
                key = digest([cfg["sourceId"], cfg["cameraName"], obj["trackId"]])
                old = self.db.execute("SELECT value FROM pickup_tracks WHERE id=?", (key,)).fetchone()
                state = json.loads(old["value"]) if old else dict(trackId=obj["trackId"], ordinal=0,
                                                                   originCount=0, destinationCount=0, armed=False)
                x, y, w, h = obj["box"]
                p = [x+w/2, y+h]
                previous_ts = state.get("lastTs")
                if previous_ts is not None:
                    gap = ts-previous_ts
                    if gap > cfg["maxGapSeconds"]:
                        self.reset(state, "sample_gap_pending_new_origin")
                    elif math.dist(p, state["lastPoint"])/gap > cfg["maxSpeedNormalizedPerSecond"]:
                        self.reset(state, "identity_jump_pending_new_origin")
                        ambiguous.add(obj["trackId"])
                state.update(lastTs=ts, lastAt=frame["at"], lastPoint=p, lastBox=obj["box"])
                current_side = side(p, cfg)
                if obj["trackId"] in ambiguous or current_side == "ambiguous":
                    self.reset(state, "ambiguous_identity_or_geometry_pending_new_origin")
                elif obj["confidence"] < cfg["minConfidence"]:
                    self.reset(state, "low_confidence_pending_new_origin")
                else:
                    if state.get("armed") and ts-state["originAt"] > cfg["maxTransitSeconds"]:
                        self.reset(state, "transit_expired_pending_new_origin")
                    if current_side == "staff":
                        if state["originCount"] == 0:
                            state.update(originStart=frame_key, originAt=ts, originPoint=p)
                        state["originCount"] += 1
                        state["destinationCount"] = 0
                        state.pop("destinationAt", None)
                        if (state["originCount"] >= cfg["minOriginObservations"] and
                                ts-state["originAt"] >= cfg["minOriginSeconds"]-1e-9):
                            state["armed"] = True
                        if state["armed"]:
                            # Refresh the departure time while continuously stationary at origin.
                            state["originAt"] = ts
                        state["reason"] = "origin_confirmed" if state["armed"] else "origin_pending"
                    elif current_side == "customer" and state["armed"]:
                        if state["destinationCount"] == 0:
                            state["destinationAt"] = ts
                        state["destinationCount"] += 1
                        if (state["destinationCount"] >= cfg["minDestinationObservations"] and
                                ts-state["destinationAt"] >= cfg["minDestinationSeconds"]-1e-9):
                            ordinal = state["ordinal"]+1
                            event_id = digest([VERSION, cfg["deviceId"], key, state["originStart"], ordinal])
                            size = obj.get("size") if obj.get("sizeReliable") is True else "unknown"
                            size = size if size in SIZES else "unknown"
                            event = {"id": event_id, "at": frame["at"], "size": size}
                            proof = {"version": VERSION, "policy": self.policy, "sourceId": cfg["sourceId"],
                                     "cameraName": cfg["cameraName"], "trackId": obj["trackId"], "ordinal": ordinal,
                                     "originFrameId": state["originStart"], "destinationFrameId": frame_key,
                                     "originPoint": state["originPoint"], "destinationPoint": p,
                                     "objectKind": obj["objectKind"], "confidence": obj["confidence"], "event": event}
                            existing = self.db.execute("SELECT at,label FROM pickups WHERE id=?", (event_id,)).fetchone()
                            require(existing is None or (existing["at"], existing["label"]) == (event["at"], size),
                                    "same_crossing_id_evidence_conflict")
                            self.db.execute("INSERT OR IGNORE INTO pickups VALUES(?,?,?)", (event_id, event["at"], size))
                            self.db.execute("INSERT OR IGNORE INTO pickup_proofs VALUES(?,?)", (event_id, canonical(proof)))
                            self.db.execute("INSERT OR IGNORE INTO pickup_outbox(id) VALUES(?)", (event_id,))
                            state["ordinal"] = ordinal
                            self.reset(state, "forward_crossing_consumed")
                            emitted.append(event)
                    elif current_side == "customer":
                        state["originCount"] = 0
                        state["destinationCount"] = 0
                        state["reason"] = "customer_without_confirmed_origin"
                    else:
                        # Hysteresis-band jitter does not create or confirm an origin/destination.
                        state["destinationCount"] = 0
                        state.pop("destinationAt", None)
                        if not state["armed"]:
                            state["originCount"] = 0
                        state["reason"] = "hysteresis_pending"
                self.db.execute("INSERT INTO pickup_tracks VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
                                (key, canonical(state)))
            self.db.execute("INSERT INTO pickup_frames VALUES(?,?,?)", (frame_key, frame["at"], fingerprint))
            self.db.execute("INSERT OR REPLACE INTO pickup_meta VALUES('lastAt',?)", (str(ts),))
            self.db.execute("INSERT OR REPLACE INTO pickup_meta VALUES('lastFrameId',?)", (frame["frameId"],))
        return {"status": "processed", "events": emitted, "ambiguousTracks": sorted(ambiguous)}

    def status(self):
        last = self.db.execute("SELECT value FROM pickup_meta WHERE key='lastAt'").fetchone()
        require(last is not None, "missing_actual_upstream_frame")
        observed = datetime.fromtimestamp(float(last["value"]), ZoneInfo(self.config["timezone"]))
        day = observed.date().isoformat()
        count = sum(datetime.fromtimestamp(epoch(r["at"]), ZoneInfo(self.config["timezone"])).date().isoformat() == day
                    for r in self.db.execute("SELECT at FROM pickups"))
        pending = sum(not json.loads(r["value"]).get("armed", False) and
                      "pending" in json.loads(r["value"]).get("reason", "")
                      for r in self.db.execute("SELECT value FROM pickup_tracks"))
        return {"status": "provisional_tracking", "observed_at": observed.isoformat(),
                "observed_pickups": count, "observer_version": VERSION, "direction_sha256": self.policy,
                "device_id": self.config["deviceId"], "source_id": self.config["sourceId"],
                "actual_upstream_detections": True, "identity_pending_tracks": pending,
                "counts_are_sales": False, "physical_unique_count_certified": False}
