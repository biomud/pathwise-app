"""Short-lived, unverified map pins shared only by clients of this local process."""
import secrets
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from threading import Lock

from flask import Blueprint, jsonify, request, session

from .spatial import borough, distance

bp = Blueprint("reports", __name__)
# One catalog drives the form, server validation, privacy rule and expiry.
GROUPS = [
    dict(id="safety", label="Crime & personal safety", minutes=15, approximate=True, kinds={
        "assault": "Assault or fighting", "theft": "Robbery or theft", "harassment": "Harassment",
        "followed": "Being followed", "weapon": "Weapon threat"}),
    dict(id="street", label="Street hazards", minutes=30, approximate=False, kinds={
        "blocked": "Sidewalk blocked", "construction": "Construction",
        "flood": "Flooded sidewalk", "crash": "Traffic collision"}),
    dict(id="environment", label="Environment", minutes=60, approximate=False, kinds={
        "lighting": "Broken lighting", "pavement": "Damaged sidewalk", "hazard": "Other hazard"}),
]
KINDS = {key: group for group in GROUPS for key in group["kinds"]}


@dataclass
class Entry:
    item: dict
    token: str
    expires: datetime
    author: str
    votes: dict = field(default_factory=dict)

    def counts(self):
        seen = sum(value == "seen" for value in self.votes.values())
        return seen, len(self.votes) - seen

    def public(self, viewer):
        seen, cleared = self.counts()
        if cleared:
            status = "mixed" if seen else "possibly_cleared"
        else:
            status = "confirmed" if seen else "unverified"
        return dict(self.item, status=status, confirmations=seen, cleared=cleared,
                    mine=viewer == self.author, my_vote=self.votes.get(viewer))


_lock = Lock()
_entries = {}


def _now():
    return datetime.now(timezone.utc)


def _expire(now):
    for key, entry in list(_entries.items()):
        if now >= entry.expires:
            del _entries[key]


def _viewer():
    if "reviewer" not in session:
        session["reviewer"] = secrets.token_urlsafe(24)
    return session["reviewer"]


@bp.get("/api/reports")
def reports():
    with _lock:
        _expire(_now())
        viewer = _viewer()
        return jsonify(groups=GROUPS, reports=[e.public(viewer) for e in reversed(_entries.values())])


@bp.post("/api/reports")
def report():
    body = request.get_json(silent=True)
    if (not isinstance(body, dict) or set(body) != {"kind", "point"}
            or not isinstance(body["kind"], str) or body["kind"] not in KINDS):
        return jsonify(error="invalid_report"), 400
    kind = body["kind"]
    group = KINDS[kind]
    point = body["point"]
    try:
        area = borough(point)
        if area:
            point = [round(v, 3 if group["approximate"] else 5) for v in point]
            area = borough(point)
    except (OSError, KeyError, ValueError, TypeError):
        return jsonify(error="boundary_unavailable"), 503
    if not area:
        return jsonify(error="invalid_pin"), 400
    title = group["kinds"][kind]
    with _lock:
        now = _now()
        _expire(now)
        for entry in _entries.values():
            item = entry.item
            if item["title"] == title and distance(point, item["geometry"]["coordinates"]) < 20:
                return jsonify(error="duplicate_report"), 409
        if len(_entries) >= 100:
            return jsonify(error="report_limit"), 429
        ticket = secrets.token_urlsafe(24)
        key = "local-" + secrets.token_hex(12)
        expires = now + timedelta(minutes=group["minutes"])
        item = dict(id=key, source="community", title=title, description=area, url=None,
                    kind=kind, group=group["id"], approximate=group["approximate"],
                    updated_at=now.isoformat(), expires_at=expires.isoformat(),
                    geometry=dict(type="Point", coordinates=point))
        entry = Entry(item, ticket, expires, _viewer())
        _entries[key] = entry
        return jsonify(report=entry.public(entry.author), token=ticket), 201


@bp.post("/api/reports/feedback")
def feedback():
    body = request.get_json(silent=True)
    if (not isinstance(body, dict) or set(body) != {"id", "vote"}
            or not isinstance(body["id"], str) or body["vote"] not in ("seen", "gone")):
        return jsonify(error="invalid_feedback"), 400
    viewer = session.get("reviewer")
    if not viewer:
        return jsonify(error="session_required"), 403
    with _lock:
        _expire(_now())
        entry = _entries.get(body["id"])
        if entry is None:
            return jsonify(error="report_not_found"), 404
        if entry.author == viewer:
            return jsonify(error="own_report"), 403
        if viewer not in entry.votes and len(entry.votes) >= 100:
            return jsonify(error="feedback_limit"), 429
        # Repeated submissions replace one vote. No feedback extends the lifetime.
        entry.votes[viewer] = body["vote"]
        seen, cleared = entry.counts()
        if cleared >= 2 and cleared > seen:
            del _entries[body["id"]]
            return jsonify(retired=True)
        return jsonify(retired=False, report=entry.public(viewer))


@bp.post("/api/reports/withdraw")
def withdraw():
    body = request.get_json(silent=True)
    if (not isinstance(body, dict) or set(body) != {"id", "token"}
            or not all(isinstance(s, str) and s.isascii() for s in body.values())):
        return jsonify(error="invalid_request"), 400
    with _lock:
        _expire(_now())
        entry = _entries.get(body["id"])
        if entry is None or not secrets.compare_digest(body["token"], entry.token):
            return jsonify(error="report_not_found"), 404
        del _entries[body["id"]]
        return jsonify(withdrawn=True)
