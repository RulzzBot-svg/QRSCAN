#!/usr/bin/env python3
"""Inspect visits must not move last replaced; jobs store every changeout date."""
import os
import tempfile
from datetime import date, datetime

from flask import Flask

from db import db
from extensions import limiter
from middleware.jwt_utils import create_access_token, token_string
from models import AHU, Filter, Hospital, Job, JobFilter, Technician
from routes.ahu_routes import ahu_bp
from routes.job_routes import job_bp
from utility.filter_service import apply_visit_dates, recompute_filter_service_dates, visit_dates_by_filter_ids


def make_app(db_path):
    app = Flask(__name__)
    app.config["SQLALCHEMY_DATABASE_URI"] = "sqlite:///" + db_path.replace("\\", "/")
    app.config["SQLALCHEMY_TRACK_MODIFICATIONS"] = False
    app.config["JWT_SECRET"] = "filter-service-test-secret"
    app.config["JWT_EXPIRY_HOURS"] = "12"
    app.config["TESTING"] = True
    db.init_app(app)
    limiter.init_app(app)
    app.register_blueprint(ahu_bp, url_prefix="/api")
    app.register_blueprint(job_bp, url_prefix="/api")
    with app.app_context():
        db.create_all()
    return app


def assert_eq(actual, expected, msg):
    if actual != expected:
        raise AssertionError(f"{msg}: expected {expected!r}, got {actual!r}")


def header(app, tech_id, role="technician"):
    with app.app_context():
        token = token_string(create_access_token(tech_id, role, token_type="tech"))
    return {"Authorization": "Bearer " + token}


def test_apply_visit_dates_inspect_does_not_move_replaced():
    filt = Filter(
        ahu_id=1,
        phase="PRE",
        part_number="X",
        size="24x24x2",
        quantity=1,
        frequency_days=90,
        last_service_date=date(2026, 1, 15),
        last_inspected_date=None,
    )
    apply_visit_dates(
        filt,
        is_completed=False,
        is_inspected=True,
        when=datetime(2026, 11, 20, 12, 0, 0),
    )
    assert_eq(filt.last_service_date, date(2026, 1, 15), "inspect leaves last replaced")
    assert_eq(filt.last_inspected_date, date(2026, 11, 20), "inspect writes last inspected")

    apply_visit_dates(
        filt,
        is_completed=True,
        is_inspected=True,
        when=datetime(2026, 12, 1, 8, 0, 0),
    )
    assert_eq(filt.last_service_date, date(2026, 12, 1), "replace updates last replaced")
    assert_eq(filt.last_inspected_date, date(2026, 12, 1), "replace also counts as inspect")


def test_create_job_inspect_vs_replace():
    fd, db_path = tempfile.mkstemp(suffix=".db")
    os.close(fd)
    app = make_app(db_path)
    try:
        with app.app_context():
            hospital = Hospital(name="Test", active=True)
            db.session.add(hospital)
            db.session.flush()
            ahu = AHU(hospital_id=hospital.id, name="AHU-1", location="Roof")
            db.session.add(ahu)
            db.session.flush()
            filt = Filter(
                ahu_id=ahu.id,
                phase="PRE",
                part_number="HVP",
                size="24x24x2",
                quantity=4,
                frequency_days=90,
                is_active=True,
                last_service_date=date(2026, 6, 1),
            )
            tech = Technician(name="Tech", pin="1234", role="technician", active=True)
            admin = Technician(name="Admin", pin="9999", role="admin", active=True)
            db.session.add_all([filt, tech, admin])
            db.session.commit()
            ids = {"ahu": ahu.id, "filter": filt.id, "tech": tech.id, "admin": admin.id}

        client = app.test_client()
        tech_headers = header(app, ids["tech"])
        inspect_at = datetime(2026, 11, 20, 15, 0, 0)
        res = client.post(
            "/api/jobs",
            headers=tech_headers,
            json={
                "ahu_id": ids["ahu"],
                "completed_at": inspect_at.isoformat() + "Z",
                "filters": [{
                    "filter_id": ids["filter"],
                    "is_inspected": True,
                    "is_completed": False,
                }],
            },
        )
        assert_eq(res.status_code, 201, "inspect job saved")
        with app.app_context():
            row = db.session.get(Filter, ids["filter"])
            assert_eq(row.last_service_date, date(2026, 6, 1), "inspect job does not move replaced date")
            assert_eq(row.last_inspected_date, date(2026, 11, 20), "inspect job sets last inspected")

        replace_at = datetime(2026, 12, 1, 10, 0, 0)
        res = client.post(
            "/api/jobs",
            headers=tech_headers,
            json={
                "ahu_id": ids["ahu"],
                "completed_at": replace_at.isoformat() + "Z",
                "filters": [{
                    "filter_id": ids["filter"],
                    "is_inspected": True,
                    "is_completed": True,
                }],
            },
        )
        assert_eq(res.status_code, 201, "replace job saved")
        with app.app_context():
            row = db.session.get(Filter, ids["filter"])
            assert_eq(row.last_service_date, date(2026, 12, 1), "replace job updates last replaced")
            history = visit_dates_by_filter_ids([ids["filter"]])
            dates = history[ids["filter"]]["changeout_dates"]
            assert "2026-12-01" in dates, "replace date is in unbounded history"
            assert_eq(len(dates), 1, "one replacement stored")
            inspects = history[ids["filter"]]["inspect_dates"]
            assert "2026-11-20" in inspects and "2026-12-01" in inspects, "inspect history keeps both visits"

        qr = client.get(f"/api/qr/{ids['ahu']}", headers=tech_headers)
        assert_eq(qr.status_code, 200, "qr payload")
        payload = qr.get_json()["filters"][0]
        assert_eq(payload["last_service_date"], "2026-12-01", "qr last replaced")
        assert_eq(payload["last_inspected_date"], "2026-12-01", "qr last inspected")

        admin_headers = header(app, ids["admin"], "admin")
        bulk = client.post(
            "/api/admin/filters/bulk-delete",
            headers=admin_headers,
            json={"ids": [ids["filter"]]},
        )
        assert_eq(bulk.status_code, 200, "bulk delete line item")
        with app.app_context():
            assert db.session.get(Filter, ids["filter"]) is None
            assert db.session.get(AHU, ids["ahu"]) is not None
            assert_eq(Job.query.count(), 2, "jobs remain after line-item delete")
    finally:
        try:
            os.unlink(db_path)
        except OSError:
            pass


def test_recompute_rolls_inspect_overwrite_back_to_replace():
    fd, db_path = tempfile.mkstemp(suffix=".db")
    os.close(fd)
    app = make_app(db_path)
    try:
        with app.app_context():
            hospital = Hospital(name="Test", active=True)
            db.session.add(hospital)
            db.session.flush()
            ahu = AHU(hospital_id=hospital.id, name="AHU-1")
            db.session.add(ahu)
            db.session.flush()
            filt = Filter(
                ahu_id=ahu.id,
                phase="PRE",
                part_number="HVP",
                size="24x24x2",
                quantity=1,
                frequency_days=90,
                last_service_date=date(2026, 11, 20),
            )
            tech = Technician(name="Tech", pin="x", role="technician", active=True)
            db.session.add_all([filt, tech])
            db.session.flush()
            replaced = Job(ahu_id=ahu.id, tech_id=tech.id, completed_at=datetime(2026, 6, 1, 12))
            inspected = Job(ahu_id=ahu.id, tech_id=tech.id, completed_at=datetime(2026, 11, 20, 12))
            db.session.add_all([replaced, inspected])
            db.session.flush()
            db.session.add_all([
                JobFilter(job_id=replaced.id, filter_id=filt.id, is_completed=True, is_inspected=False),
                JobFilter(job_id=inspected.id, filter_id=filt.id, is_completed=False, is_inspected=True),
            ])
            db.session.commit()
            fid = filt.id
            updated = recompute_filter_service_dates()
            db.session.commit()
            row = db.session.get(Filter, fid)
            assert_eq(row.last_service_date, date(2026, 6, 1), "inspect overwrite rolled back")
            assert_eq(row.last_inspected_date, date(2026, 11, 20), "inspect date filled")
            assert updated, "repair reported a change"
    finally:
        try:
            os.unlink(db_path)
        except OSError:
            pass


def main():
    test_apply_visit_dates_inspect_does_not_move_replaced()
    test_create_job_inspect_vs_replace()
    test_recompute_rolls_inspect_overwrite_back_to_replace()
    print("filter_service tests passed")


if __name__ == "__main__":
    main()
