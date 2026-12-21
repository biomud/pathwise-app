"""Start a single Railway service using its pinned copy of the NYC data."""
import gzip
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import time

DIGESTS = {
    "web.tgz": "032e646d6729750b51a1765051ce43801d441e622a20629076b31007e78558b6",
    "graph.gz": "23cb98663d5a88e7a26f966aa6a08c1639967c0b25938bcb614d1107243c8a6f",
}


def download(name, stream):
    expected = DIGESTS[name]
    query = f"SELECT encode(payload,'hex') FROM runtime.assets WHERE name='{name}' ORDER BY part"
    options = "-c enable_seqscan=off -c enable_bitmapscan=off"
    for attempt in range(5):
        stream.seek(0)
        stream.truncate()
        digest = hashlib.sha256()
        with subprocess.Popen(["psql", "-XwqAt", "-v", "ON_ERROR_STOP=1",
                               "-v", "FETCH_COUNT=8", "-c", query],
                              env={**os.environ, "PGOPTIONS": options},
                              stdout=subprocess.PIPE) as proc:
            for row in proc.stdout:
                chunk = bytes.fromhex(row.decode("ascii"))
                digest.update(chunk)
                stream.write(chunk)
        if proc.returncode == 0 and digest.hexdigest() == expected:
            stream.seek(0)
            return
        time.sleep(2 ** attempt)
    raise RuntimeError(f"Cannot verify {name}")


def main():
    role = os.getenv("ROLE") or os.getenv("RAILWAY_SERVICE_NAME")
    if role == "router":
        folder = Path("/var/opentripplanner")
        folder.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryFile() as raw:
            download("graph.gz", raw)
            with gzip.GzipFile(fileobj=raw, mode="rb") as graph, (folder / "graph.obj").open("wb") as out:
                shutil.copyfileobj(graph, out)
        os.environ.pop("PGPASSWORD", None)
        os.execv("/opt/java/openjdk/bin/java", [
            "java", "-Xms128m", "-Xmx700m", "-XX:+UseSerialGC",
            "-XX:ActiveProcessorCount=2", "-Xss512k", "-cp",
            "@/app/jib-classpath-file", "@/app/jib-main-class-file",
            str(folder), "--load", "--serve",
        ])
    with tempfile.TemporaryFile() as raw:
        download("web.tgz", raw)
        with tarfile.open(fileobj=raw, mode="r:gz") as archive:
            archive.extractall(filter="data")
    port = int(os.getenv("PORT", "8080"))
    os.execvp("gunicorn", ["gunicorn", "--workers", "1", "--threads", "6", "--timeout", "90",
                           "--bind", f"0.0.0.0:{port}", "backend.app:app"])


if __name__ == "__main__":
    main()
