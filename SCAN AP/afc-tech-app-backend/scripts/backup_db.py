"""Dump Postgres to a timestamped SQL file.

Changeout history lives in jobs/job_filters (no cap). This script is a local
snapshot of the whole database.

From the backend folder, with DATABASE_URL set:

    PYTHONPATH=. python scripts/backup_db.py

Writes backups/qrscan-YYYYMMDD-HHMMSS.sql next to this file's parent folder.
Requires pg_dump on PATH.
"""
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse, unquote

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from dotenv import load_dotenv

load_dotenv(ROOT / ".env")


def main():
    url = os.getenv("DATABASE_URL")
    if not url:
        print("DATABASE_URL is not set.", file=sys.stderr)
        return 1
    parsed = urlparse(url)
    if parsed.scheme not in ("postgres", "postgresql", "postgresql+psycopg2"):
        print(f"Only Postgres dumps are supported (got {parsed.scheme}).", file=sys.stderr)
        return 1

    out_dir = ROOT / "backups"
    out_dir.mkdir(exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    out_path = out_dir / f"qrscan-{stamp}.sql"

    env = os.environ.copy()
    if parsed.password:
        env["PGPASSWORD"] = unquote(parsed.password)
    cmd = [
        "pg_dump",
        "--no-owner",
        "--no-acl",
        "-h", parsed.hostname or "localhost",
        "-p", str(parsed.port or 5432),
        "-U", unquote(parsed.username or "postgres"),
        "-d", (parsed.path or "/").lstrip("/") or "postgres",
        "-f", str(out_path),
    ]
    print("Running:", " ".join(cmd[:1]), "...", "->", out_path)
    try:
        subprocess.run(cmd, check=True, env=env)
    except FileNotFoundError:
        print("pg_dump was not found on PATH. Install PostgreSQL client tools.", file=sys.stderr)
        return 1
    print("Wrote", out_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
