import os
import tempfile
from datetime import date, datetime

from flask import Flask
from sqlalchemy import event
from sqlalchemy.engine import Engine

from db import db
from models import (
    AHU,
    Building,
    Filter,
    Hospital,
    Job,
    JobFilter,
    JobSignature,
    Notification,
    Technician,
)
from utility.ahu_delete import (
    AHU_DELETE_LIMIT,
    FILTER_DELETE_LIMIT,
    clear_hospital_survey_records,
    delete_ahus_by_ids,
    delete_filters_by_ids,
    normalize_ahu_ids,
    normalize_filter_ids,
)


def _enable_sqlite_foreign_keys():
    @event.listens_for(Engine, "connect")
    def _set_sqlite_pragma(dbapi_connection, connection_record):
        cursor = dbapi_connection.cursor()
        try:
            cursor.execute("PRAGMA foreign_keys=ON")
        finally:
            cursor.close()


_enable_sqlite_foreign_keys()


def make_app(db_path):
    app = Flask(__name__)
    app.config["SQLALCHEMY_DATABASE_URI"] = "sqlite:///" + db_path.replace("\\", "/")
    app.config["SQLALCHEMY_TRACK_MODIFICATIONS"] = False
    db.init_app(app)
    with app.app_context():
        db.create_all()
    return app


def assert_eq(actual, expected, msg):
    if actual != expected:
        raise AssertionError(f"{msg}: expected {expected!r}, got {actual!r}")


def seed_pair(app):
    with app.app_context():
        hospital = Hospital(name="Test Hospital")
        db.session.add(hospital)
        db.session.flush()
        building = Building(hospital_id=hospital.id, name="East")
        db.session.add(building)
        db.session.flush()
        keep = AHU(
            hospital_id=hospital.id,
            building_id=building.id,
            name="AHU-KEEP",
            location="Roof",
        )
        junk = AHU(
            hospital_id=hospital.id,
            building_id=building.id,
            name="AHU-JUNK",
            location="Notes from Excel",
        )
        db.session.add_all([keep, junk])
        db.session.flush()
        keep_filter = Filter(
            ahu_id=keep.id,
            phase="PRE",
            part_number="KEEP-PN",
            size="12x12x1",
            quantity=1,
            frequency_days=90,
            last_service_date=date(2026, 1, 1),
        )
        junk_filter = Filter(
            ahu_id=junk.id,
            phase="FINAL",
            part_number="JUNK-PN",
            size="24x24x2",
            quantity=4,
            frequency_days=90,
        )
        db.session.add_all([keep_filter, junk_filter])
        tech = Technician(name="Tech", pin="hashed", role="technician")
        db.session.add(tech)
        db.session.flush()
        job = Job(ahu_id=junk.id, tech_id=tech.id, overall_notes="imported junk")
        db.session.add(job)
        db.session.flush()
        db.session.add(
            JobFilter(job_id=job.id, filter_id=junk_filter.id, is_completed=True)
        )
        db.session.add(
            JobSignature(
                job_id=job.id,
                signer_name="X",
                signer_role="tech",
                signature_data="sig",
            )
        )
        db.session.add(
            Notification(
                hospital_id=hospital.id,
                ahu_id=junk.id,
                job_id=job.id,
                comment_text="from junk unit",
            )
        )
        db.session.commit()
        return {
            "hospital_id": hospital.id,
            "building_id": building.id,
            "keep_id": keep.id,
            "junk_id": junk.id,
            "keep_filter_id": keep_filter.id,
            "junk_filter_id": junk_filter.id,
            "job_id": job.id,
        }


def test_normalize_ahu_ids():
    assert_eq(normalize_ahu_ids(["12", 12, "abc", -1, 0, 15]), [12, 15], "dedupe and skip junk")
    assert_eq(normalize_ahu_ids(None), [], "empty")
    too_many = list(range(1, AHU_DELETE_LIMIT + 20))
    assert_eq(len(normalize_ahu_ids(too_many)), AHU_DELETE_LIMIT, "cap")
    assert_eq(len(normalize_ahu_ids(too_many, limit=None)), AHU_DELETE_LIMIT + 19, "fresh-start has no cap")


def test_delete_ahus_by_ids_removes_related_and_keeps_the_rest():
    db_fd, db_path = tempfile.mkstemp(suffix=".db")
    os.close(db_fd)
    app = make_app(db_path)
    try:
        ids = seed_pair(app)
        with app.app_context():
            result = delete_ahus_by_ids([ids["junk_id"], "nope", ids["junk_id"]])
            db.session.commit()

            assert_eq(result["ahus"], 1, "one AHU deleted")
            assert_eq(result["filters"], 1, "junk filter deleted")
            assert_eq(result["jobs"], 1, "junk job deleted")
            assert_eq(result["ids"], [ids["junk_id"]], "deleted id reported")

            assert db.session.get(AHU, ids["junk_id"]) is None
            assert db.session.get(Filter, ids["junk_filter_id"]) is None
            assert db.session.get(Job, ids["job_id"]) is None
            assert JobFilter.query.count() == 0
            assert JobSignature.query.count() == 0
            assert Notification.query.count() == 0

            keep = db.session.get(AHU, ids["keep_id"])
            assert keep is not None
            assert keep.name == "AHU-KEEP"
            assert db.session.get(Filter, ids["keep_filter_id"]) is not None
            assert db.session.get(Hospital, ids["hospital_id"]) is not None
            assert db.session.get(Building, ids["building_id"]) is not None

            empty = delete_ahus_by_ids([999999])
            assert_eq(empty["ahus"], 0, "missing id is a no-op")
    finally:
        try:
            os.unlink(db_path)
        except OSError:
            pass


def test_fresh_start_clears_more_ahus_than_the_admin_delete_cap():
    """Eisenhower-sized hospitals exceed AHU_DELETE_LIMIT; buildings still have AHU FKs."""
    db_fd, db_path = tempfile.mkstemp(suffix=".db")
    os.close(db_fd)
    app = make_app(db_path)
    try:
        with app.app_context():
            hospital = Hospital(name="Eisenhower")
            db.session.add(hospital)
            db.session.flush()
            building = Building(hospital_id=hospital.id, name="Main")
            db.session.add(building)
            db.session.flush()
            extra = AHU_DELETE_LIMIT + 10
            for n in range(extra):
                db.session.add(
                    AHU(
                        hospital_id=hospital.id,
                        building_id=building.id,
                        name=f"AHU-{n + 1}",
                        location="Roof",
                    )
                )
            db.session.commit()
            hid = hospital.id
            bid = building.id
            assert_eq(AHU.query.filter_by(hospital_id=hid).count(), extra, "setup many AHUs")

            result = clear_hospital_survey_records(hid)
            db.session.commit()

            assert_eq(result["ahus"], extra, "every AHU is removed, not only the first 150")
            assert_eq(result["buildings"], 1, "building is removed")
            assert_eq(AHU.query.filter_by(hospital_id=hid).count(), 0, "no leftover AHUs")
            assert db.session.get(Building, bid) is None
            assert db.session.get(Hospital, hid) is not None
    finally:
        try:
            os.unlink(db_path)
        except OSError:
            pass


def test_delete_ahus_by_ids_keeps_admin_cap():
    db_fd, db_path = tempfile.mkstemp(suffix=".db")
    os.close(db_fd)
    app = make_app(db_path)
    try:
        with app.app_context():
            hospital = Hospital(name="Cap Hospital")
            db.session.add(hospital)
            db.session.flush()
            building = Building(hospital_id=hospital.id, name="Main")
            db.session.add(building)
            db.session.flush()
            extra = AHU_DELETE_LIMIT + 5
            for n in range(extra):
                db.session.add(
                    AHU(
                        hospital_id=hospital.id,
                        building_id=building.id,
                        name=f"AHU-{n + 1}",
                        location="Roof",
                    )
                )
            db.session.commit()
            ids = [r[0] for r in db.session.query(AHU.id).all()]
            result = delete_ahus_by_ids(ids)
            db.session.commit()
            assert_eq(result["ahus"], AHU_DELETE_LIMIT, "admin delete still caps")
            leftover = AHU.query.count()
            assert_eq(leftover, 5, "units beyond the cap stay")
            assert db.session.get(Building, building.id) is not None
    finally:
        try:
            os.unlink(db_path)
        except OSError:
            pass


def test_normalize_filter_ids():
    assert_eq(normalize_filter_ids(["12", 12, "abc", -1, 0, 15]), [12, 15], "filter ids")
    too_many = list(range(1, FILTER_DELETE_LIMIT + 20))
    assert_eq(len(normalize_filter_ids(too_many)), FILTER_DELETE_LIMIT, "filter cap")


def test_delete_filters_by_ids_keeps_ahu_and_jobs():
    db_fd, db_path = tempfile.mkstemp(suffix=".db")
    os.close(db_fd)
    app = make_app(db_path)
    try:
        ids = seed_pair(app)
        with app.app_context():
            keep_filter_id = ids["keep_filter_id"]
            junk_filter_id = ids["junk_filter_id"]
            result = delete_filters_by_ids([junk_filter_id, keep_filter_id, "nope"])
            db.session.commit()

            assert_eq(result["filters"], 2, "both line items deleted")
            assert db.session.get(Filter, junk_filter_id) is None
            assert db.session.get(Filter, keep_filter_id) is None
            assert db.session.get(AHU, ids["keep_id"]) is not None
            assert db.session.get(AHU, ids["junk_id"]) is not None
            assert db.session.get(Job, ids["job_id"]) is not None
            assert_eq(JobFilter.query.count(), 0, "job_filters for deleted lines are gone")
    finally:
        try:
            os.unlink(db_path)
        except OSError:
            pass


def main():
    test_normalize_ahu_ids()
    test_normalize_filter_ids()
    test_delete_ahus_by_ids_removes_related_and_keeps_the_rest()
    test_delete_ahus_by_ids_keeps_admin_cap()
    test_fresh_start_clears_more_ahus_than_the_admin_delete_cap()
    test_delete_filters_by_ids_keeps_ahu_and_jobs()
    print("ahu_delete tests passed")


if __name__ == "__main__":
    main()
