"""NYC land boundaries, OTP polylines and local walking-history lookups."""
import base64
import csv
import json
import math
import subprocess
from datetime import datetime, timedelta, time
from functools import lru_cache
from itertools import pairwise
from pathlib import Path
from zoneinfo import ZoneInfo

NY = ZoneInfo("America/New_York")
SOURCE = Path("data/raw/routing")
HISTORY = {"report_start": "2025-10-01", "report_end": "2026-09-30",
           "radius_m": 100, "source": "NYPD outdoor complaint records",
           "basis": "Estimated walking time by segment, matched to occurrence day or night"}


def valid_point(p):
    return (isinstance(p, list) and len(p) == 2
            and all(type(v) in (int, float) and -180 <= v <= 180 and math.isfinite(v) for v in p)
            and -74.27 <= p[0] <= -73.69 and 40.48 <= p[1] <= 40.93)


@lru_cache(maxsize=1)
def polygons():
    result = []
    for f in json.loads((SOURCE / "boroughs.geojson").read_bytes())["features"]:
        if f["geometry"]["type"] != "MultiPolygon":
            raise ValueError("Expected MultiPolygon")
        for rings in f["geometry"]["coordinates"]:
            xs, ys = zip(*rings[0])
            result.append(((min(xs), min(ys), max(xs), max(ys)), rings, f["properties"]["boroname"]))
    return result


def inside_ring(x, y, ring):
    inside = False
    for (x1, y1), (x2, y2) in pairwise(ring):
        if (y1 > y) != (y2 > y) and x < (x2-x1)*(y-y1)/(y2-y1) + x1:
            inside = not inside
    return inside


def borough(point):
    if valid_point(point):
        x, y = point
        for (west, south, east, north), rings, name in polygons():
            if (west <= x <= east and south <= y <= north and inside_ring(x, y, rings[0])
                    and not any(inside_ring(x, y, hole) for hole in rings[1:])):
                return name
    return None


def distance(a, b):
    # Local approximation for timing interpolation and checks only. SQL uses geography.
    return math.hypot(111195 * (a[0]-b[0]) * math.cos(math.radians((a[1]+b[1])/2)),
                      111195 * (a[1]-b[1]))


def decode(encoded):
    """OTP uses precision 5, signed deltas, latitude before longitude."""
    if not isinstance(encoded, str) or not 2 <= len(encoded) <= 240000:
        raise ValueError("Missing geometry")
    coords = []
    pos = [0, 0]
    axis = shift = value = 0
    for char in encoded:
        byte = ord(char) - 63
        if byte < 0 or byte > 63 or shift > 30:
            raise ValueError("Invalid polyline")
        value |= (byte & 31) << shift
        if byte & 32:
            shift += 5
            continue
        pos[axis] += ~(value >> 1) if value & 1 else value >> 1
        axis = 1 - axis
        value = shift = 0
        if axis == 0:
            point = [pos[1]/1e5, pos[0]/1e5]
            if not valid_point(point) or len(coords) >= 30000:
                raise ValueError("Outside service area")
            if not coords or point != coords[-1]:
                coords.append(point)
    if axis or shift or len(coords) < 2:
        raise ValueError("Truncated or empty polyline")
    return coords


def split_walk(coords, start, end):
    """Interpolate band changes along the line using cumulative distance and Unix seconds."""
    if not 0 < end-start <= 86400 or len(coords) < 2:
        raise ValueError("Invalid walk")
    lengths = [distance(a, b) for a, b in pairwise(coords)]
    total = sum(lengths)
    if total <= 0:
        raise ValueError("No length")
    day = datetime.fromtimestamp(start, NY).date()
    cuts = []
    while day <= datetime.fromtimestamp(end, NY).date():
        for hour in (6, 20):
            stamp = datetime.combine(day, time(hour), NY).timestamp()
            if start < stamp < end:
                cuts.append((stamp-start)/(end-start)*total)
        day += timedelta(days=1)
    band = int(not 6 <= datetime.fromtimestamp(start, NY).hour < 20)
    part = [coords[0]]
    walked = 0
    for (a, b), length in zip(pairwise(coords), lengths):
        while cuts and cuts[0] <= walked + length:
            fraction = (cuts.pop(0)-walked)/length
            cut = [a[i]+fraction*(b[i]-a[i]) for i in (0, 1)]
            if cut != part[-1]:
                part.append(cut)
            if len(part) > 1:
                yield band, part
            band = 1-band
            part = [cut]
        if b != part[-1]:
            part.append(b)
        walked += length
        if len(part) >= 32:
            yield band, part
            part = [b]
    if len(part) > 1:
        yield band, part


def verified_counts(response, expected):
    coverage, *totals = response
    if len(expected) != 4 or not all(expected) or coverage != expected:
        raise ValueError("Incomplete observation window")
    return totals


def report_totals(walks):
    """One statement per mode. No client SQL or coordinates in shell arguments."""
    expected = json.loads(Path("window.json").read_bytes())
    queries = ["trip.report_counts()"]
    for parts in walks:
        if not 1 <= len(parts) <= 1500:
            raise ValueError("Missing or oversized path")
        data = [{"band": band, "geometry": {"type": "LineString", "coordinates": line}}
                for band, line in parts]
        payload = base64.b64encode(json.dumps(data, allow_nan=False).encode()).decode("ascii")
        queries.append("trip.walk_history(convert_from(decode('" + payload + "','base64'),'UTF8')::jsonb)")
    sql = "SELECT json_build_array(" + ",".join(queries) + ");"
    cmd = ["psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1"]
    result = subprocess.run(cmd, input=sql, text=True, capture_output=True, timeout=8, check=True)
    totals = verified_counts(json.loads(result.stdout), expected)
    if len(totals) != len(walks):
        raise ValueError("Missing results")
    return totals


@lru_cache(maxsize=1)
def entrances():
    gates = {}
    with Path("data/raw/entrances_00.csv").open(encoding="utf-8-sig") as src:
        for row in csv.DictReader(src):
            point = [float(row["entrance_longitude"]), float(row["entrance_latitude"])]
            if not valid_point(point):
                continue
            for role, column in (("access", "entry_allowed"), ("exit", "exit_allowed")):
                if row[column] == "YES":
                    gates.setdefault((row["gtfs_stop_id"], role), []).append(point)
    return gates


def outdoor_walk(leg):
    """Trim the station end for analysis only. Preserve the original directions."""
    points = leg["geometry"]["coordinates"]
    start = datetime.fromisoformat(leg["start"]).timestamp()
    end = datetime.fromisoformat(leg["end"]).timestamp()
    role = leg["role"]
    if role == "walk":
        return points, start, end
    # Scan from the station towards the street, in either travel direction.
    path = points[::-1] if role == "access" else points
    lengths = [distance(a, b) for a, b in pairwise(path)]
    total = sum(lengths)
    station_id = leg["station_id"]
    candidates = entrances().get((station_id, role), [])
    walked = 0
    hits = []
    for i, ((a, b), length) in enumerate(zip(pairwise(path), lengths)):
        if walked > 250:
            break
        if not length:
            continue
        for gate in candidates:
            t = (distance(a, gate)**2 + length**2 - distance(b, gate)**2) / (2*length**2)
            t = min(1, max(0, t))
            foot = [x+t*(y-x) for x, y in zip(a, b)]
            offset = distance(foot, gate)
            tail = walked + length*t
            if offset <= 30 and tail <= 250:
                hits.append((offset, tail, i, foot, gate))
        walked += length
    if not hits:
        raise ValueError("Station threshold not located")
    offset, tail, i, foot, gate = min(hits)
    remaining = path[i+1:]
    if remaining[0] != foot:
        remaining = [foot] + remaining
    if total-tail < 1:
        raise ValueError("No measurable outdoor walk")
    leg["estimated_gate"] = {"coordinates": gate, "offset_m": round(offset, 1),
                             "excluded_m": round(tail, 1)}
    duration = (end-start)*tail/total
    if role == "access":
        return remaining[::-1], start, end-duration
    return remaining, start+duration, end


def walking_parts(legs):
    walks = [leg for leg in legs if leg["role"] in ("walk", "access", "exit")]
    if not walks or (any(leg["role"] == "ride" for leg in legs)
                     and [leg["role"] for leg in walks] != ["access", "exit"]):
        return []
    return [part for leg in walks for part in split_walk(*outdoor_walk(leg))]


def add_history(routes):
    pending = []
    for route in routes:
        route["history"] = {"status": "insufficient_data", "unique_reports": None}
        try:
            parts = walking_parts(route["legs"])
            if 1 <= len(parts) <= 1500:
                pending.append((route, parts))
        except (KeyError, IndexError, ValueError, TypeError, OSError, csv.Error):
            continue
    if not pending:
        return
    try:
        totals = report_totals([parts for _, parts in pending])
    except (KeyError, ValueError, TypeError, OSError, subprocess.SubprocessError):
        return
    for (route, parts), count in zip(pending, totals):
        if type(count) is int and count >= 0:
            route["history"] = {
                **HISTORY, "status": "available", "unique_reports": count,
                "bands": sorted({"night" if k else "day" for k, _ in parts}),
                "legs": [leg["role"] for leg in route["legs"]
                         if leg["role"] in ("walk", "access", "exit")]}
