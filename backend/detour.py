"""Explicit, single-pin walking detours. No location leaves the local OTP stack."""
import math
import time
from itertools import pairwise

import requests

from . import planner
from .spatial import NY, distance

RADIUS_M = 65
SEARCH_SECONDS = 3.0


def clearance(route, avoid):
    """Minimum distance in meters to the whole polyline, including segment interiors."""
    scale_x = 111195 * math.cos(math.radians(avoid[1]))
    previous = None
    nearest = math.inf
    for leg in route["legs"]:
        line = leg["geometry"]["coordinates"]
        if leg["role"] != "walk" or len(line) < 2:
            return 0.
        if previous and (previous[0] != line[0] or previous[1] != leg["start"]):
            return 0.
        previous = line[-1], leg["end"]
        for a, b in pairwise(line):
            x = (a[0]-avoid[0])*scale_x
            y = (a[1]-avoid[1])*111195
            dx = (b[0]-a[0])*scale_x
            dy = (b[1]-a[1])*111195
            length2 = dx*dx + dy*dy
            fraction = min(1., max(0., -(x*dx+y*dy)/length2)) if length2 else 0.
            nearest = min(nearest, math.hypot(x+fraction*dx, y+fraction*dy))
    return nearest if math.isfinite(nearest) else 0.


def pins(origin, destination, avoid):
    """Probe both sides of the flagged point, perpendicular to the trip direction."""
    scale_x = 111195 * math.cos(math.radians(avoid[1]))
    dx = (destination[0]-origin[0])*scale_x
    dy = (destination[1]-origin[1])*111195
    size = math.hypot(dx, dy)
    if size < 1:
        return
    for offset in (100, 160, 240, 320):
        for side in (-1, 1):
            yield [avoid[0]-side*offset*dy/size/scale_x,
                   avoid[1]+side*offset*dx/size/111195]


def detour(origin, destination, when, avoid):
    """Return verified walks outside a 65 m buffer, or an explicit unavailable reason."""
    if min(distance(point, avoid) for point in (origin, destination)) <= RADIUS_M:
        return planner.unavailable("no_detour")
    when = when.astimezone(NY)
    result = planner.plan("walking", origin, destination, when, alternatives=True)
    if result.get("status") != "ok":
        if result.get("reason") == "no_route":
            return planner.unavailable("no_detour")
        return result
    options = result["routes"]
    if not options:
        return planner.unavailable("no_detour")
    fastest = min(r["duration_s"] for r in options)
    limit = min(1.6*fastest, fastest+1800)

    def usable(route):
        return route["duration_s"] <= limit and clearance(route, avoid) > RADIUS_M

    # Existing choices are already distinct and have history and forecasts.
    walks = [r for r in options if usable(r)]
    if not walks:
        # Only retry when the normal planner did not find any usable walk.
        deadline = time.monotonic() + SEARCH_SECONDS
        failure = "no_detour"
        attempted = set()
        out_of_time = False
        for pin in pins(origin, destination, avoid):
            # Snapping to the middle of a block can create an out-and-back spur.
            # Ask OTP for a fresh, fully timed path via the junction instead.
            for attempt in range(2):
                if tuple(pin) in attempted or distance(pin, avoid) <= RADIUS_M:
                    break
                if time.monotonic() >= deadline:
                    out_of_time = True
                    break
                attempted.add(tuple(pin))
                try:
                    candidate = planner.via_walk(origin, pin, destination, when)
                    if usable(candidate):
                        walks.append(candidate)
                except planner.BacktrackingWalk as error:
                    if attempt == 0:
                        pin = error.junction
                        continue
                except requests.RequestException:
                    failure = "planner_unavailable"
                except (ValueError, KeyError, IndexError, TypeError, AttributeError, OverflowError):
                    pass
                break
            if walks or out_of_time:
                break
        if not walks:
            return planner.unavailable(failure)
        planner.add_history(walks)
        planner.add_forecasts(walks)
    walks.sort(key=lambda r: r["duration_s"])
    for route in walks:
        route["extra_s"] = route["duration_s"] - walks[0]["duration_s"]
    return {**result, "routes": walks}
