"""Replacement vs inspect dates.

`filters.last_service_date` is the latest *replacement* and drives next-due.
Every visit is also stored on jobs/job_filters with no cap — that table is the
history of record. Inspect-only visits update `last_inspected_date` only.
"""
from collections import defaultdict
from datetime import date, datetime, timedelta

from sqlalchemy import or_

from db import db
from models import AHU, Filter, Hospital, Job, JobFilter


def _as_date(when):
    if when is None:
        return None
    if isinstance(when, datetime):
        return when.date()
    if isinstance(when, date):
        return when
    return when


def apply_visit_dates(filter_obj, *, is_completed, is_inspected, when):
    """Write the visit onto the filter cache columns. Inspect never moves last replaced."""
    day = _as_date(when)
    if day is None or filter_obj is None:
        return
    if is_completed:
        filter_obj.last_service_date = day
    if is_inspected:
        filter_obj.last_inspected_date = day


def visit_dates_by_filter_ids(filter_ids):
    """Newest-first unique ISO dates per filter from job history."""
    ids = [int(i) for i in (filter_ids or []) if i is not None]
    if not ids:
        return {}

    rows = (
        db.session.query(
            JobFilter.filter_id,
            JobFilter.is_completed,
            JobFilter.is_inspected,
            Job.completed_at,
        )
        .join(Job, Job.id == JobFilter.job_id)
        .filter(
            JobFilter.filter_id.in_(ids),
            Job.completed_at.isnot(None),
            or_(JobFilter.is_completed.is_(True), JobFilter.is_inspected.is_(True)),
        )
        .all()
    )

    out = {}
    for fid, completed, inspected, when in rows:
        rec = out.setdefault(fid, {"changeout_dates": [], "inspect_dates": []})
        day = _as_date(when)
        if day is None:
            continue
        iso = day.isoformat()
        if completed and iso not in rec["changeout_dates"]:
            rec["changeout_dates"].append(iso)
        if inspected and iso not in rec["inspect_dates"]:
            rec["inspect_dates"].append(iso)

    for rec in out.values():
        rec["changeout_dates"].sort(reverse=True)
        rec["inspect_dates"].sort(reverse=True)
    return out


def recompute_filter_service_dates():
    """
    Repair cache columns from job_filters.

    last_inspected_date = latest inspect visit.
    last_service_date = latest replacement. If an inspect-only visit overwrote
    last_service_date and replacements exist, roll it back to the last replace.
    Survey-typed dates with no jobs are left alone.
    """
    rows = (
        db.session.query(
            JobFilter.filter_id,
            JobFilter.is_completed,
            JobFilter.is_inspected,
            Job.completed_at,
        )
        .join(Job, Job.id == JobFilter.job_id)
        .filter(Job.completed_at.isnot(None))
        .all()
    )

    completed = defaultdict(set)
    inspected = defaultdict(set)
    for fid, is_c, is_i, when in rows:
        day = _as_date(when)
        if day is None:
            continue
        if is_c:
            completed[fid].add(day)
        if is_i:
            inspected[fid].add(day)

    filter_ids = set(completed) | set(inspected)
    if not filter_ids:
        return []

    updated = []
    filters = db.session.query(Filter).filter(Filter.id.in_(filter_ids)).all()
    for f in filters:
        old_svc = f.last_service_date
        old_insp = getattr(f, "last_inspected_date", None)
        insp_dates = inspected.get(f.id, set())
        comp_dates = completed.get(f.id, set())
        inspect_only = insp_dates - comp_dates
        changed = False
        new_svc = old_svc
        new_insp = old_insp

        if insp_dates:
            new_insp = max(insp_dates)
            if old_insp != new_insp:
                f.last_inspected_date = new_insp
                changed = True

        if comp_dates:
            latest_replace = max(comp_dates)
            if old_svc is None:
                new_svc = latest_replace
            elif old_svc in inspect_only and old_svc != latest_replace:
                new_svc = latest_replace
            elif latest_replace > old_svc:
                new_svc = latest_replace
            if new_svc != old_svc:
                f.last_service_date = new_svc
                changed = True

        if changed:
            updated.append({
                "filter_id": f.id,
                "ahu_id": f.ahu_id,
                "old_last_service_date": old_svc.isoformat() if old_svc else None,
                "last_service_date": f.last_service_date.isoformat() if f.last_service_date else None,
                "old_last_inspected_date": old_insp.isoformat() if old_insp else None,
                "last_inspected_date": f.last_inspected_date.isoformat() if f.last_inspected_date else None,
            })
    return updated


def match_hospitals(name_query):
    """Case-insensitive hospital name search. Empty query returns nothing."""
    q = str(name_query or "").strip()
    if not q:
        return []
    return (
        Hospital.query.filter(Hospital.name.ilike(f"%{q}%"))
        .order_by(Hospital.id.asc())
        .all()
    )


def _iso(day):
    if day is None:
        return None
    day = _as_date(day)
    return day.isoformat() if day else None


def repair_inspect_walkthrough(hospital, inspect_on, *, dry_run=True):
    """
    Fix inspect-only jobs that wrote last_service_date (the pre-#104 bug).

    For each inspect-only filter on `inspect_on` at this hospital:
      - set last_inspected_date to that day
      - if last_service_date is that inspect day, restore it from the latest
        is_completed job (never invent a date)
      - if there is no completed job, leave last_service_date and report it
        as ambiguous
    Does not commit. Returns a report dict.
    """
    inspect_on = _as_date(inspect_on)
    if hospital is None or inspect_on is None:
        raise ValueError("hospital and inspect_on are required")

    rows = (
        db.session.query(Job, JobFilter, Filter, AHU)
        .join(JobFilter, JobFilter.job_id == Job.id)
        .join(Filter, Filter.id == JobFilter.filter_id)
        .join(AHU, AHU.id == Job.ahu_id)
        .filter(AHU.hospital_id == hospital.id)
        .filter(Job.completed_at.isnot(None))
        .all()
    )

    completed_by_filter = defaultdict(set)
    inspect_only_on_day = {}
    nearby = []
    jobs_on_day = set()

    for job, jf, filt, ahu in rows:
        day = _as_date(job.completed_at)
        if jf.is_completed:
            completed_by_filter[filt.id].add(day)
        inspect_only = bool(jf.is_inspected) and not bool(jf.is_completed)
        if inspect_only and day == inspect_on:
            jobs_on_day.add(job.id)
            inspect_only_on_day[filt.id] = {
                "filter_id": filt.id,
                "ahu_id": ahu.id,
                "ahu_name": ahu.name,
                "phase": filt.phase,
                "part_number": filt.part_number,
                "job_id": job.id,
            }
        elif inspect_only and day in {
            inspect_on - timedelta(days=1),
            inspect_on + timedelta(days=1),
        }:
            nearby.append({
                "job_id": job.id,
                "filter_id": filt.id,
                "ahu_name": ahu.name,
                "date": _iso(day),
            })

    last_inspected_set = []
    last_replaced_restored = []
    ambiguous = []
    unchanged = []

    filters = []
    if inspect_only_on_day:
        filters = (
            db.session.query(Filter)
            .filter(Filter.id.in_(list(inspect_only_on_day.keys())))
            .all()
        )

    for f in filters:
        info = inspect_only_on_day[f.id]
        old_svc = f.last_service_date
        old_insp = getattr(f, "last_inspected_date", None)
        planned_insp = inspect_on if old_insp != inspect_on else None
        planned_svc = None
        reason = "ok"

        if old_svc == inspect_on:
            prior = completed_by_filter.get(f.id) or set()
            prior = {d for d in prior if d != inspect_on}
            if prior:
                planned_svc = max(prior)
            else:
                reason = "no_prior_replace_job"
                ambiguous.append({
                    **info,
                    "last_service_date": _iso(old_svc),
                    "reason": reason,
                })

        if planned_insp is None and planned_svc is None:
            if reason == "ok":
                unchanged.append({**info, "last_service_date": _iso(old_svc), "last_inspected_date": _iso(old_insp)})
            continue

        if not dry_run:
            if planned_insp is not None:
                f.last_inspected_date = inspect_on
            if planned_svc is not None:
                f.last_service_date = planned_svc

        if planned_insp is not None:
            last_inspected_set.append({
                **info,
                "old_last_inspected_date": _iso(old_insp),
                "last_inspected_date": _iso(inspect_on),
            })
        if planned_svc is not None:
            last_replaced_restored.append({
                **info,
                "old_last_service_date": _iso(old_svc),
                "last_service_date": _iso(planned_svc),
            })

    return {
        "hospital": {"id": hospital.id, "name": hospital.name},
        "inspect_on": _iso(inspect_on),
        "jobs_on_day": len(jobs_on_day),
        "inspect_only_filters": len(inspect_only_on_day),
        "last_inspected_set": last_inspected_set,
        "last_replaced_restored": last_replaced_restored,
        "ambiguous": ambiguous,
        "unchanged": unchanged,
        "nearby_inspect_jobs": nearby,
        "dry_run": bool(dry_run),
    }
