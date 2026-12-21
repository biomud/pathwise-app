"""Independent local OpenTripPlanner searches for walking and subway."""
import os
import csv
import io
import math
import time
import zipfile
from datetime import datetime
from functools import lru_cache

import requests

from .forecast import add_forecasts
from .spatial import NY, SOURCE, decode, distance, add_history

ENDPOINT = os.getenv("OTP_ENDPOINT","http://router.railway.internal:8080/otp/gtfs/v1")
MODES = {
    "walking": {"directOnly": True, "direct": ["WALK"]},
    "subway": {"transitOnly": True, "transit": {
        "access": ["WALK"], "egress": ["WALK"], "transfer": "WALK",
        "transit": [{"mode": "SUBWAY"}]}},
}
QUERY = """query Plan($origin: PlanLabeledLocationInput!, $destination: PlanLabeledLocationInput!, $time: OffsetDateTime!, $modes: PlanModesInput!) {
  planConnection(origin:$origin, destination:$destination, dateTime:{earliestDeparture:$time}, modes:$modes, first:6) {
    routingErrors { code description }
    edges { node { numberOfTransfers legs {
      mode distance headsign
      start { scheduledTime } end { scheduledTime }
      from { name stop { gtfsId } } to { name stop { gtfsId } }
      legGeometry { points }
      route { shortName }
      stopCalls { stopLocation { ... on Stop { name } } }
      steps { streetName distance relativeDirection absoluteDirection }
    } } }
  }
}"""


@lru_cache(maxsize=1)
def schedule():
    with zipfile.ZipFile(SOURCE / "subway.gtfs.zip") as z:
        def rows(file):
            return csv.DictReader(io.TextIOWrapper(z.open(file), encoding="utf-8-sig"))
        info = next(rows("feed_info.txt"))
        parents = {r["stop_id"]: r["parent_station"] or r["stop_id"] for r in rows("stops.txt")}
        return info, parents


def point(pair):
    return {"location": {"coordinate": {"latitude": pair[1], "longitude": pair[0]}}}


def query(mode, origin, destination, when, *, timeout=(2,16)):
    variables = {"origin": point(origin), "destination": point(destination),
                 "time": when.isoformat(), "modes": MODES[mode]}
    with requests.Session() as client:
        client.trust_env = False  # never forward local trip requests to an HTTP proxy
        response = client.post(ENDPOINT, json={"query": QUERY, "variables": variables},
                               timeout=timeout, allow_redirects=False)
        response.raise_for_status()
        doc = response.json()
    if doc.get("errors"):
        raise ValueError("Planner response error")
    return doc["data"]["planConnection"]


def scheduled(value):
    dt = datetime.fromisoformat(value["scheduledTime"])
    if dt.tzinfo is None:
        raise ValueError("Missing time zone")
    return dt.astimezone(NY)


def steps(raw):
    turns = []
    for step in raw:
        action = (step.get("relativeDirection") or "CONTINUE").replace("_", " ").lower()
        if action == "depart":
            action = "head " + (step.get("absoluteDirection") or "forward").lower()
        street = step.get("streetName") or "the path"
        turns.append({"instruction": f"{action.capitalize()} on {street}",
                      "distance_m": round(step["distance"])})
    return turns


def normalize(node, mode, origin, destination, when):
    raw = node["legs"]
    rides = [i for i, leg in enumerate(raw) if leg["mode"] == "SUBWAY"]
    if not raw or any(leg["mode"] not in ("WALK", "SUBWAY") for leg in raw):
        raise ValueError("Unsupported mode")
    if bool(rides) != (mode == "subway"):
        raise ValueError("Wrong mode")
    end = when
    legs = []
    walking_s = riding_s = walking_m = total_m = 0
    for i, item in enumerate(raw):
        start, finish = scheduled(item["start"]), scheduled(item["end"])
        seconds = round(finish.timestamp()-start.timestamp())
        meters = item["distance"]
        if (seconds < 0 or start.timestamp() < end.timestamp() or not math.isfinite(meters)
                or meters < 0 or finish.timestamp()-when.timestamp() > 86400):
            raise ValueError("Invalid itinerary")
        end = finish
        # A zero-length transfer may be represented by a single point.
        if item["mode"] == "WALK" and seconds == 0 and meters == 0:
            continue
        line = decode(item["legGeometry"]["points"])
        leg = {"start": start.isoformat(), "end": finish.isoformat(),
               "from": item["from"]["name"], "to": item["to"]["name"],
               "duration_s": seconds, "distance_m": round(meters),
               "geometry": {"type": "LineString", "coordinates": line}}
        total_m += meters
        if i in rides:
            stops = [s["stopLocation"]["name"] for s in item["stopCalls"]]
            leg.update(role="ride", line=item["route"]["shortName"],
                       direction=item["headsign"], stops=stops, timing="Scheduled")
            riding_s += seconds
        else:
            if not rides:
                role = "walk"
            elif i < rides[0]:
                role = "access"
            elif i > rides[-1]:
                role = "exit"
            else:
                role = "transfer"
            leg.update(role=role, steps=steps(item["steps"] or []))
            if role in ("access", "exit"):
                platform = raw[rides[0]]["from"] if role == "access" else raw[rides[-1]]["to"]
                stop = (platform.get("stop") or {}).get("gtfsId", "").split(":")[-1]
                leg["station_id"] = schedule()[1].get(stop)
            walking_s += seconds
            walking_m += meters
        legs.append(leg)
    if (not legs or distance(origin, legs[0]["geometry"]["coordinates"][0]) > 150
            or distance(destination, legs[-1]["geometry"]["coordinates"][-1]) > 150):
        raise ValueError("Endpoints too far from path")
    duration = round(end.timestamp()-when.timestamp())
    if duration <= 0:
        raise ValueError("No duration")
    return {"legs": legs, "arrival": end.isoformat(), "duration_s": duration,
            "walk_s": walking_s, "ride_s": riding_s, "wait_s": duration-walking_s-riding_s,
            "distance_m": round(total_m), "walk_m": round(walking_m),
            "transfers": node["numberOfTransfers"] if rides else 0,
            "environment_score": None, "score_status": "insufficient_data"}


def signature(route):
    # Later departures over the same path should not generate duplicate cards.
    return tuple((leg["role"], leg.get("line"), tuple(leg.get("stops", [])),
                  tuple(map(tuple, leg["geometry"]["coordinates"]))) for leg in route["legs"])


def unavailable(reason):
    return {"status": "unavailable", "reason": reason, "routes": []}


class BacktrackingWalk(ValueError):
    """First common vertex of the outgoing and returning portions of an invalid walk."""

    def __init__(self, junction):
        super().__init__("Backtracking walk")
        self.junction = junction


def via_walk(origin, via, destination, when, *, deadline=None):
    def timeout():
        if deadline is None:
            return .5, 1.5
        remaining = deadline - time.monotonic()
        if remaining <= .01:
            raise TimeoutError("Walk search budget reached")
        return min(.5, remaining / 4), min(1.5, remaining * .75)

    # Use both complete OTP legs. Never join disconnected street edges by drawing a line.
    first = query("walking", origin, via, when, timeout=timeout())["edges"][0]["node"]
    start = normalize(first, "walking", origin, via, when)
    stamp = datetime.fromisoformat(start["arrival"])
    second = query("walking", via, destination, stamp, timeout=timeout())["edges"][0]["node"]
    combined = normalize({"legs":first["legs"]+second["legs"]}, "walking", origin, destination, when)
    left, right = combined["legs"]
    a, b = [leg["geometry"]["coordinates"] for leg in (left,right)]
    if a[-1]!=b[0] or left["end"]!=right["start"]:
        raise ValueError("Disconnected walk")
    returning = set(map(tuple, b[1:]))
    for vertex in a[:-1]:
        if tuple(vertex) in returning:
            raise BacktrackingWalk(list(vertex))
    left.update(to=right["to"],end=right["end"],distance_m=combined["walk_m"],
                duration_s=combined["walk_s"],steps=left["steps"]+right["steps"])
    left["geometry"]["coordinates"] = a+b[1:]
    combined["legs"] = [left]
    return combined


def via_pins(origin, destination, direct):
    """First try both sides of the chord, then offset real points on the direct walk."""
    import numpy as np
    from ml.corridor import xy
    x,y = origin
    dx,dy = destination[0]-x,destination[1]-y
    # Keep long-trip probes within a few blocks of the corridor.
    fraction = min(.20, 450 / distance(origin, destination))
    for sign in (1, -1):
        yield [x+dx/2-sign*dy*fraction*111100/84400, y+dy/2+sign*dx*fraction*84400/111100]
    coords = np.asarray(direct["legs"][0]["geometry"]["coordinates"])
    points = xy(*coords.T)
    along = np.r_[0,np.linalg.norm(np.diff(points,axis=0),axis=1).cumsum()]
    vector = points[-1]-points[0]
    size = np.linalg.norm(vector)
    if size < 1:
        return
    normal = np.array([-vector[1],vector[0]])/size
    for fraction, lateral, cap in ((.5, .09, 140), (.34, .14, 220), (.66, .14, 220)):
        center = np.array([np.interp(fraction*along[-1],along,c) for c in points.T])
        for sign in (-1,1):
            u,v = center+sign*normal*np.clip(size*lateral, 65, cap)
            yield [float(u/84400-74),float(v/111100+40.7)]


WALK_SEARCH_SECONDS = 3.0
MAX_WALK_ATTEMPTS = 12
MAX_EXTRA_SECONDS = 900


def walk_samples(route):
    from scipy.spatial import cKDTree
    from ml.corridor import sample

    lines = [(0, leg["geometry"]["coordinates"]) for leg in route["legs"]]
    return cKDTree(sample(lines, 10)[0])


def overlap(left, right):
    """Reject a path mostly contained in another, in either direction."""
    return max(float((left.query(right.data)[0] < 30).mean()),
               float((right.query(left.data)[0] < 30).mean()))


def add_walk_choices(options, origin, destination, when):
    """Search real OTP walks under one deadline, preserving the direct option."""
    from collections import Counter

    rejected = Counter()
    attempted = set()
    endpoints = {tuple(round(value, 5) for value in point) for point in (origin, destination)}
    timed_out = False

    def summary(reason):
        return {"reason_code": reason if len(options) == 1 else None,
                "attempts": len(attempted), "rejected": dict(rejected)}

    if not 250 <= distance(origin, destination) <= 10000:
        return summary("outside_search_range")
    deadline = time.monotonic() + WALK_SEARCH_SECONDS
    direct = min(options, key=lambda route: route["duration_s"])
    base = walk_samples(direct)
    fastest = direct["duration_s"]
    limit = min(fastest * 1.6, fastest + MAX_EXTRA_SECONDS)
    candidates = []

    def consider(route):
        if route["duration_s"] > limit:
            rejected["too_slow"] += 1
            return
        tree = walk_samples(route)
        shared = overlap(base, tree)
        if shared > .75:
            rejected["overlap"] += 1
            return
        candidates.append((route, tree, shared))

    # An engine can return several direct walks, including near duplicates.
    for route in options:
        if route is not direct:
            consider(route)

    for index, pin in enumerate(via_pins(origin, destination, direct)):
        if len(attempted) >= MAX_WALK_ATTEMPTS or time.monotonic() >= deadline:
            timed_out = True
            break
        # Skip probes for a complete direct set. Otherwise try both sides first.
        if index >= 2 or not attempted:
            quick = [tree for route, tree, _ in candidates if route["duration_s"] <= fastest + 300]
            if len(quick) >= 2 and any(overlap(quick[0], other) <= .75 for other in quick[1:]):
                break
        for retry in range(2):
            if len(attempted) >= MAX_WALK_ATTEMPTS or time.monotonic() >= deadline:
                timed_out = True
                break
            key = tuple(round(value, 5) for value in pin)
            if key in attempted or key in endpoints:
                break
            attempted.add(key)
            try:
                consider(via_walk(origin, pin, destination, when, deadline=deadline))
            except BacktrackingWalk as error:
                rejected["backtrack"] += 1
                if not retry:
                    pin = error.junction
                    continue
            except TimeoutError:
                timed_out = True
                rejected["timeout"] += 1
            except requests.RequestException:
                rejected["provider"] += 1
            except (ValueError, KeyError, TypeError, AttributeError, OverflowError, IndexError):
                rejected["invalid_walk"] += 1
            break

    # Never let a slow early probe consume a slot that a later, faster walk needs.
    options[:] = [direct]
    selected = []
    for route, tree, _ in sorted(candidates, key=lambda item: (item[0]["duration_s"], item[2])):
        if len(options) == 3:
            rejected["card_limit"] += 1
        elif any(overlap(tree, previous) > .75 for previous in selected):
            rejected["overlap"] += 1
        else:
            options.append(route)
            selected.append(tree)
    if timed_out:
        return summary("search_budget_reached")
    if rejected["provider"]:
        return summary("search_unavailable")
    return summary("no_distinct_alternative")


def plan(mode, origin, destination, when, alternatives=False):
    when = when.astimezone(NY)
    feed = {}
    if mode == "subway":
        try:
            info, _ = schedule()
            if not info["feed_start_date"] <= when.strftime("%Y%m%d") <= info["feed_end_date"]:
                return unavailable("outside_schedule")
            feed = {"timing": "Scheduled", "feed_version": info["feed_version"]}
        except (OSError, KeyError, ValueError, zipfile.BadZipFile, StopIteration):
            return unavailable("schedule_unavailable")
    try:
        result = query(mode, origin, destination, when)
        edges = result["edges"]
        if not isinstance(edges, list):
            return unavailable("planner_unavailable")
        errors = result.get("routingErrors") or []
        if not edges:
            codes = {err.get("code") for err in errors}
            if codes == {"WALKING_BETTER_THAN_TRANSIT"}:
                return unavailable("walking_preferred_for_short_trip")
            if codes == {"OUTSIDE_SERVICE_PERIOD"}:
                return unavailable("outside_schedule")
            if codes.intersection({"LOCATION_NOT_FOUND", "OUTSIDE_BOUNDS"}):
                return unavailable("endpoint_unreachable")
            if codes and not codes.issubset({"NO_TRANSIT_CONNECTION", "NO_TRANSIT_CONNECTION_IN_SEARCH_WINDOW",
                                             "NO_STOPS_IN_RANGE", "NO_DIRECT_MODE_CONNECTION",
                                             "WALKING_BETTER_THAN_TRANSIT"}):
                return unavailable("planner_unavailable")
            return unavailable("no_route")
        if errors:
            feed["partial"] = True
    except (requests.RequestException, ValueError, KeyError, TypeError, AttributeError):
        return unavailable("planner_unavailable")
    options = []
    for edge in edges:
        try:
            options.append(normalize(edge["node"], mode, origin, destination, when))
        except (KeyError, TypeError, ValueError, AttributeError, OverflowError, IndexError):
            continue
    if not options:
        return unavailable("incomplete_itinerary")
    if alternatives and mode == "walking":
        try:
            feed["choice_search"] = add_walk_choices(options, origin, destination, when)
        except (ImportError, ValueError, IndexError):
            feed["choice_search"] = {"reason_code": "search_unavailable", "attempts": 0,
                                     "rejected": {}}
    distinct = {}
    for route in sorted(options, key=lambda r: r["duration_s"]):
        distinct.setdefault(signature(route), route)
    routes = list(distinct.values())[:3]
    if "choice_search" in feed and len(routes) > 1:
        feed["choice_search"]["reason_code"] = None
    for route in routes:
        route["extra_s"] = route["duration_s"] - routes[0]["duration_s"]
    add_history(routes)
    add_forecasts(routes)
    return {"status": "ok", **feed, "routes": routes}
