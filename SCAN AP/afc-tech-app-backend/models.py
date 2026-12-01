from datetime import datetime
from sqlalchemy import (
    Column, String, Integer, Text, Float, Numeric, Date, DateTime, Boolean, ForeignKey, Text
)
from sqlalchemy.orm import relationship
from db import db

# -------------------------
# HOSPITAL
# -------------------------
class Hospital(db.Model):
    __tablename__ = "hospitals"

    id = Column(Integer, primary_key=True)
    name = Column(String(200), nullable=False)
    address = Column(String(300))
    city = Column(String(200))
    active = Column(Boolean, default=True)

    # Contract / QB settings (admin-only; blank until filled)
    estimate_number = Column(String(50))
    po_number = Column(String(100))
    pricing_notes = Column(Text)
    changeout_interval_days = Column(Integer, default=90)
    changeouts_per_year = Column(Integer, default=4)
    changeouts_completed = Column(Integer, default=0)
    contract_year_start = Column(Date)
    contract_year_end = Column(Date)
    contract_notes = Column(Text)

    ahus = relationship("AHU", back_populates="hospital", cascade="all, delete-orphan")


# -------------------------
# AHU
# -------------------------
class AHU(db.Model):
    __tablename__ = "ahus"
    id = Column(Integer, primary_key=True)  # QR CODE = ID
    hospital_id = Column(Integer, ForeignKey("hospitals.id"), nullable=False)
    building_id = Column(Integer, ForeignKey("buildings.id"), nullable=True)

    name = Column(String(150), nullable=False)
    location = Column(String(200))
    notes = Column(Text)
    excel_order = Column(Integer, nullable=True)

    hospital = relationship("Hospital", back_populates="ahus")
    building = relationship("Building", back_populates="ahus")
    filters = relationship("Filter", back_populates="ahu", cascade="all, delete-orphan")
    jobs = relationship("Job", back_populates="ahu", cascade="all, delete-orphan")


# -------------------------
# BUILDING
# -------------------------
class Building(db.Model):
    __tablename__ = "buildings"

    id = Column(Integer, primary_key=True)
    hospital_id = Column(Integer, ForeignKey("hospitals.id"), nullable=False)
    name = Column(String(200), nullable=False)
    floor_area = Column(String(200))
    active = Column(Boolean, default=True)

    hospital = relationship("Hospital")
    ahus = relationship("AHU", back_populates="building", cascade="all, delete-orphan")


# -------------------------
# NOTIFICATIONS
# -------------------------
class Notification(db.Model):
    __tablename__ = "notifications"

    id = Column(Integer, primary_key=True)
    hospital_id = Column(Integer, ForeignKey("hospitals.id"), nullable=True)
    ahu_id = Column(Integer, ForeignKey("ahus.id"), nullable=True)
    job_id = Column(Integer, ForeignKey("jobs.id"), nullable=True)
    technician_id = Column(Integer, ForeignKey("technicians.id"), nullable=True)

    comment_text = Column(Text)
    status = Column(String(20), default="pending")  # pending, completed
    created_at = Column(DateTime, default=datetime.utcnow)
    resolved_at = Column(DateTime, nullable=True)
    resolved_by = Column(String(150), nullable=True)

    hospital = relationship("Hospital")
    ahu = relationship("AHU")
    job = relationship("Job")
    technician = relationship("Technician")


# -------------------------
# FILTER
# -------------------------
class Filter(db.Model):
    __tablename__ = "filters"

    id = Column(Integer, primary_key=True)
    ahu_id = Column(Integer, ForeignKey("ahus.id"), nullable=False)

    phase = Column(String(50))
    part_number = Column(String(100))
    size = Column(String(50))
    quantity = Column(Integer)
    unit_price = Column(Numeric(10, 2), nullable=True)
    is_active = Column(Boolean, default=True, nullable=False)

    # Scheduling uses last_service_date (latest *replacement*).
    # Every visit is also stored on jobs/job_filters with no cap.
    frequency_days = Column(Integer, nullable=False)
    last_service_date = Column(Date)
    last_inspected_date = Column(Date)

    excel_order = Column(Integer, nullable=True)

    ahu = relationship("AHU", back_populates="filters")
    job_filters = relationship(
        "JobFilter",
        back_populates="filter",
        cascade="all, delete-orphan"
    )

# -------------------------
# TECHNICIAN
# -------------------------
class Technician(db.Model):
    __tablename__ = "technicians"

    id = Column(Integer, primary_key=True)
    name = Column(String(150), nullable=False)
    pin = Column(String(128), nullable=False)
    active = Column(Boolean, default=True)
    role = Column(String(20), default="technician", nullable=False)  # 'technician' or 'admin'

    jobs = relationship("Job", back_populates="technician", cascade="all, delete-orphan")


# -------------------------
# HOSPITAL CLIENT PORTAL
# -------------------------
class ClientUser(db.Model):
    """Read-only hospital portal login. Cannot access technician or admin routes."""

    __tablename__ = "client_users"

    id = Column(Integer, primary_key=True)
    hospital_id = Column(Integer, ForeignKey("hospitals.id"), nullable=False)
    name = Column(String(150), nullable=False)
    username = Column(String(80), nullable=False, unique=True)
    pin = Column(String(128), nullable=False)
    active = Column(Boolean, default=True)
    # director = full portal; tech = hospital staff, scan + units only
    role = Column(String(20), default="director", nullable=False)
    email = Column(String(200))

    hospital = relationship("Hospital")


class ClientInquiry(db.Model):
    """Contact-AFC messages from the hospital portal. Does not change survey data."""

    __tablename__ = "client_inquiries"

    id = Column(Integer, primary_key=True)
    hospital_id = Column(Integer, ForeignKey("hospitals.id"), nullable=False)
    client_user_id = Column(Integer, ForeignKey("client_users.id"), nullable=False)
    sender_name = Column(String(150))
    sender_email = Column(String(200))
    sender_phone = Column(String(40))
    message = Column(Text, nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow)


# -------------------------
# JOB
# -------------------------
class Job(db.Model):
    __tablename__ = "jobs"

    id = Column(Integer, primary_key=True)
    ahu_id = Column(Integer, ForeignKey("ahus.id"), nullable=False)
    tech_id = Column(Integer, ForeignKey("technicians.id"), nullable=False)

    completed_at = Column(DateTime, default=datetime.utcnow)
    overall_notes = Column(Text)
    gps_lat = Column(Float)
    gps_long = Column(Float)

    ahu = relationship("AHU", back_populates="jobs")
    technician = relationship("Technician", back_populates="jobs")
    job_filters = relationship("JobFilter", back_populates="job", cascade="all, delete-orphan")
    signature = relationship(
        "JobSignature",
        uselist=False,
        back_populates="job",
        cascade="all, delete-orphan"
    )


# -------------------------
# JOB FILTERS
# -------------------------
class JobFilter(db.Model):
    __tablename__ = "job_filters"

    id = Column(Integer, primary_key=True)
    job_id = Column(Integer, ForeignKey("jobs.id"), nullable=False)
    filter_id = Column(Integer, ForeignKey("filters.id"), nullable=False)
    is_inspected = Column(Boolean, default=False, nullable=False)
    is_completed = Column(Boolean, default=False)
    note = Column(Text)
    initial_resistance = Column(Float, nullable=True)
    final_resistance = Column(Float, nullable=True)

    job = relationship("Job", back_populates="job_filters")
    filter = relationship("Filter", back_populates="job_filters")

#added a "inspected" checbox


# -------------------------
# JOB SIGNATURE
# -------------------------
class JobSignature(db.Model):
    __tablename__ = "job_signatures"

    id = Column(Integer, primary_key=True)
    job_id = Column(Integer, ForeignKey("jobs.id"), nullable=False)
    signer_name = Column(String(150))
    signer_role = Column(String(100))
    signature_data = Column(Text, nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow)

    job = relationship("Job", back_populates="signature")


# -------------------------
# SUPERVISOR SIGNOFF
# -------------------------
class SupervisorSignoff(db.Model):
    __tablename__ = "supervisor_signoffs"

    id = Column(Integer, primary_key=True)
    hospital_id = Column(Integer, ForeignKey("hospitals.id"), nullable=False)
    date = Column(Date, nullable=False)
    supervisor_name = Column(String(150), nullable=False)
    summary = Column(Text)
    signature_data = Column(Text, nullable=False)  # base64 PNG
    job_ids = Column(Text)  # Comma-separated job IDs for simplicity
    created_at = Column(DateTime, default=datetime.utcnow)

    hospital = relationship("Hospital")
