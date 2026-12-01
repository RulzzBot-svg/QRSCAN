from flask import Blueprint, jsonify, request
from models import Hospital, AHU, Building
from sqlalchemy.orm import selectinload
from sqlalchemy import func
from db import db
from datetime import date, timedelta
from middleware.auth import require_auth
from utility.client_portal import walk_sorted_ahus
from utility.resistance import last_dps_by_filter_ids

hospital_bp = Blueprint("hospital", __name__)


def _dps_as_of(prev):
    """Single reading date per stage: newest of initial/final, date-only."""
    dates = [
        str(d)[:10]
        for d in (
            (prev or {}).get("initial_dps_at"),
            (prev or {}).get("final_dps_at"),
            (prev or {}).get("completed_at"),
        )
        if d
    ]
    return max(dates) if dates else None


def _active_filters_in_order(ahu):
    return sorted(
        [f for f in (ahu.filters or []) if getattr(f, "is_active", True)],
        key=lambda f: (
            f.excel_order if getattr(f, "excel_order", None) is not None else 10**9,
            f.id or 0,
        ),
    )


def serialize_hospital_dps_units(hospital):
    """Director-style unit list payload, but DPS-only on each filter stage."""
    ahus = walk_sorted_ahus(hospital.ahus or [])
    filter_ids = [f.id for a in ahus for f in _active_filters_in_order(a)]
    last_dps = last_dps_by_filter_ids(filter_ids)
    units = []
    for a in ahus:
        building = getattr(a, "building", None)
        stages = []
        for f in _active_filters_in_order(a):
            prev = last_dps.get(f.id) or {}
            stages.append({
                "id": f.id,
                "phase": f.phase,
                "size": f.size,
                "initial_dps": prev.get("initial_resistance"),
                "final_dps": prev.get("final_resistance"),
                "as_of": _dps_as_of(prev),
            })
        units.append({
            "id": a.id,
            "name": a.name,
            "building": building.name if building is not None else None,
            "filters": stages,
        })
    return {
        "id": hospital.id,
        "name": hospital.name,
        "ahus": units,
    }


@hospital_bp.route("/hospitals", methods=["GET"])
@require_auth
def get_hospitals():
    hospitals = Hospital.query.all()
    result = [
        {
            "id": h.id,
            "name": h.name,
            "active": getattr(h, "active", True),
        }
        for h in hospitals
    ]
    return jsonify(result), 200


@hospital_bp.route("/hospital/all", methods=["GET"])
@require_auth
def get_all_hospitals():
    try:
        limit = request.args.get("limit", None)
        offset = request.args.get("offset", None)
        if limit is not None:
            limit = int(limit)
        if offset is not None:
            offset = int(offset)
    except Exception:
        limit = None
        offset = None

    total = Hospital.query.count()

    query = Hospital.query
    if offset is not None:
        query = query.offset(offset)
    if limit is not None:
        query = query.limit(limit)

    hospitals = query.all()

    result = [
        {
            "id": h.id,
            "name": h.name,
            "city": h.city,
            "active": h.active,
            "ahu_count": len(h.ahus),
        }
        for h in hospitals
    ]

    if limit is not None or offset is not None:
        return jsonify({"total": total, "data": result}), 200

    return jsonify(result)


@hospital_bp.route("/hospital/<int:hospital_id>/ahus", methods=["GET"])
@require_auth
def get_ahus_for_hospital(hospital_id):
    ahus = AHU.query.filter_by(hospital_id=hospital_id).all()

    result = []
    for a in ahus:
        overdue_count = 0
        due_soon_count = 0
        filters_count = 0
        latest_service = None
        next_due_dates = []

        for f in (a.filters or []):
            filters_count += 1
            last = getattr(f, "last_service_date", None)
            freq = getattr(f, "frequency_days", None)

            if last:
                last_dt = last if isinstance(last, date) else last
                if latest_service is None or (last_dt and last_dt > latest_service):
                    latest_service = last_dt

            if last and freq:
                try:
                    next_due = last + timedelta(days=int(freq))
                    next_due_dates.append(next_due)
                    delta = (next_due - date.today()).days
                    if delta < 0:
                        overdue_count += 1
                    elif delta <= 7:
                        due_soon_count += 1
                except Exception:
                    pass

        if overdue_count > 0:
            status = "Overdue"
        elif due_soon_count > 0:
            status = "Due Soon"
        elif filters_count > 0:
            status = "Completed"
        else:
            status = "Pending"

        next_due_date = min(next_due_dates).isoformat() if next_due_dates else None

        result.append({
            "id": a.id,
            "building_id": getattr(a, "building_id", None),
            "name": a.name,
            "location": a.location,
            "filters_count": filters_count,
            "overdue_count": overdue_count,
            "due_soon_count": due_soon_count,
            "last_serviced": latest_service.isoformat() if latest_service else None,
            "next_due_date": next_due_date,
            "status": status,
        })

    return jsonify(result), 200


@hospital_bp.route("/hospital/<int:hospital_id>/buildings", methods=["GET"])
@require_auth
def get_buildings_for_hospital(hospital_id):
    rows = (
        db.session.query(Building, func.count(AHU.id).label("ahu_count"))
        .outerjoin(AHU, AHU.building_id == Building.id)
        .filter(Building.hospital_id == hospital_id, Building.active.is_(True))
        .group_by(Building.id)
        .all()
    )
    result = [
        {
            "id": b.id,
            "name": b.name,
            "floor_area": b.floor_area,
            "active": b.active,
            "ahu_count": ahu_count,
        }
        for b, ahu_count in rows
    ]
    return jsonify(result), 200


@hospital_bp.route("/hospital/<int:hospital_id>/dps-units", methods=["GET"])
@require_auth
def get_hospital_dps_units(hospital_id):
    """Long AHU list for techs: last DPS per filter stage, grouped by building on the client."""
    hospital = (
        db.session.query(Hospital)
        .filter(Hospital.id == hospital_id)
        .options(
            selectinload(Hospital.ahus).selectinload(AHU.filters),
            selectinload(Hospital.ahus).joinedload(AHU.building),
        )
        .first()
    )
    if not hospital:
        return jsonify({"error": "Hospital not found"}), 404
    return jsonify(serialize_hospital_dps_units(hospital)), 200


@hospital_bp.route("/hospitals/<int:hospital_id>/offline-bundle", methods=["GET"])
@require_auth
def hospital_offline_bundle(hospital_id):
    hospital = (
        db.session.query(Hospital)
        .filter(Hospital.id == hospital_id)
        .options(
            selectinload(Hospital.ahus).selectinload(AHU.filters),
            selectinload(Hospital.ahus).selectinload(AHU.building),
        )
        .first()
    )

    if not hospital:
        return jsonify({"error": "Hospital not found"}), 404

    return jsonify(serialize_offline_bundle(hospital)), 200


def serialize_offline_bundle(hospital):
    payload = {
        "hospital": {
            "id": hospital.id,
            "name": hospital.name,
            "address": getattr(hospital, "address", None),
            "city": getattr(hospital, "city", None),
            "active": getattr(hospital, "active", True),
        },
        "ahus": [],
    }

    for a in hospital.ahus or []:
        building = getattr(a, "building", None)
        payload["ahus"].append({
            "id": a.id,
            "hospital_id": a.hospital_id,
            "building_id": a.building_id,
            "building": building.name if building is not None else None,
            "name": a.name,
            "location": a.location,
            "notes": getattr(a, "notes", None),
            "filters": [
                {
                    "id": f.id,
                    "ahu_id": f.ahu_id,
                    "phase": f.phase,
                    "part_number": f.part_number,
                    "size": f.size,
                    "quantity": f.quantity,
                    "efficiency": getattr(f, "efficiency", None),
                    "frequency_days": getattr(f, "frequency_days", None),
                    "last_service_date": (
                        f.last_service_date.isoformat()
                        if getattr(f, "last_service_date", None)
                        else None
                    ),
                    "notes": getattr(f, "notes", None),
                }
                for f in (a.filters or [])
            ],
        })

    return payload
