FROM node:22-bookworm-slim AS ui
WORKDIR /ui
COPY frontend/package*.json ./
RUN npm ci
COPY frontend ./
RUN npm run build

FROM opentripplanner/opentripplanner:2.10.0 AS otp
FROM python:3.12-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-client ca-certificates tzdata libstdc++6 && rm -rf /var/lib/apt/lists/*
WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY --from=otp /opt/java/openjdk /opt/java/openjdk
COPY --from=otp /app /app
COPY --from=ui /ui/dist frontend/dist
COPY ml ml
COPY backend backend
COPY start.py .
ENV OPENBLAS_NUM_THREADS=1 PGHOST=postgis.railway.internal PGPORT=5432 PGDATABASE=postgis_db PGUSER=pw_web PGSSLMODE=require PGCONNECT_TIMEOUT=10
CMD ["python","-B","start.py"]
