"""Recent NOAA CO-OPS and NWS observations near the starting borough, independent of routing."""
from datetime import datetime, timedelta, timezone
import json
from threading import Lock
from time import monotonic

import requests
from flask import Blueprint, jsonify, request

bp = Blueprint("weather", __name__)
SOURCE = "National Weather Service"
STATIONS = {"KNYC": "Central Park", "KLGA": "LaGuardia Airport",
            "KJFK": "JFK Airport", "KEWR": "Newark Liberty Airport"}
# First two NWS stations for each public reference in docs/22. No trip coordinates.
CANDIDATES = {
    "Manhattan": ("KNYC", "KLGA"),
    "Brooklyn": ("KNYC", "KLGA"),
    "Queens": ("KLGA", "KJFK"),
    "Bronx": ("KNYC", "KLGA"),
    "Staten Island": ("KEWR", "KNYC"),
}
MAX_AGE = timedelta(minutes=18)
PREFER_RECENT = timedelta(minutes=15)
BAD_READING = (requests.RequestException, ValueError, KeyError, TypeError, AttributeError,
               IndexError, OverflowError, RecursionError)
# CO-OPS station areas are fixed in advance. Never send a trip or user location.
COAST = {"8518750": "The Battery", "8516945": "Kings Point", "8530973": "Robbins Reef"}
COAST_BY_BOROUGH = {"Manhattan":"8518750", "Brooklyn":"8518750", "Bronx":"8516945",
                    "Queens":"8516945", "Staten Island":"8530973"}
COAST_SOURCE = "NOAA CO-OPS"


def _coast_row(code, product):
    url = ("https://api.tidesandcurrents.noaa.gov/api/prod/datagetter"
           "?product=" + product + "&application=PathWiseNYC&date=latest&station="
           + code + "&time_zone=gmt&units=english&format=json")
    data = _json(url, "application/json")
    if data["metadata"]["id"] != code or len(data["data"]) != 1:
        raise ValueError("Unexpected NOAA station")
    return data["data"][0]


def _coast(code):
    item = _coast_row(code, "air_temperature")
    stamp = datetime.strptime(item["t"], "%Y-%m-%d %H:%M").replace(tzinfo=timezone.utc)
    wind = None
    try:
        row = _coast_row(code, "wind")
        speed = float(row["s"])
        if (row["t"] == item["t"] and row["f"] == "0,0" and not isinstance(row["s"], bool)
                and 0 <= speed <= 200):
            wind = f"{speed * 1.15078:.0f} mph"
    except BAD_READING:
        pass
    checked = _now()
    temp = float(item["v"])
    if (item["f"] != "0,0,0" or isinstance(item["v"], bool)
            or not -65 <= temp <= 140 or not checked - MAX_AGE < stamp <= checked):
        raise ValueError("Invalid NOAA observation")
    return dict(source=COAST_SOURCE, station=code, area=COAST[code],
                observed_at=stamp.isoformat(), checked_at=checked.isoformat(),
                expires_at=(stamp+MAX_AGE).isoformat(), temp_f=temp,
                humidity=None, summary=None, wind=wind)


HEADERS = {"User-Agent": "PathWiseNYC/1.0 (NYC walking planner classroom prototype)",
           "Accept": "application/geo+json"}
_cache = {}
_locks = {code: Lock() for code in (*STATIONS, *COAST)}


def _now():
    return datetime.now(timezone.utc).replace(microsecond=0)


def _fetch(code):
    url = f"https://api.weather.gov/stations/{code}/observations/latest"
    return _json(url, HEADERS["Accept"])["properties"]


def _json(url, accept):
    with requests.get(url, headers={**HEADERS, "Accept":accept}, timeout=(1.5, 2.5), allow_redirects=False, stream=True) as r:
        if r.status_code != 200:
            raise ValueError("Weather request failed")
        payload = bytearray()
        for part in r.iter_content(65536):
            payload.extend(part)
            if len(payload) > 256 * 1024:
                raise ValueError("Oversize weather response")
    return json.loads(payload)


def _reading(row, key, unit, low, high):
    measurement = row.get(key)
    if not isinstance(measurement, dict) or measurement.get("unitCode") != "wmoUnit:" + unit:
        return None
    if measurement.get("qualityControl") in ("X", "B", "Q"):
        return None
    value = measurement.get("value")
    return value if type(value) in (int, float) and low <= value <= high else None


def _observation(code, row):
    expected = "https://api.weather.gov/stations/" + code
    if row.get("station") != expected or row.get("stationId", code) != code:
        raise ValueError("Wrong observation station")
    stamp = datetime.fromisoformat(row["timestamp"].replace("Z", "+00:00"))
    if stamp.tzinfo is None:
        raise ValueError("Missing time zone")
    observed = stamp.astimezone(timezone.utc)
    checked = _now()
    temp = _reading(row, "temperature", "degC", -70, 60)
    if temp is None or not checked - MAX_AGE < observed <= checked:
        raise ValueError("Invalid or stale observation")
    humidity = _reading(row, "relativeHumidity", "percent", 0, 100)
    speed = _reading(row, "windSpeed", "km_h-1", 0, 400)
    angle = _reading(row, "windDirection", "degree_(angle)", 0, 360)
    wind = None
    if speed is not None:
        wind = f"{speed / 1.609344:.0f} mph"
        if speed and angle is not None:
            direction = ("N", "NE", "E", "SE", "S", "SW", "W", "NW")[int((angle + 22.5) / 45) % 8]
            wind = direction + " " + wind
    text = row.get("textDescription")
    summary = text.strip()[:120] if isinstance(text, str) else None
    return dict(source=SOURCE, station=code, area=STATIONS[code], observed_at=observed.isoformat(),
                checked_at=checked.isoformat(), expires_at=(observed + MAX_AGE).isoformat(),
                temp_f=round(temp * 1.8 + 32, 1), summary=summary or None, wind=wind,
                humidity=round(humidity) if humidity is not None else None)


def _station(code):
    # A shared station gets one fetch per interval, including simultaneous borough requests.
    with _locks[code]:
        deadline, data = _cache.get(code, (0, None))
        if monotonic() >= deadline or (data and datetime.fromisoformat(data["expires_at"]) <= _now()):
            try:
                data = _coast(code) if code in COAST else _observation(code, _fetch(code))
            except BAD_READING:
                data = None
            _cache[code] = (monotonic() + (120 if data else 60), data)
        if data and datetime.fromisoformat(data["expires_at"]) > _now():
            return data
    return None


def _nearby(borough):
    coastal = _station(COAST_BY_BOROUGH[borough])
    if coastal:
        return coastal
    first, second = CANDIDATES[borough]
    preferred = _station(first)
    if (preferred and preferred["summary"]
            and _now() - datetime.fromisoformat(preferred["observed_at"]) <= PREFER_RECENT):
        return preferred
    backup = _station(second)
    # An older reading can expire during the second call. Never mix stations' fields.
    now = _now()
    fresh = [row for row in (preferred, backup)
             if row and datetime.fromisoformat(row["expires_at"]) > now]
    return max(fresh, key=lambda row: (datetime.fromisoformat(row["observed_at"]),
                                      bool(row["summary"])), default=None)


@bp.get("/api/weather")
def weather():
    borough = request.args.get("borough")
    if (set(request.args) != {"borough"} or len(request.args.getlist("borough")) != 1
            or borough not in CANDIDATES):
        return jsonify(error="invalid_borough"), 400
    data = _nearby(borough)
    if data is None:
        return jsonify(borough=borough, source=None, status="unavailable", station=None,
                       area=None, observed_at=None, checked_at=None, expires_at=None,
                       temp_f=None, summary=None, wind=None, humidity=None), 503
    return jsonify(borough=borough, status="ok", **data)
