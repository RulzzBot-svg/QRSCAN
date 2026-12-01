from flask import Blueprint, jsonify, request
from models import AHU, Filter, Technician, Job, JobFilter, Hospital
from db import db
import traceback
from dateutil.parser import isoparse
from middleware.auth import require_admin, require_auth
from utility.http import internal_error
from datetime import date, datetime

from sqlalchemy.orm import joinedload, selectinload
from sqlalchemy import func
from utility.status import compute_filter_status
from utility.admin_filters import (
    admin_filter_dict,
    parse_ahu_ids,
)
from utility.ahu_delete import (
    AHU_DELETE_LIMIT,
    FILTER_DELETE_LIMIT,
    delete_ahus_by_ids,
    delete_filters_by_ids,
    normalize_ahu_ids,
    normalize_filter_ids,
)
from utility.filter_service import visit_dates_by_filter_ids
from utility.resistance import last_dps_by_filter_ids
from utility.upcoming import group_upcoming_ahus, parse_iso_date

ahu_bp = Blueprint("ahu", __name__)


def parse_unit_price(val):
    """Accept blank, number, or '$12.50' / '1,200.00'. Return Decimal-friendly float or None."""
    if val is None:
        return None
    if isinstance(val, bool):
        raise ValueError("unit_price must be a number")
    if isinstance(val, (int, float)):
        n = float(val)
    else:
        s = str(val).replace("$", "").replace(",", "").strip()
        if not s:
            return None
        try:
            n = float(s)
        except ValueError as exc:
            raise ValueError("unit_price must be a number") from exc
    if n < 0:
        raise ValueError("unit_price cannot be negative")
    return round(n, 2)


def changeout_window_for_hospital(hospital):
    """Return (start, end) dates for counting completed changeouts."""
    today = date.today()
    start = getattr(hospital, "contract_year_start", None) if hospital else None
    end = getattr(hospital, "contract_year_end", None) if hospital else None
    if start and end:
        return start, end
    if start and not end:
        return start, today
    # Default: calendar year
    return date(today.year, 1, 1), date(today.year, 12, 31)


def completed_changeouts_for_filter_ids(filter_ids, window_start, window_end):
    if not filter_ids:
        return {}
    rows = (
        db.session.query(JobFilter.filter_id, func.count(JobFilter.id))
        .join(Job, Job.id == JobFilter.job_id)
        .filter(
            JobFilter.filter_id.in_(filter_ids),
            JobFilter.is_completed.is_(True),
            Job.completed_at.isnot(None),
            func.date(Job.completed_at) >= window_start,
            func.date(Job.completed_at) <= window_end,
        )
        .group_by(JobFilter.filter_id)
        .all()
    )
    return {fid: int(cnt) for fid, cnt in rows}


def completed_changeouts_for_filters(filters, ahu_by_id):
    """Count completed changeouts, grouping filters by hospital contract window."""
    groups = {}
    for f in filters:
        ahu = ahu_by_id.get(f.ahu_id) if ahu_by_id else None
        hospital = getattr(ahu, "hospital", None) if ahu else None
        window = changeout_window_for_hospital(hospital)
        groups.setdefault(window, []).append(f.id)
    completed = {}
    for (window_start, window_end), fids in groups.items():
        completed.update(completed_changeouts_for_filter_ids(fids, window_start, window_end))
    return completed


def _query_admin_filters(ahu_ids, include_inactive, active_only):
    q = db.session.query(Filter).filter(Filter.ahu_id.in_(ahu_ids))
    filters = q.order_by(Filter.ahu_id.asc(), Filter.excel_order.asc(), Filter.id.asc()).all()
    if active_only and not include_inactive:
        filters = [f for f in filters if getattr(f, "is_active", True)]
    return filters


# ---------------------------------------------------
# Helper: Safe filter status wrapper
# ---------------------------------------------------
def safe_filter_status(f):
    """
    compute_filter_status can throw if data is unexpected.
    This wrapper ensures we never crash endpoints.
    """
    try:
        st = compute_filter_status(f) or {}
    except Exception:
        traceback.print_exc()
        st = {}

    return {
        "status": st.get("status"),
        "next_due_date": st.get("next_due_date"),
        "days_until_due": st.get("days_until_due"),
        "days_overdue": st.get("days_overdue"),
    }


# ---------------------------------------------------
# Helper: Compute AHU service status safely
# ---------------------------------------------------
def compute_ahu_status_from_filters(filters):
    if not filters:
        return {
            "status": "Pending",
            "next_due_date": None,
            "days_until_due": None,
            "days_overdue": None,
        }

    next_dues = []
    days_until_list = []
    overdue_days = []

    for f in filters:
        st = safe_filter_status(f)

        if st["next_due_date"]:
            next_dues.append(st["next_due_date"])

        if st["days_until_due"] is not None:
            days_until_list.append(st["days_until_due"])

        if st["days_overdue"]:
            overdue_days.append(st["days_overdue"])

    if not next_dues:
        return {
            "status": "Pending",
            "next_due_date": None,
            "days_until_due": None,
            "days_overdue": None,
        }

    if overdue_days:
        return {
            "status": "Overdue",
            "next_due_date": min(next_dues),
            "days_until_due": 0,
            "days_overdue": max(overdue_days),
        }

    if any(d <= 7 for d in days_until_list):
        return {
            "status": "Due Soon",
            "next_due_date": min(next_dues),
            "days_until_due": min(days_until_list) if days_until_list else None,
            "days_overdue": 0,
        }

    # Completed (not overdue, not due soon)
    return {
        "status": "Completed",
        "next_due_date": min(next_dues),
        "days_until_due": min(days_until_list) if days_until_list else None,
        "days_overdue": 0,
    }


# ---------------------------------------------------
# Get AHU details by QR code
# ---------------------------------------------------
@ahu_bp.route("/qr/<string:ahu_id>", methods=["GET"])
@require_auth
def get_ahu_by_qr(ahu_id):
    try:
        # Support both numeric IDs (new) and legacy labels like "AHU-001".
        ahu_obj = None
        try:
            aid = int(ahu_id)
            ahu_obj = db.session.get(AHU, aid)
        except Exception:
            # not numeric — try to find by canonical name
            ahu_obj = AHU.query.filter_by(name=ahu_id).first()

        if not ahu_obj:
            # Return 200 with a not_found flag to avoid noisy 404s in clients
            return jsonify({"not_found": True}), 200

        # Only ACTIVE filters should be returned/used for status
        active_filters = (
            db.session.query(Filter)
            .filter(Filter.ahu_id == ahu_obj.id, Filter.is_active.is_(True))
            .order_by(Filter.excel_order.asc(), Filter.id.asc())
            .all()
        )

        last_dps = last_dps_by_filter_ids([f.id for f in active_filters])
        filters_payload = []
        for f in active_filters:
            st = safe_filter_status(f)
            prev = last_dps.get(f.id) or {}
            filters_payload.append({
                "id": f.id,
                "phase": f.phase,
                "part_number": f.part_number,
                "size": f.size,
                "quantity": f.quantity,
                "frequency_days": f.frequency_days,
                "last_service_date": (
                    f.last_service_date.isoformat()
                    if getattr(f, "last_service_date", None) else None
                ),
                "last_inspected_date": (
                    f.last_inspected_date.isoformat()
                    if getattr(f, "last_inspected_date", None) else None
                ),
                "previous_initial_resistance": prev.get("initial_resistance"),
                "previous_final_resistance": prev.get("final_resistance"),
                "previous_dps_at": prev.get("completed_at"),
                "previous_initial_dps_at": prev.get("initial_dps_at") or prev.get("completed_at"),
                "previous_final_dps_at": prev.get("final_dps_at"),
                **{k: v for k, v in st.items() if v is not None}
            })

        ahu_status = compute_ahu_status_from_filters(active_filters)

        payload = {
            "ahu_id": ahu_obj.id,
            "hospital_id": ahu_obj.hospital_id,
            "hospital_name": ahu_obj.hospital.name if ahu_obj.hospital else None,
            "name": ahu_obj.name,
            "location": ahu_obj.location,
            "notes": ahu_obj.notes,
            **ahu_status,
            "filters": filters_payload,
        }

        return jsonify(payload), 200

    except Exception as e:
        traceback.print_exc()
        return internal_error(e)


# ---------------------------------------------------
# Admin: Get filters for many AHUs (one request, avoids 429 storms)
# ---------------------------------------------------
@ahu_bp.route("/admin/filters", methods=["GET"])
@require_admin
def get_admin_filters_by_ahu():
    try:
        ahu_ids = parse_ahu_ids(request.args.get("ahu_ids") or request.args.get("ids"))
        if not ahu_ids:
            return jsonify({"filters_by_ahu": {}}), 200

        include_inactive = request.args.get("include_inactive", "0") == "1"
        active_only = request.args.get("active_only", "0") == "1"

        ahus = (
            db.session.query(AHU)
            .options(joinedload(AHU.hospital))
            .filter(AHU.id.in_(ahu_ids))
            .all()
        )
        ahu_by_id = {a.id: a for a in ahus}
        found_ids = list(ahu_by_id.keys())
        filters = _query_admin_filters(found_ids, include_inactive, active_only) if found_ids else []
        completed_by_filter = completed_changeouts_for_filters(filters, ahu_by_id)
        history = visit_dates_by_filter_ids([f.id for f in filters])

        out = {str(aid): [] for aid in ahu_ids}
        for f in filters:
            out.setdefault(str(f.ahu_id), []).append(
                admin_filter_dict(f, completed_by_filter, history)
            )

        return jsonify({"filters_by_ahu": out}), 200
    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500


# ---------------------------------------------------
# Admin: Get filters for an AHU (ACTIVE only)
# ---------------------------------------------------
@ahu_bp.route("/admin/ahus/<string:ahu_id>/filters", methods=["GET"])
@require_admin
def get_filters_for_admin(ahu_id):
    try:
        # Accept either numeric id or legacy label
        ahu = None
        try:
            aid = int(ahu_id)
            ahu = (
                db.session.query(AHU)
                .options(joinedload(AHU.hospital))
                .filter_by(id=aid)
                .first()
            )
        except Exception:
            ahu = (
                AHU.query.options(joinedload(AHU.hospital))
                .filter_by(name=ahu_id)
                .first()
            )

        if not ahu:
            return jsonify({"error": "AHU not found"}), 404

        include_inactive = request.args.get("include_inactive", "0") == "1"
        active_only = request.args.get("active_only", "0") == "1"

        filters = _query_admin_filters([ahu.id], include_inactive, active_only)
        completed_by_filter = completed_changeouts_for_filters(
            filters, {ahu.id: ahu}
        )
        history = visit_dates_by_filter_ids([f.id for f in filters])
        result = [admin_filter_dict(f, completed_by_filter, history) for f in filters]
        return jsonify(result), 200

    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500


# ---------------------------------------------------
# Admin: Add filter
# ---------------------------------------------------
@ahu_bp.route("/admin/ahus/<string:ahu_id>/filters", methods=["POST"])
@require_admin
def add_filter(ahu_id):
    try:
        data = request.json or {}

        # Resolve AHU id (support numeric and legacy label)
        try:
            aid = int(ahu_id)
        except Exception:
            ahu_obj = AHU.query.filter_by(name=ahu_id).first()
            if not ahu_obj:
                return jsonify({"error": "AHU not found"}), 404
            aid = ahu_obj.id

        # defensive defaults (prevents KeyError 500)
        f = Filter(
            ahu_id=aid,
            phase=data.get("phase", ""),
            part_number=data.get("part_number", ""),
            size=data.get("size", ""),
            quantity=int(data.get("quantity", 1)),
            frequency_days=int(data.get("frequency_days", 90)),
            is_active=True,
        )

        if "unit_price" in data:
            try:
                f.unit_price = parse_unit_price(data.get("unit_price"))
            except ValueError as e:
                return jsonify({"error": str(e)}), 400

        # Optional: accept last_service_date from admin UI
        if data.get("last_service_date"):
            try:
                f.last_service_date = isoparse(str(data.get("last_service_date"))).date()
            except Exception:
                pass

        db.session.add(f)
        db.session.commit()

        return jsonify({"message": "Filter added", "id": f.id}), 201

    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500


# ---------------------------------------------------
# Admin: Deactivate (soft delete)
# ---------------------------------------------------
@ahu_bp.route("/admin/filters/<int:filter_id>/deactivate", methods=["PATCH"])
@require_admin
def deactivate_filter(filter_id):
    try:
        f = db.session.get(Filter, filter_id)
        if not f:
            return jsonify({"error": "Filter not found"}), 404

        f.is_active = False
        db.session.commit()

        return jsonify({"message": "Filter deactivated", "id": f.id}), 200

    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500


# ---------------------------------------------------
# Admin: Update filter
# ---------------------------------------------------
@ahu_bp.route("/admin/filters/<int:filter_id>", methods=["PUT"])
@require_admin
def update_filter(filter_id):
    try:
        f = db.session.get(Filter, filter_id)
        if not f:
            return jsonify({"error": "Filter not found"}), 404

        data = request.json or {}

        # only update known fields (prevents KeyError)
        f.phase = data.get("phase", f.phase)
        f.part_number = data.get("part_number", f.part_number)
        f.size = data.get("size", f.size)
        f.quantity = int(data.get("quantity", f.quantity))
        f.frequency_days = int(data.get("frequency_days", f.frequency_days))
        if "unit_price" in data:
            try:
                f.unit_price = parse_unit_price(data.get("unit_price"))
            except ValueError as e:
                return jsonify({"error": str(e)}), 400
        # allow last_service_date to be updated by admin (accepts YYYY-MM-DD or ISO)
        if "last_service_date" in data:
            try:
                val = data.get("last_service_date")
                if val is None or str(val).strip() == "":
                    f.last_service_date = None
                else:
                    f.last_service_date = isoparse(str(val)).date()
            except Exception:
                # ignore bad parse
                pass

        db.session.commit()
        return jsonify({"message": "Filter updated"}), 200

    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500


# ---------------------------------------------------
# Admin: Hard delete (keep if you still want it)
# ---------------------------------------------------
@ahu_bp.route("/admin/filters/<int:filter_id>", methods=["DELETE"])
@require_admin
def delete_filter(filter_id):
    try:
        f = db.session.get(Filter, filter_id)
        if not f:
            return jsonify({"error": "Filter not found"}), 404

        deleted = delete_filters_by_ids([filter_id])
        db.session.commit()
        return jsonify({"message": "Filter removed", **deleted}), 200

    except Exception as e:
        db.session.rollback()
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500


@ahu_bp.route("/admin/filters/bulk-delete", methods=["POST"])
@require_admin
def admin_bulk_delete_filters():
    """Delete selected survey line items. Does not delete the AHU."""
    try:
        data = request.json or {}
        raw_ids = data.get("ids")
        if not isinstance(raw_ids, list):
            return jsonify({"error": "ids must be a list of filter ids"}), 400

        ids = normalize_filter_ids(raw_ids)
        if not ids:
            return jsonify({"error": "No valid filter ids"}), 400
        if len(raw_ids) > FILTER_DELETE_LIMIT:
            return jsonify({"error": f"Delete at most {FILTER_DELETE_LIMIT} filters at a time"}), 400

        deleted = delete_filters_by_ids(ids)
        db.session.commit()
        return jsonify({"message": "Filters deleted", **deleted}), 200

    except Exception as e:
        db.session.rollback()
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500


# ---------------------------------------------------
# Get all AHUs (accessible by all authenticated users for read-only)
# ---------------------------------------------------
@ahu_bp.route("/ahus", methods=["GET"])
@require_auth
def get_all_ahus():
    """
    Get all AHUs with their status information.
    This endpoint is accessible by all users (both tech and admin) for read-only access.
    """
    try:
        ahus = (
            db.session.query(AHU)
                .options(joinedload(AHU.hospital), joinedload(AHU.building), selectinload(AHU.filters))
            .order_by(AHU.hospital_id.asc(), AHU.excel_order.asc(), AHU.id.asc())
            .all()
        )

        payload = []
        for a in ahus:
            active_filters = [f for f in a.filters if getattr(f, "is_active", True)]

            status_data = compute_ahu_status_from_filters(active_filters)

            overdue_count = 0
            due_soon_count = 0
            last_serviced_dates = []

            for f in active_filters:
                st = safe_filter_status(f)
                if st.get("status") == "Overdue":
                    overdue_count += 1
                elif st.get("status") == "Due Soon":
                    due_soon_count += 1

                if getattr(f, "last_service_date", None):
                    last_serviced_dates.append(f.last_service_date)

            payload.append({
                "id": a.id,
                "hospital_id": a.hospital_id,
                "hospital": a.hospital.name if a.hospital else None,
                "name": a.name,
                "location": a.location,
                "notes": a.notes,

                "overdue_count": overdue_count,
                "due_soon_count": due_soon_count,
                "last_serviced": (
                    max(last_serviced_dates).isoformat()
                    if last_serviced_dates else None
                ),

                "status": status_data["status"],
                "next_due_date": status_data["next_due_date"],
                "days_until_due": status_data["days_until_due"],
                "days_overdue": status_data["days_overdue"],

                "filters_count": len(active_filters),
                "building_id": a.building_id,
                "building": (a.building.name if a.building and getattr(a.building, 'name', None) else None),
            })

        return jsonify(payload), 200

    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500


# ---------------------------------------------------
# Admin: Upcoming due filters (next 30 days), grouped
# ---------------------------------------------------
@ahu_bp.route("/admin/upcoming", methods=["GET"])
@require_admin
def admin_upcoming():
    try:
        from_raw = request.args.get("from")
        to_raw = request.args.get("to")
        if bool(from_raw) != bool(to_raw):
            return jsonify({"error": "from and to are both required"}), 400
        try:
            from_date = parse_iso_date(from_raw)
            to_date = parse_iso_date(to_raw)
        except ValueError as e:
            return jsonify({"error": str(e)}), 400

        ahus = (
            db.session.query(AHU)
            .options(
                joinedload(AHU.hospital),
                joinedload(AHU.building),
                selectinload(AHU.filters),
            )
            .order_by(AHU.hospital_id.asc(), AHU.excel_order.asc(), AHU.id.asc())
            .all()
        )
        return jsonify(group_upcoming_ahus(ahus, from_date=from_date, to_date=to_date)), 200
    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500


# ---------------------------------------------------
# Admin: Get all AHUs
# ---------------------------------------------------
@ahu_bp.route("/admin/ahus", methods=["GET"])
@require_admin
def admin_get_all_ahus():
    try:
        ahus = (
            db.session.query(AHU)
                .options(joinedload(AHU.hospital), joinedload(AHU.building), selectinload(AHU.filters))
            .order_by(AHU.hospital_id.asc(), AHU.excel_order.asc(), AHU.id.asc())
            .all()
        )

        payload = []
        for a in ahus:
            active_filters = [f for f in a.filters if getattr(f, "is_active", True)]

            status_data = compute_ahu_status_from_filters(active_filters)

            overdue_count = 0
            due_soon_count = 0
            last_serviced_dates = []

            for f in active_filters:
                st = safe_filter_status(f)
                if st.get("status") == "Overdue":
                    overdue_count += 1
                elif st.get("status") == "Due Soon":
                    due_soon_count += 1

                if getattr(f, "last_service_date", None):
                    last_serviced_dates.append(f.last_service_date)

            payload.append({
                "id": a.id,
                "hospital_id": a.hospital_id,
                "hospital": a.hospital.name if a.hospital else None,
                "name": a.name,
                "location": a.location,
                "notes": a.notes,

                "overdue_count": overdue_count,
                "due_soon_count": due_soon_count,
                "last_serviced": (
                    max(last_serviced_dates).isoformat()
                    if last_serviced_dates else None
                ),

                "status": status_data["status"],
                "next_due_date": status_data["next_due_date"],
                "days_until_due": status_data["days_until_due"],
                "days_overdue": status_data["days_overdue"],

                "filters_count": len(active_filters),
                "building_id": a.building_id,
                "building": (a.building.name if a.building and getattr(a.building, 'name', None) else None),
            })

        return jsonify(payload), 200

    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500


@ahu_bp.route("/admin/filters/<int:filter_id>/reactivate", methods=["PATCH"])
@require_admin
def reactivate_filter(filter_id):
    f = db.session.get(Filter, filter_id)
    if not f:
        return jsonify({"error": "Filter not found"}), 404

    f.is_active = True
    db.session.commit()

    return jsonify({"message": "Filter reactivated", "id": f.id}), 200


# ---------------------------------------------------
# Admin: Create AHU
# ---------------------------------------------------
@ahu_bp.route("/admin/ahus", methods=["POST"])
@require_admin
def admin_create_ahu():
    try:
        data = request.json or {}

        hospital_id = data.get("hospital_id")
        if hospital_id is None:
            return jsonify({"error": "hospital_id is required"}), 400

        try:
            hospital_id = int(hospital_id)
        except Exception:
            return jsonify({"error": "hospital_id must be numeric"}), 400

        name = data.get("name") or f"AHU {hospital_id}"
        location = data.get("location")
        notes = data.get("notes")
        building_id = data.get("building_id")
        excel_order = data.get("excel_order")

        # optional numeric conversions
        try:
            building_id = int(building_id) if building_id is not None else None
        except Exception:
            building_id = None
        try:
            excel_order = int(excel_order) if excel_order is not None else None
        except Exception:
            excel_order = None

        a = AHU(
            hospital_id=hospital_id,
            building_id=building_id,
            name=name,
            location=location,
            notes=notes,
            excel_order=excel_order,
        )
        db.session.add(a)
        db.session.commit()

        return jsonify({
            "id": a.id,
            "hospital_id": a.hospital_id,
            "building_id": a.building_id,
            "name": a.name,
            "location": a.location,
            "notes": a.notes,
            "excel_order": a.excel_order,
        }), 201

    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500


# ---------------------------------------------------
# Admin: Update AHU (partial) - allow updating notes / invoice metadata
# ---------------------------------------------------
@ahu_bp.route("/admin/ahus/<int:ahu_id>", methods=["PATCH"])
@require_admin
def admin_update_ahu(ahu_id):
    try:
        a = db.session.get(AHU, ahu_id)
        if not a:
            return jsonify({"error": "AHU not found"}), 404

        data = request.json or {}
        notes = data.get("notes")
        invoices = data.get("invoices")  # expected as object like { last: "..", "30": "..", "90": ".." }
        filter_invoices = data.get("filter_invoices")  # expected mapping { filter_id: invoice_number }

        # Preserve existing notes but strip any existing JSON blocks we'll manage
        existing = a.notes or ""
        import re, json


        # extract any existing FILTER_INVOICES_JSON block so we can merge rather than overwrite
        fi_existing = {}
        m_fi = re.search(r'FILTER_INVOICES_JSON::(\{.*?\})', existing)
        if m_fi:
            try:
                fi_existing = json.loads(m_fi.group(1)) or {}
            except Exception:
                fi_existing = {}

        # remove managed JSON blocks from notes (we'll re-attach merged versions)
        cleaned = re.sub(r'INVOICES_JSON::\{.*?\}', '', existing)
        cleaned = re.sub(r'FILTER_INVOICES_JSON::\{.*?\}', '', cleaned)
        base = cleaned.strip()
        base = base.rstrip("|").strip()

        new_notes = base or ""

        if notes is not None and notes != "":
            if new_notes:
                new_notes = new_notes + " | " + str(notes)
            else:
                new_notes = str(notes)

        if invoices is not None:
            try:
                inv_json = json.dumps(invoices)
                inv_block = f"INVOICES_JSON::{inv_json}"
                if new_notes:
                    new_notes = new_notes + " | " + inv_block
                else:
                    new_notes = inv_block
            except Exception:
                # fallback: ignore invoices if serialization fails
                pass

        if filter_invoices is not None:
            try:
                # merge incoming mapping into existing map
                for k, v in (filter_invoices or {}).items():
                    # keys may be numeric in payload; normalize to str
                    ks = str(k)
                    if v is None or (isinstance(v, str) and v.strip() == ""):
                        # remove entry when empty
                        if ks in fi_existing:
                            del fi_existing[ks]
                    else:
                        fi_existing[ks] = v

                # only attach block if non-empty
                if fi_existing:
                    fi_json = json.dumps(fi_existing)
                    fi_block = f"FILTER_INVOICES_JSON::{fi_json}"
                    if new_notes:
                        new_notes = new_notes + " | " + fi_block
                    else:
                        new_notes = fi_block
            except Exception:
                pass

        a.notes = new_notes
        db.session.commit()

        return jsonify({"id": a.id, "notes": a.notes}), 200

    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500


# ---------------------------------------------------
# Admin: Delete one AHU (filters + jobs go with it)
# ---------------------------------------------------
@ahu_bp.route("/admin/ahus/<int:ahu_id>", methods=["DELETE"])
@require_admin
def admin_delete_ahu(ahu_id):
    try:
        a = db.session.get(AHU, ahu_id)
        if not a:
            return jsonify({"error": "AHU not found"}), 404

        deleted = delete_ahus_by_ids([ahu_id])
        db.session.commit()
        return jsonify({"message": "AHU deleted", **deleted}), 200

    except Exception as e:
        db.session.rollback()
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500


# ---------------------------------------------------
# Admin: Delete several AHUs at once (junk import cleanup)
# ---------------------------------------------------
@ahu_bp.route("/admin/ahus/bulk-delete", methods=["POST"])
@require_admin
def admin_bulk_delete_ahus():
    try:
        data = request.json or {}
        raw_ids = data.get("ids")
        if not isinstance(raw_ids, list):
            return jsonify({"error": "ids must be a list of AHU ids"}), 400

        ids = normalize_ahu_ids(raw_ids)
        if not ids:
            return jsonify({"error": "No valid AHU ids"}), 400
        if len(raw_ids) > AHU_DELETE_LIMIT:
            return jsonify({"error": f"Delete at most {AHU_DELETE_LIMIT} AHUs at a time"}), 400

        deleted = delete_ahus_by_ids(ids)
        db.session.commit()
        return jsonify({"message": "AHUs deleted", **deleted}), 200

    except Exception as e:
        db.session.rollback()
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500
