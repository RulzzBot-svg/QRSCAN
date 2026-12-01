#!/usr/bin/env python3
"""Repair Huntington Memorial 11/30 inspect jobs that wrote last replaced.

Inspect-only visits before PR #104 copied Job.completed_at onto
Filter.last_service_date. This script:

  - finds the hospital (default match: huntington)
  - finds inspect-only job lines on --date (default 2026-11-30)
  - sets last_inspected_date to that day
  - restores last_service_date from the latest is_completed job
  - does not invent dates; filters with no replace history are listed
    as ambiguous and last replaced is left alone

Dry-run by default. Apply with --yes.

From the backend folder:
  PYTHONPATH=. python scripts/repair_huntington_inspect_dates.py
  PYTHONPATH=. python scripts/repair_huntington_inspect_dates.py --yes
"""
import argparse
import json
import os
import sys
from datetime import date

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from app import create_app
from db import db
from utility.filter_service import match_hospitals, repair_inspect_walkthrough


def parse_date(raw):
    return date.fromisoformat(str(raw).strip())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--hospital",
        default="huntington",
        help="Hospital name fragment (default: huntington)",
    )
    parser.add_argument(
        "--date",
        default="2026-11-30",
        help="Inspect walkthrough day YYYY-MM-DD (default: 2026-11-30)",
    )
    parser.add_argument(
        "--yes",
        action="store_true",
        help="Apply the repair. Without this flag, only print the plan.",
    )
    args = parser.parse_args()
    inspect_on = parse_date(args.date)

    app = create_app()
    with app.app_context():
        hospitals = match_hospitals(args.hospital)
        if not hospitals:
            print(f"No hospital matched {args.hospital!r}")
            return 1
        if len(hospitals) > 1:
            print("Multiple hospitals matched; pass a more specific --hospital:")
            for h in hospitals:
                print(f"  id={h.id} name={h.name}")
            return 1

        hospital = hospitals[0]
        print(f"Hospital: id={hospital.id} name={hospital.name!r}")
        report = repair_inspect_walkthrough(
            hospital, inspect_on, dry_run=not args.yes
        )
        if args.yes:
            db.session.commit()
            print("Applied.")
        else:
            print("Dry-run (pass --yes to apply).")

        print(json.dumps({
            "hospital": report["hospital"],
            "inspect_on": report["inspect_on"],
            "dry_run": report["dry_run"],
            "jobs_on_day": report["jobs_on_day"],
            "inspect_only_filters": report["inspect_only_filters"],
            "last_inspected_set": len(report["last_inspected_set"]),
            "last_replaced_restored": len(report["last_replaced_restored"]),
            "ambiguous": len(report["ambiguous"]),
            "unchanged": len(report["unchanged"]),
            "nearby_inspect_jobs": len(report["nearby_inspect_jobs"]),
        }, indent=2))

        if report["last_replaced_restored"]:
            print("\nRestored last replaced (inspect day -> prior changeout):")
            for row in report["last_replaced_restored"][:25]:
                print(
                    f"  AHU {row['ahu_name']} {row['phase'] or ''} "
                    f"{row['part_number'] or ''} "
                    f"{row['old_last_service_date']} -> {row['last_service_date']}"
                )
            extra = len(report["last_replaced_restored"]) - 25
            if extra > 0:
                print(f"  … and {extra} more")

        if report["ambiguous"]:
            print("\nAmbiguous (last replaced is the inspect day, no prior replace job):")
            for row in report["ambiguous"][:25]:
                print(
                    f"  AHU {row['ahu_name']} {row['phase'] or ''} "
                    f"{row['part_number'] or ''} last_service_date={row['last_service_date']}"
                )
            extra = len(report["ambiguous"]) - 25
            if extra > 0:
                print(f"  … and {extra} more")
            print("Left those last-replaced dates unchanged. Confirm before clearing them.")

        if report["nearby_inspect_jobs"]:
            print("\nInspect-only jobs on adjacent days (not applied):")
            for row in report["nearby_inspect_jobs"][:15]:
                print(f"  {row['date']} job={row['job_id']} AHU {row['ahu_name']}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
