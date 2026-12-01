"""Last-visit DPS (initial/final resistance) for AFC techs and admins only."""
from sqlalchemy import or_

from db import db
from models import Job, JobFilter


def parse_resistance(val):
    """Blank / missing DPS is None. Never coerce empty to 0."""
    if val is None or val is True or val is False:
        return None
    if isinstance(val, str):
        s = val.strip()
        if s == "":
            return None
        val = s
    try:
        n = float(val)
    except (TypeError, ValueError):
        return None
    if n != n:  # NaN
        return None
    return n


def _has_dps():
    return or_(
        JobFilter.initial_resistance.isnot(None),
        JobFilter.final_resistance.isnot(None),
    )


def last_dps_by_filter_ids(filter_ids, exclude_job_id=None):
    """Most recent DPS per field. Blank initial on a later job does not wipe the last initial."""
    ids = [fid for fid in (filter_ids or []) if fid is not None]
    if not ids:
        return {}
    rows = (
        db.session.query(JobFilter, Job)
        .join(Job, Job.id == JobFilter.job_id)
        .filter(JobFilter.filter_id.in_(ids))
        .filter(_has_dps())
        .order_by(Job.completed_at.desc(), Job.id.desc())
        .all()
    )
    out = {}
    for jf, job in rows:
        if exclude_job_id is not None and job.id == exclude_job_id:
            continue
        rec = out.setdefault(
            jf.filter_id,
            {
                "initial_resistance": None,
                "final_resistance": None,
                "completed_at": None,
                "initial_dps_at": None,
                "final_dps_at": None,
            },
        )
        at = job.completed_at.isoformat() if job.completed_at else None
        if rec["initial_dps_at"] is None and jf.initial_resistance is not None:
            rec["initial_resistance"] = jf.initial_resistance
            rec["initial_dps_at"] = at
        if rec["final_dps_at"] is None and jf.final_resistance is not None:
            rec["final_resistance"] = jf.final_resistance
            rec["final_dps_at"] = at
        rec["completed_at"] = rec["initial_dps_at"] or rec["final_dps_at"]
        if rec["initial_dps_at"] and rec["final_dps_at"]:
            continue
    return out


def previous_dps_for_jobs(jobs):
    """DPS from the visit before each job, keyed (job_id, filter_id)."""
    jobs = list(jobs or [])
    filter_ids = {jf.filter_id for j in jobs for jf in (j.job_filters or [])}
    if not filter_ids:
        return {}
    rows = (
        db.session.query(JobFilter, Job)
        .join(Job, Job.id == JobFilter.job_id)
        .filter(JobFilter.filter_id.in_(list(filter_ids)))
        .filter(_has_dps())
        .order_by(Job.completed_at.desc(), Job.id.desc())
        .all()
    )
    history = {}
    for jf, job in rows:
        history.setdefault(jf.filter_id, []).append(
            (job.completed_at, job.id, jf.initial_resistance, jf.final_resistance)
        )
    out = {}
    for job in jobs:
        for jf in job.job_filters or []:
            initial = None
            final = None
            initial_at = None
            final_at = None
            for completed_at, other_id, ini, fin in history.get(jf.filter_id, []):
                if other_id == job.id:
                    continue
                if job.completed_at and completed_at and completed_at > job.completed_at:
                    continue
                if completed_at == job.completed_at and other_id > job.id:
                    continue
                at = completed_at.isoformat() if completed_at else None
                if initial_at is None and ini is not None:
                    initial = ini
                    initial_at = at
                if final_at is None and fin is not None:
                    final = fin
                    final_at = at
                if initial_at and final_at:
                    break
            if initial_at or final_at:
                out[(job.id, jf.filter_id)] = {
                    "initial_resistance": initial,
                    "final_resistance": final,
                    "completed_at": initial_at or final_at,
                    "initial_dps_at": initial_at,
                    "final_dps_at": final_at,
                }
    return out
