"""Public, read-only view of three NYC datasets."""
import json
import subprocess
from threading import BoundedSemaphore

from flask import Blueprint, abort, render_template, request

bp = Blueprint("viewer", __name__)
SLOTS = BoundedSemaphore(2)
SIZE = 20
TABLES = {
    "reports": ("NYPD reports", "Outdoor complaints · Oct 2021 – Sep 2026",
                "Local ID,Quarter,Time band,Latitude,Longitude", "Local report ID"),
    "streets": ("Street segments", "NYC Street Centerline · Midpoints",
                "Road ID,Street,Borough,Latitude,Longitude", "Street or borough"),
    "entrances": ("Subway entrances", "MTA · Station access points",
                  "Station,Latitude,Longitude", "Station name"),
}


def run_query(sql):
    result = subprocess.run(
        ["psql", "-XwqAt", "-v", "ON_ERROR_STOP=1"],
        input="BEGIN READ ONLY; SET LOCAL statement_timeout='5s';\n" + sql + "\nCOMMIT;",
        text=True, capture_output=True, check=True, timeout=10)
    return result.stdout


def query(table, q, page):
    offset = (page - 1) * SIZE
    if table == "reports":
        # The imported snapshot uses dense, one-based replacement IDs.
        first = int(q) if q else offset + 1
        last = first if q else first + SIZE - 1
        rows = f"""SELECT cmplnt_num AS id,
            to_char(date '2021-10-01' + quarter * interval '3 months','YYYY "Q"Q') AS period,
            CASE night WHEN 1 THEN 'Night' ELSE 'Day' END AS band,
            round(latitude::numeric,3) AS lat, round(longitude::numeric,3) AS lon
            FROM nyc.reports WHERE cmplnt_num BETWEEN {first} AND {last}
            ORDER BY id LIMIT {SIZE}"""
        total = "SELECT count(*) FROM nyc.reports"
        if q:
            total += f" WHERE cmplnt_num = {first}"
    else:
        # Encode user input as hex so it can only represent literal text.
        literal = "convert_from(decode('" + q.encode().hex() + "','hex'),'UTF8')"
        if table == "streets":
            columns = "road, name, borough, lat, lon"
            field = "concat_ws(' ', name, borough)"
            order = "road"
        else:
            columns = "station, latitude, longitude"
            field = "station"
            order = "station, latitude, longitude, ctid"
        source = "nyc." + table
        if q:
            source += f" WHERE strpos(lower({field}), lower({literal})) > 0"
        rows = f"SELECT {columns} FROM {source} ORDER BY {order} LIMIT {SIZE} OFFSET {offset}"
        total = "SELECT count(*) FROM " + source
    fields = {"reports": "id, period, band, lat, lon",
              "streets": "road, name, borough, lat, lon",
              "entrances": "station, latitude, longitude"}[table]
    return f"""
        SELECT json_build_array((SELECT count(*) FROM nyc.reports),
            (SELECT count(*) FROM nyc.streets), (SELECT count(*) FROM nyc.entrances));
        SELECT {('(' + total + ')') if q else '0'};
        SELECT json_build_array({fields}) FROM ({rows}) r;
        SELECT column_name || ' · ' || udt_name FROM information_schema.columns
        WHERE table_schema='nyc' AND table_name='{table}' ORDER BY ordinal_position;
    """


@bp.get("/database", strict_slashes=False)
def database():
    table = request.args.get("table", "reports")
    q = request.args.get("q", "").strip()
    page = request.args.get("page", "1")
    if table not in TABLES or not page.isascii() or not page.isdigit() or len(page) > 6:
        abort(400)
    page = int(page)
    if page < 1 or len(q) > 80 or "\x00" in q:
        abort(400)
    if table == "reports" and q and (not q.isascii() or not q.isdigit() or len(q) > 9):
        return "Enter a numeric local report ID.", 400
    if not SLOTS.acquire(blocking=False):
        return "Database viewer busy. Please refresh shortly.", 503
    try:
        lines = run_query(query(table, q, page)).splitlines()
        counts = dict(zip(TABLES, json.loads(lines[0])))
        total = int(lines[1]) if q else counts[table]
        rows = [json.loads(line) for line in lines[2:] if line.startswith("[")]
        schema = [line for line in lines[2:] if not line.startswith("[")]
    except (OSError, subprocess.SubprocessError, ValueError, IndexError):
        return "Database unavailable. Please try again shortly.", 503
    finally:
        SLOTS.release()
    pages = max(1, (total + SIZE - 1) // SIZE)
    if page > pages:
        abort(404)
    return render_template("database.html", tables=TABLES, table=table, q=q,
                           counts=counts, total=total, rows=rows, schema=schema,
                           page=page, pages=pages, size=SIZE)
