"""Read-only city feeds. A trip, map viewport or user report never enters a provider request."""
from collections import defaultdict
import csv
from datetime import datetime, timezone, timedelta
from email.utils import parsedate_to_datetime
from functools import lru_cache
from hashlib import sha256
from html.parser import HTMLParser
import json
import math
from pathlib import Path
import re
import threading
import time
from xml.etree import ElementTree as ET

import requests
from flask import Blueprint, jsonify, request

from .spatial import borough, valid_point, distance

bp = Blueprint("incidents", __name__)
RSS = "https://feeds.everbridge.net/feeds/453003085617722/rss/rss.xml"
CAP = "https://feeds.everbridge.net/feeds/453003085617722/cap/"
CITY = "https://a858-nycnotify.nyc.gov/notifynyc/"
UTC = timezone.utc


def _now():
    return datetime.now(UTC).replace(microsecond=0)


def _iso(stamp):
    return stamp.isoformat() if stamp else None


def _date(value):
    if not value:
        return None
    if not isinstance(value, str):
        raise ValueError("Invalid timestamp")
    try:
        dt = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        dt = parsedate_to_datetime(value.strip())
    if dt.tzinfo is None:
        raise ValueError("Missing timezone")
    return dt.astimezone(UTC)


class _PlainText(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts = []

    def handle_data(self, data):
        self.parts.append(data)


def _text(raw, limit=500):
    parser = _PlainText()
    parser.feed(raw[:4096])
    parser.close()
    return " ".join(" ".join(parser.parts).split())[:limit]


def _entry(source, identity, title, description, updated, expires, geometry):
    digest = sha256(identity.encode()).hexdigest()[:24]
    return dict(id=source + "-" + digest, source=source, title=title, description=description,
                updated_at=_iso(updated), expires_at=_iso(expires), geometry=geometry,
                url=CITY if source == "notify" else None)


def _tag(node):
    return node.tag.split("}")[-1]


def _field(item, name, fallback=""):
    for node in item.iter():
        if _tag(node) == name and node.text and node.text.strip():
            return node.text.strip()
    return fallback


SHAPES = {"point", "polygon", "circle", "box", "line"}


def _circle(text):
    # CAP 1.2 section 3.2.4 uses a latitude,longitude pair and a radius in km.
    try:
        center, radius = text.split()
        lat, lon = map(float, center.split(","))
        meters = float(radius) * 1000
    except ValueError:
        return None
    if not valid_point([lon, lat]) or not 0 <= meters <= 60000:
        return None
    if meters == 0:
        return dict(type="Point", coordinates=[lon, lat])
    dx = meters / (111195 * math.cos(math.radians(lat)))
    dy = meters / 111195
    ring = [[lon + dx*math.cos(i*math.tau/96), lat + dy*math.sin(i*math.tau/96)] for i in range(96)]
    return dict(type="Polygon", coordinates=[ring + [ring[0]]])


def _location(item):
    # CAP and GeoRSS use latitude first. Only a single explicit shape is suitable.
    shapes = [e for e in item.iter() if _tag(e) in SHAPES]
    if len(shapes) != 1 or not shapes[0].text:
        return None
    node = shapes[0]
    if _tag(node) == "circle":
        if "opengis.net" in node.tag or "georss" in node.tag:
            return None
        return _circle(node.text.strip())
    tokens = node.text.replace(",", " ").split()
    if len(tokens) % 2 or not 2 <= len(tokens) <= 4096:
        return None
    try:
        coords = [[float(x), float(y)] for y, x in zip(tokens[::2], tokens[1::2])]
    except ValueError:
        return None
    if not all(valid_point(p) for p in coords):
        return None
    if _tag(node) == "point" and len(coords) == 1:
        return dict(type="Point", coordinates=coords[0])
    if _tag(node) == "line" and len(set(map(tuple, coords))) >= 2:
        return dict(type="LineString", coordinates=coords)
    if _tag(node) == "box" and len(coords) == 2:
        (west, south), (east, north) = coords
        if west < east and south < north:
            return dict(type="Polygon", coordinates=[[coords[0], [east, south], coords[1], [west, north], coords[0]]])
    if (_tag(node) == "polygon" and len(coords) >= 4 and coords[0] == coords[-1]
            and len(set(map(tuple, coords))) >= 3):
        return dict(type="Polygon", coordinates=[coords])
    return None


def _english(item):
    # The NYCEM RSS feed tags each translation in its author field.
    language = _field(item, "language").lower()
    author = _field(item, "author") or _field(item, "senderName")
    label = re.search(r"\[([^]]+)\]", author)
    if label and label[1].strip().lower() != "english":
        return False
    if language:
        return language.split("-")[0] == "en"
    if label:
        return True
    # Fail closed for unlabelled headlines with no known English subject.
    title = _field(item, "headline") or _field(item, "title")
    return bool(re.search(r"\b(closure|closed|reopened|warning|advisory|emergency|"
                          r"disruption|evacuation|delay|fire|flooding|outage|suspension)\b", title, re.I))


BOROUGHS = {
    "MANHATTAN": "1", "MN": "1", "BRONX": "2", "BX": "2", "BROOKLYN": "3",
    "BK": "3", "QUEENS": "4", "QN": "4", "STATEN ISLAND": "5", "SI": "5"
}
ABBREVIATIONS = dict(
    STREET="ST", AVENUE="AVE", AV="AVE", BOULEVARD="BLVD", ROAD="RD", DRIVE="DR",
    PLACE="PL", SQUARE="SQ", PARKWAY="PKWY", EXPRESSWAY="EXPY", HIGHWAY="HWY",
    LANE="LN", COURT="CT", TERRACE="TER", NORTH="N", SOUTH="S", EAST="E", WEST="W",
    FIRST="1", SECOND="2", THIRD="3", FOURTH="4", FIFTH="5", SIXTH="6", SEVENTH="7",
    EIGHTH="8", NINTH="9", TENTH="10", ELEVENTH="11", TWELFTH="12")


@lru_cache(maxsize=1)
def _streets():
    """Street endpoints keyed by borough and name. Load only for a text intersection."""
    index = defaultdict(set)
    directory = Path(__file__).resolve().parents[1] / "data/raw"
    for path in sorted(directory.glob("streets_[0-9][0-9].csv")):
        with path.open(encoding="utf-8-sig") as src:
            for row in csv.DictReader(src):
                name = " ".join(row["full_street_name"].upper().split())
                shape = row["the_geom"]
                if not name or row["status"] != "2" or not shape.startswith("MULTILINESTRING (("):
                    continue
                for part in shape.removeprefix("MULTILINESTRING ((").removesuffix("))").split("), ("):
                    for xy in (part.partition(",")[0], part.rpartition(",")[2]):
                        point = [round(float(v), 6) for v in xy.split()]
                        if valid_point(point):
                            index[row["boroughcode"], name].add(tuple(point))
    return index


def _street(code, words, *, suffix=False):
    for length in range(len(words), 0, -1):
        name = " ".join(words[-length:] if suffix else words[:length])
        points = _streets().get((code, name))
        if points:
            # Never drop an explicit direction to make an unmatched address fit.
            if suffix and length < len(words) and words[-length-1] in {"E", "W", "N", "S"}:
                return None
            return points


def _crossing(title, body):
    """Accept a single named intersection in a stated borough, including split carriageways."""
    codes = {BOROUGHS[b] for b in re.findall(r"\b(?:MANHATTAN|BRONX|BROOKLYN|QUEENS|STATEN ISLAND)\b",
                                             (title + " " + body).upper())}
    codes.update(BOROUGHS[b] for b in re.findall(r"\((MN|BX|BK|QN|SI)\)", title.upper()))
    if len(codes) != 1:
        return None
    code = codes.pop()
    body = re.sub(r"\b(\d+)(?:ST|ND|RD|TH)\b", r"\1", (title + " | " + body).upper())
    body = re.sub(r"\b(?:HAVE|HAS|IS|ARE) (?:BEEN )?(?:CLOSED|REOPENED)\b", "", body)
    words = [ABBREVIATIONS.get(w, w) for w in re.findall(r"[A-Z0-9]+|[&|]", body)]
    hits = set()
    for i, word in enumerate(words):
        if word not in ("AND", "AT", "&", "NEAR") or not i or i == len(words)-1:
            continue
        left = _street(code, words[max(0, i-6):i], suffix=True)
        right = _street(code, words[i+1:i+7])
        if left and right and left is not right:
            hits.update(left & right)
    # Reject distant repeats. Use an actual shared node, never a borough centroid.
    if not hits or len(hits) > 12:
        return None
    radius, point = min((max(distance(a, b) for b in hits), a) for a in hits)
    if radius <= 55:
        return dict(type="Point", coordinates=list(point))


def _notice(item, now):
    if (_field(item, "status", "Actual") != "Actual" or _field(item, "scope", "Public") != "Public"
            or _field(item, "msgType", "Alert") not in ("Alert", "Update")):
        return None
    title = _text(_field(item, "headline") or _field(item, "title") or _field(item, "event"), 120)
    if not title:
        raise ValueError("No notice title")
    stamp = _date(_field(item, "sent") or _field(item, "pubDate"))
    if not stamp:
        raise ValueError("Undated notice")
    if not _english(item):
        return None
    title = re.sub(r"^Notify NYC\s*[-–:]\s*", "", title, flags=re.I)
    description = _text(_field(item, "description"), 1500)
    description = re.split(r"To view this message in ", description, flags=re.I)[0].strip()
    description = re.sub(r"^Notification issued [\d/-]+ at [\d:]+ [AP]M\.\s*", "", description, flags=re.I)
    effective = _date(_field(item, "onset") or _field(item, "effective")) or stamp
    expires = _date(_field(item, "expires")) or stamp + timedelta(hours=6)
    if not effective <= now < expires or stamp > now + timedelta(minutes=2):
        return None
    key = _field(item, "identifier") or _field(item, "guid") or title + _iso(stamp)
    geometry = _location(item)
    row = _entry("notify", key, title, description, stamp, expires, geometry)
    if not geometry and not any(_tag(e) in SHAPES for e in item.iter()):
        try:
            row["geometry"] = _crossing(title, description)
        except (KeyError, ValueError, csv.Error, OSError):
            pass  # A missing local index must never suppress authoritative shapes.
        if row["geometry"]:
            row["approximate"] = True
    return row


class _OldFeed(ValueError):
    pass


def _xml(payload):
    xml = payload.decode("utf-8-sig")
    if "\x00" in xml or "<!DOCTYPE" in xml.upper() or "<!ENTITY" in xml.upper():
        raise ValueError("Unsupported XML declaration")
    return ET.fromstring(xml)


def _cap_url(item):
    # Construct only a fixed provider path from the official enclosure format.
    guid = _field(item, "guid")
    attachment = item.find("enclosure")
    if not guid.isdecimal() or attachment is None or not _english(item):
        return None
    path = attachment.get("url", "")
    if path.startswith(CAP) and re.fullmatch(r"[0-9a-f]{24}\.xml", path[len(CAP):]):
        return path


def _cap_details(item, url):
    try:
        detail = _xml(_fetch(url))
        if _tag(detail) == "alert" and _field(detail, "identifier") == _field(item, "guid"):
            if not any(_tag(e) in SHAPES for e in detail.iter()):
                detail.extend(e for e in item.iter() if _tag(e) in SHAPES)
            return detail
    except (ValueError, ET.ParseError, requests.RequestException, OSError):
        pass
    return item


def _road_key(title, location):
    # Keep different named roads separate even if they meet at the same intersection.
    subject = re.search(r"\b(?:closure|closed|reopened)\s*[-–:]\s*(.+)$", title, re.I)
    road = re.sub(r" *\([A-Z]{2}\)$", "", subject[1].upper()) if subject else ""
    return location, road


def _active_notices(notices):
    reopened = {}
    active = {}
    for row in sorted(notices, key=lambda r: r["updated_at"], reverse=True):
        title = row["title"].lower()
        body = row["description"].lower()
        location = json.dumps(row["geometry"]) if row["geometry"] else None
        # NYCEM also publishes a reopening as a fresh Alert with a different GUID.
        # Never cancel a different event just because it shares the same corner.
        if (re.search(r"^(?:road|street|roadway|bridge|tunnel|highway) reopened\b", title)
                or re.search(r"\ball lanes\b[^.]{0,140}\b(?:have|are) (?:now )?(?:open|reopened)\b", body)):
            if location:
                reopened.setdefault(_road_key(title, location), row["updated_at"])
            continue
        if re.search(r"^(?:all clear|cancellation|cancelled|canceled|resolved)\b", title):
            continue
        key = (title, body, location) if location else row["id"]
        active.setdefault(key, row)
    for row in active.values():
        cleared = reopened.get(_road_key(row["title"], json.dumps(row["geometry"])))
        if (cleared and cleared >= row["updated_at"]
                and re.search(r"\b(?:road|street|roadway|bridge|tunnel|highway|lane) (?:closure|closed)\b",
                              row["title"], re.I)):
            continue
        yield row


def parse_notify(payload, now, *, details=False):
    channel = _xml(payload).find("channel")
    if channel is None or "Notify NYC" not in channel.findtext("title", ""):
        raise ValueError("Missing RSS channel")
    built = _date(channel.findtext("lastBuildDate") or channel.findtext("pubDate"))
    if built and not now - timedelta(minutes=15) <= built <= now + timedelta(minutes=2):
        raise _OldFeed("Feed clock is stale")
    notices = {}
    withdrawn = set()
    malformed = 0
    items = channel.findall("item")
    remaining = 3 if details else 0
    for item in items:
        url = _cap_url(item) if remaining else None
        if url:
            remaining -= 1
            item = _cap_details(item, url)
        try:
            if (_field(item, "status", "Actual") == "Actual" and _field(item, "scope", "Public") == "Public"
                    and _field(item, "msgType") in ("Cancel", "Update")):
                stamp = _date(_field(item, "sent") or _field(item, "pubDate"))
                effective = _date(_field(item, "effective")) or stamp
                if stamp and stamp <= now and effective <= now:
                    for ref in _field(item, "references").split():
                        parts = ref.split(",")
                        if len(parts) == 3:
                            withdrawn.add(parts[1])
            row = _notice(item, now)
        except (ValueError, OverflowError, TypeError):
            malformed += 1
            continue
        if row:
            key = _field(item, "identifier") or _field(item, "guid") or row["id"]
            if key not in notices or row["updated_at"] > notices[key]["updated_at"]:
                notices[key] = row
    if malformed and malformed == len(items):
        raise ValueError("No readable notices")
    return list(_active_notices(v for k, v in notices.items() if k not in withdrawn))


def _fetch(url, params=None):
    # No redirects. Optional CAP retrieval has a shorter timeout and smaller limit.
    cap = url.startswith(CAP)
    timeout = (1, 1) if cap else (2, 4)
    with requests.get(url, params=params, timeout=timeout, allow_redirects=False, stream=True) as r:
        if r.status_code != 200:
            raise ValueError("Feed request failed")
        payload = bytearray()
        limit = 128 * 1024 if cap else (1 if url == RSS else 6) * 1024 * 1024
        for chunk in r.iter_content(65536):
            payload.extend(chunk)
            if len(payload) > limit:
                raise ValueError("Oversize feed")
    return bytes(payload)


def _notify():
    return parse_notify(_fetch(RSS), _now(), details=True)


class Feed:
    """One shared fetch per source per interval. Fail closed on a failed refresh."""

    def __init__(self, name, interval):
        self.name = name
        self.interval = interval
        self.lock = threading.Lock()
        self.next_fetch = 0.
        self.checked = None
        self.rows = []
        self.status = "unavailable"

    def read(self, load):
        with self.lock:
            if time.monotonic() >= self.next_fetch:
                try:
                    self.rows = load()
                    self.status = "ok"
                    self.checked = _iso(_now())
                except Exception as error:
                    # Requests exceptions can include the API key. Do not return or log them.
                    self.rows = []
                    self.status = "stale" if self.checked or isinstance(error, _OldFeed) else "unavailable"
                self.next_fetch = time.monotonic() + self.interval
            now = _iso(_now())
            rows = [r for r in self.rows if not r["expires_at"] or r["expires_at"] > now]
            return dict(id=self.name, status=self.status, checked_at=self.checked), rows


notify = Feed("notify", 120)
@bp.get("/api/incidents")
def incidents():
    if request.args and (set(request.args) != {"traffic"}
                         or request.args.getlist("traffic") not in (["0"], ["1"])):
        return jsonify(error="invalid_incident_query"), 400
    city, items = notify.read(_notify)
    return jsonify(sources=[city], incidents=items)
