from pathlib import Path
from flask import send_from_directory, abort
import re
import secrets
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from threading import BoundedSemaphore

import requests
from flask import Flask, jsonify, request
from werkzeug.exceptions import BadRequest, RequestEntityTooLarge

from .detour import detour
from .incidents import bp as incidents
from .reports import bp as reports
from .weather import bp as weather
from .viewer import bp as viewer
from .planner import MODES, plan, unavailable
from .spatial import NY, borough, distance

app = Flask(__name__, static_folder=None)
app.register_blueprint(viewer)
app.register_blueprint(incidents)
app.register_blueprint(reports)
app.register_blueprint(weather)
# A random browser session counts feedback only on the local reports endpoints.
app.config.update(SECRET_KEY=secrets.token_bytes(32), SESSION_COOKIE_NAME="pathwise_reports",
                  SESSION_COOKIE_PATH="/api/reports", SESSION_COOKIE_SAMESITE="Strict",
                  MAX_CONTENT_LENGTH=4096, SESSION_COOKIE_SECURE=True)
CAPACITY = BoundedSemaphore(2)
SEARCH = "https://geosearch.planninglabs.nyc/v2/autocomplete"


def departure(text):
    if text is None:
        return datetime.now(NY).replace(microsecond=0)
    if not isinstance(text, str) or not re.fullmatch(
            r"\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?(?:[+-]\d\d:\d\d)?", text):
        raise ValueError("invalid_departure")
    try:
        value = datetime.fromisoformat(text)
        if not 1970 <= value.year <= 2100:
            raise ValueError
    except ValueError:
        raise ValueError("invalid_departure") from None
    local = value.replace(tzinfo=None)
    choices = {}
    for fold in (0, 1):
        guess = local.replace(tzinfo=NY, fold=fold)
        if datetime.fromtimestamp(guess.timestamp(), NY).replace(tzinfo=None) == local:
            choices[guess.utcoffset()] = guess
    if not choices:
        raise ValueError("nonexistent_local_time")
    if value.tzinfo is not None:
        if value.utcoffset() not in choices:
            raise ValueError("invalid_new_york_offset")
        return choices[value.utcoffset()]
    if len(choices) > 1:
        raise ValueError("ambiguous_local_time")
    return next(iter(choices.values()))


@app.after_request
def privacy(response):
    response.headers["Cache-Control"] = "no-store"
    return response


@app.errorhandler(BadRequest)
@app.errorhandler(RequestEntityTooLarge)
def invalid(error):
    return jsonify(error="invalid_request"), error.code


def body():
    obj = request.get_json(silent=True)
    if not isinstance(obj, dict):
        raise BadRequest()
    return obj


@app.get("/health")
def health():
    return jsonify(api="ok", timezone=NY.key, scoring="client_preference_only", forecast_policy="validated_report_activity_preview")


@app.post("/api/search")
def search():
    data = body()
    text = data.get("text")
    if set(data) != {"text"} or not isinstance(text, str) or not 3 <= len(text.strip()) <= 140:
        return jsonify(error="enter_3_to_140_characters"), 400
    try:
        response = requests.get(SEARCH, params={"text": text.strip(), "size": 6},
                                timeout=(3, 6), allow_redirects=False)
        response.raise_for_status()
        places = []
        for f in response.json()["features"][:6]:
            coords = f["geometry"]["coordinates"]
            area = borough(coords)
            props = f["properties"]
            label = props.get("label") or props.get("name")
            if area and isinstance(label, str):
                places.append({"label": label, "borough": area, "coordinates": coords})
        return jsonify(places=places, source="NYC Planning GeoSearch")
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return jsonify(error="search_unavailable"), 503


def one_mode(mode, origin, destination, when, alternatives, avoid=None):
    try:
        if avoid is not None:
            return detour(origin, destination, when, avoid)
        return plan(mode, origin, destination, when, alternatives=alternatives) if alternatives else plan(mode, origin, destination, when)
    except Exception as error:
        # A failure in a provider or adapter must not erase the other mode.
        app.logger.warning("%s failed (%s)", mode, type(error).__name__)
        return unavailable("planner_unavailable")


@app.post("/api/routes")
def routes():
    data = body()
    if data.keys() - {"origin", "destination", "depart_at", "alternatives", "avoid"}:
        return jsonify(error="unknown_request_field"), 400
    alternatives = data.get("alternatives", False)
    if not isinstance(alternatives, bool):
        return jsonify(error="invalid_alternatives"), 400
    a, b = data.get("origin"), data.get("destination")
    try:
        areas = [borough(a), borough(b)]
        if "avoid" in data and not borough(data["avoid"]):
            return jsonify(error="invalid_pin"), 400
    except (OSError, KeyError, ValueError, TypeError):
        return jsonify(error="boundary_unavailable"), 503
    if not all(areas):
        return jsonify(error="use_nyc_longitude_latitude"), 400
    if distance(a, b) < 1:
        return jsonify(error="choose_distinct_endpoints"), 400
    try:
        when = departure(data.get("depart_at"))
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    if not CAPACITY.acquire(blocking=False):
        return jsonify(error="try_again"), 503
    try:
        if "avoid" in data:
            results = {"walking": one_mode("walking", a, b, when, True, data["avoid"]),
                       "subway": unavailable("walking_only")}
        else:
            with ThreadPoolExecutor(max_workers=2) as pool:
                jobs = {mode: pool.submit(one_mode, mode, a, b, when, alternatives and mode=="walking") for mode in MODES}
                results = {mode: job.result() for mode, job in jobs.items()}
    finally:
        CAPACITY.release()
    return jsonify(depart_at=when.isoformat(), timezone=NY.key, boroughs=areas, **results,
                   attribution=["© OpenStreetMap contributors", "MTA regular subway GTFS",
                                "NYC Open Data", "NY State Open Data"],
                   history_note="Historical reports near walking paths only. Station limits are "
                                "estimated. Counts depend on walking distance and reporting. "
                                "Alerts are separate. The forecast cannot predict personal harm.")


DIST = Path.cwd() / "frontend/dist"


@app.get("/")
def index():
    return send_from_directory(DIST, "index.html")


@app.get("/assets/<path:filename>")
def assets(filename):
    return send_from_directory(DIST / "assets", filename)


@app.get("/pathwise.svg")
def icon():
    return send_from_directory(DIST, "pathwise.svg")


@app.get("/layers/<name>")
def layer(name):
    if name not in ("landmarks.geojson", "entrances.geojson"):
        abort(404)
    return send_from_directory(Path.cwd() / "data/processed/layers", name)
