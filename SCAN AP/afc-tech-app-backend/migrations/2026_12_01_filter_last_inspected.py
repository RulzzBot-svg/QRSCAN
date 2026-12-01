"""Add filters.last_inspected_date.

The API also applies this automatically on startup (see app.ensure_schema).
This script is only needed if you want to add the column without redeploying.

From the backend folder:
    PYTHONPATH=. python migrations/2026_12_01_filter_last_inspected.py
"""
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from app import create_app
from db import db
from sqlalchemy import text
from utility.filter_service import recompute_filter_service_dates

app = create_app()

with app.app_context():
    try:
        print("Starting migration: filters.last_inspected_date...")
        db.session.execute(text(
            "ALTER TABLE filters ADD COLUMN IF NOT EXISTS last_inspected_date DATE;"
        ))
        db.session.commit()
        print("Column added. Recomputing service dates from job history...")
        updated = recompute_filter_service_dates()
        db.session.commit()
        print(f"Migration applied. {len(updated)} filter(s) updated from jobs.")
    except Exception as e:
        db.session.rollback()
        print(f"Migration failed: {e}")
        raise
