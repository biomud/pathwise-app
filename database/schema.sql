CREATE EXTENSION IF NOT EXISTS postgis;
CREATE SCHEMA IF NOT EXISTS nyc;
CREATE SCHEMA IF NOT EXISTS trip;
CREATE SCHEMA IF NOT EXISTS runtime;
CREATE TABLE nyc.reports (
 cmplnt_num integer NOT NULL,
 quarter smallint NOT NULL CHECK(quarter BETWEEN 0 AND 19),
 night smallint NOT NULL CHECK(night IN (0,1)), longitude float8 NOT NULL, latitude float8 NOT NULL,
 location geography(Point,4326) GENERATED ALWAYS AS
 (CASE WHEN quarter>=16 THEN ST_SetSRID(ST_MakePoint(longitude,latitude),4326)::geography END) STORED
);
CREATE TABLE nyc.streets (road integer PRIMARY KEY, name text, borough text, lon float8, lat float8);
CREATE TABLE nyc.entrances (station text, latitude float8, longitude float8);
CREATE TABLE runtime.assets (name text, part integer, payload bytea NOT NULL, PRIMARY KEY(name,part));
GRANT USAGE ON SCHEMA nyc,trip TO pw_review,pw_web;
GRANT SELECT ON ALL TABLES IN SCHEMA nyc TO pw_review,pw_web;
GRANT USAGE ON SCHEMA runtime TO pw_web;
GRANT SELECT ON runtime.assets TO pw_web;
CREATE INDEX recent_walk ON nyc.reports USING gist(location) WHERE quarter BETWEEN 16 AND 19;
ANALYZE nyc.reports;

CREATE FUNCTION trip.walk_history(parts jsonb)
RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH paths AS MATERIALIZED (
    SELECT band, ST_SetSRID(ST_GeomFromGeoJSON(geometry),4326)::geography AS line
    FROM jsonb_to_recordset(parts) AS item(band smallint, geometry jsonb)
  )
  SELECT count(DISTINCT r.cmplnt_num)
  FROM paths p
  JOIN nyc.reports r ON r.quarter BETWEEN 16 AND 19
                    AND r.night = p.band
                    AND ST_DWithin(r.location, p.line, 100)
  HAVING (SELECT count(*) BETWEEN 1 AND 1500
              AND bool_and(coalesce(band IN (0,1) AND line IS NOT NULL
                         AND ST_GeometryType(line::geometry) = 'ST_LineString'
                         AND ST_Length(line) > 0, false)) FROM paths)
$$;
REVOKE ALL ON FUNCTION trip.walk_history(jsonb) FROM PUBLIC;
GRANT USAGE ON SCHEMA trip TO pw_web, pw_review;
GRANT EXECUTE ON FUNCTION trip.walk_history(jsonb) TO pw_web, pw_review;


-- Match the screened manifest in chronological order before allowing a zero count.

CREATE FUNCTION trip.report_counts()
RETURNS bigint[]
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT array_agg(n ORDER BY quarter)
  FROM (SELECT quarter, count(*) AS n FROM nyc.reports
        WHERE quarter BETWEEN 16 AND 19 GROUP BY quarter) AS counts
$$;
REVOKE ALL ON FUNCTION trip.report_counts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION trip.report_counts() TO pw_web, pw_review;
