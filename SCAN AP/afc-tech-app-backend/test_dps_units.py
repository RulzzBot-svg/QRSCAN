#!/usr/bin/env python3
"""Tech DPS unit list: director-style building groups, DPS-only, not the hospital portal."""
import os
import tempfile
from datetime import datetime, timedelta

from flask import Flask

from db import db
from extensions import limiter
from middleware.jwt_utils import create_access_token, token_string
from models import AHU, Building, ClientUser, Filter, Hospital, Job, JobFilter, Technician
from routes.ahu_routes import ahu_bp
from routes.client_routes import client_bp
from routes.hospital_routes import hospital_bp
from routes.tech_routes import tech_bp


def make_app(db_path):
    app = Flask(__name__)
    app.config["SQLALCHEMY_DATABASE_URI"] = "sqlite:///" + db_path.replace("\\", "/")
    app.config["SQLALCHEMY_TRACK_MODIFICATIONS"] = False
    app.config["JWT_SECRET"] = "dps-units-test-secret"
    app.config["JWT_EXPIRY_HOURS"] = "12"
    app.config["TESTING"] = True
    db.init_app(app)
    limiter.init_app(app)
    app.register_blueprint(client_bp, url_prefix="/api")
    app.register_blueprint(tech_bp, url_prefix="/api")
    app.register_blueprint(ahu_bp, url_prefix="/api")
    app.register_blueprint(hospital_bp, url_prefix="/api")
    with app.app_context():
        db.create_all()
    return app


def assert_eq(actual, expected, msg):
    if actual != expected:
        raise AssertionError(f"{msg}: expected {expected!r}, got {actual!r}")


def header(app, user_id, role, token_type="tech"):
    with app.app_context():
        token = token_string(create_access_token(user_id, role, token_type=token_type))
    return {"Authorization": f"Bearer {token}"}


def main():
    fd, db_path = tempfile.mkstemp(suffix=".db")
    os.close(fd)
    app = make_app(db_path)
    reading_day = datetime(2026, 11, 15, 14, 30, 0)
    with app.app_context():
        hospital = Hospital(name="Memorial", active=True)
        db.session.add(hospital)
        db.session.flush()
        east = Building(hospital_id=hospital.id, name="East Wing")
        west = Building(hospital_id=hospital.id, name="West Wing")
        db.session.add_all([east, west])
        db.session.flush()
        ahu_east = AHU(
            hospital_id=hospital.id,
            building_id=east.id,
            name="AH-101",
            location="Roof",
            excel_order=1,
        )
        ahu_west = AHU(
            hospital_id=hospital.id,
            building_id=west.id,
            name="AH-202",
            location="Basement",
            excel_order=1,
        )
        db.session.add_all([ahu_east, ahu_west])
        db.session.flush()
        pre = Filter(
            ahu_id=ahu_east.id,
            phase="pre",
            part_number="HVP24242",
            size="24x24x2",
            quantity=4,
            frequency_days=90,
            is_active=True,
            excel_order=1,
        )
        final = Filter(
            ahu_id=ahu_east.id,
            phase="final",
            part_number="HVP242412",
            size="24x24x12",
            quantity=2,
            frequency_days=180,
            is_active=True,
            excel_order=2,
        )
        inactive = Filter(
            ahu_id=ahu_east.id,
            phase="old",
            part_number="OLD",
            size="12x12x1",
            quantity=1,
            frequency_days=90,
            is_active=False,
            excel_order=3,
        )
        west_pre = Filter(
            ahu_id=ahu_west.id,
            phase="pre",
            part_number="PN-W",
            size="20x20x2",
            quantity=3,
            frequency_days=90,
            is_active=True,
            excel_order=1,
        )
        db.session.add_all([pre, final, inactive, west_pre])
        tech = Technician(name="AFC Tech", pin="1234", role="technician", active=True)
        director = ClientUser(
            hospital_id=hospital.id,
            name="Director",
            username="director.one",
            pin="0000",
            role="director",
            active=True,
        )
        db.session.add_all([tech, director])
        db.session.flush()
        job = Job(ahu_id=ahu_east.id, tech_id=tech.id, completed_at=reading_day)
        db.session.add(job)
        db.session.flush()
        db.session.add_all([
            JobFilter(
                job_id=job.id,
                filter_id=pre.id,
                is_completed=True,
                initial_resistance=0.42,
                final_resistance=0.81,
            ),
            JobFilter(
                job_id=job.id,
                filter_id=final.id,
                is_completed=True,
                initial_resistance=0.55,
                final_resistance=1.02,
            ),
        ])
        db.session.commit()
        ids = {
            "hospital": hospital.id,
            "ahu_east": ahu_east.id,
            "ahu_west": ahu_west.id,
            "pre": pre.id,
            "final": final.id,
            "tech": tech.id,
            "director": director.id,
        }

    client = app.test_client()
    tech_headers = header(app, ids["tech"], "technician")
    director_headers = header(app, ids["director"], "director", token_type="client")

    missing = client.get("/api/hospital/99999/dps-units", headers=tech_headers)
    assert_eq(missing.status_code, 404, "unknown hospital is 404")

    blocked = client.get(f"/api/hospital/{ids['hospital']}/dps-units")
    assert_eq(blocked.status_code, 401, "logged-out cannot read DPS list")

    director_blocked = client.get(
        f"/api/hospital/{ids['hospital']}/dps-units",
        headers=director_headers,
    )
    assert_eq(director_blocked.status_code, 401, "director portal cannot read tech DPS list")

    portal = client.get("/api/client/ahus", headers=director_headers)
    assert_eq(portal.status_code, 200, "director units still load")
    portal_row = next(a for a in portal.get_json() if a["id"] == ids["ahu_east"])
    assert "filters" not in portal_row, "director list stays summary-only"
    assert "initial_dps" not in portal_row, "director list has no DPS"

    res = client.get(f"/api/hospital/{ids['hospital']}/dps-units", headers=tech_headers)
    assert_eq(res.status_code, 200, "tech can load DPS unit list")
    payload = res.get_json()
    assert_eq(payload["name"], "Memorial", "hospital name")
    ahus = payload["ahus"]
    assert_eq([a["name"] for a in ahus], ["AH-101", "AH-202"], "walk order by building then unit")
    assert_eq(ahus[0]["building"], "East Wing", "first group is East Wing")
    assert_eq(ahus[1]["building"], "West Wing", "second group is West Wing")

    east_filters = ahus[0]["filters"]
    assert_eq([f["phase"] for f in east_filters], ["pre", "final"], "stages in excel order")
    assert_eq(east_filters[0]["size"], "24x24x2", "pre size")
    assert_eq(east_filters[0]["initial_dps"], 0.42, "pre initial DPS")
    assert_eq(east_filters[0]["final_dps"], 0.81, "pre final DPS")
    assert_eq(east_filters[0]["as_of"], "2026-11-15", "pre as-of is the reading date")
    assert_eq(east_filters[1]["size"], "24x24x12", "final size")
    assert_eq(east_filters[1]["initial_dps"], 0.55, "final initial DPS")
    assert_eq(east_filters[1]["final_dps"], 1.02, "final final DPS")
    assert_eq(east_filters[1]["as_of"], "2026-11-15", "final as-of is the reading date")
    assert all(f["phase"] != "old" for f in east_filters), "inactive filters omitted"

    west_filters = ahus[1]["filters"]
    assert_eq(len(west_filters), 1, "west has one stage")
    assert_eq(west_filters[0]["initial_dps"], None, "no DPS is null, not 0")
    assert_eq(west_filters[0]["final_dps"], None, "missing final DPS is null")
    assert_eq(west_filters[0]["as_of"], None, "no reading date when no DPS")

    keys = set(east_filters[0].keys())
    assert keys <= {"id", "phase", "size", "initial_dps", "final_dps", "as_of"}, keys
    ahu_keys = set(ahus[0].keys())
    assert ahu_keys <= {"id", "name", "building", "filters"}, ahu_keys

    try:
        os.unlink(db_path)
    except OSError:
        pass
    print("dps units tests passed")


if __name__ == "__main__":
    main()
