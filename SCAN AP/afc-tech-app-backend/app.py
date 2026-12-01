from flask import Flask, jsonify, request
from db import db
from flask_cors import CORS
from dotenv import load_dotenv
import logging
import os
from sqlalchemy import text

from extensions import limiter
from routes.hospital_routes import hospital_bp
from routes.ahu_routes import ahu_bp
from routes.tech_routes import tech_bp
from routes.job_routes import job_bp
from routes.admin import admin_bp
from routes.signature import signature_bp
from routes.qbd_conductor import qbd_bp
from routes.client_routes import client_bp

load_dotenv()

logger = logging.getLogger(__name__)

_DEFAULT_CORS = (
    "https://qrscan-lyart.vercel.app,"
    "https://qrscan-8ql2.onrender.com,"
    "http://localhost:5173,"
    "http://localhost:5174,"
    "http://127.0.0.1:5173,"
    "http://127.0.0.1:5174"
)


def ensure_schema():
    """Add columns the running code expects. Safe to run on every boot."""
    statements = (
        "ALTER TABLE filters ADD COLUMN IF NOT EXISTS unit_price NUMERIC(10, 2)",
        "ALTER TABLE filters ADD COLUMN IF NOT EXISTS last_inspected_date DATE",
        """
        CREATE TABLE IF NOT EXISTS client_users (
            id SERIAL PRIMARY KEY,
            hospital_id INTEGER NOT NULL REFERENCES hospitals(id) ON DELETE CASCADE,
            name VARCHAR(150) NOT NULL,
            username VARCHAR(80) NOT NULL UNIQUE,
            pin VARCHAR(128) NOT NULL,
            active BOOLEAN DEFAULT TRUE
        )
        """,
        "CREATE INDEX IF NOT EXISTS ix_client_users_hospital_id ON client_users (hospital_id)",
        "ALTER TABLE client_users ADD COLUMN IF NOT EXISTS role VARCHAR(20) DEFAULT 'director'",
        "ALTER TABLE client_users ADD COLUMN IF NOT EXISTS email VARCHAR(200)",
        """
        CREATE TABLE IF NOT EXISTS client_inquiries (
            id SERIAL PRIMARY KEY,
            hospital_id INTEGER NOT NULL REFERENCES hospitals(id),
            client_user_id INTEGER NOT NULL REFERENCES client_users(id),
            sender_name VARCHAR(150),
            sender_email VARCHAR(200),
            sender_phone VARCHAR(40),
            message TEXT NOT NULL,
            created_at TIMESTAMP DEFAULT NOW()
        )
        """,
    )
    for sql in statements:
        try:
            db.session.execute(text(sql))
            db.session.commit()
        except Exception:
            db.session.rollback()
            logger.exception("Could not apply schema update: %s", sql)


def create_app():
    app = Flask(__name__)

    db_url = os.getenv("DATABASE_URL")
    if not db_url:
        raise RuntimeError("DATABASE_URL is not set. check .env")

    jwt_secret = os.getenv("JWT_SECRET") or os.getenv("SECRET_KEY")
    if not jwt_secret:
        raise RuntimeError("JWT_SECRET (or SECRET_KEY) must be set in .env")

    app.config["SQLALCHEMY_DATABASE_URI"] = db_url
    app.config["SQLALCHEMY_TRACK_MODIFICATIONS"] = False
    app.config["JWT_SECRET"] = jwt_secret
    app.config["JWT_EXPIRY_HOURS"] = os.getenv("JWT_EXPIRY_HOURS", "12")
    app.config["JWT_CLIENT_EXPIRY_HOURS"] = os.getenv("JWT_CLIENT_EXPIRY_HOURS", "16")
    app.config["MAX_CONTENT_LENGTH"] = 25 * 1024 * 1024  # survey workbooks

    cors_origins = [
        o.strip().rstrip("/")
        for o in os.getenv("CORS_ORIGINS", _DEFAULT_CORS).split(",")
        if o.strip()
    ]
    cors_header_list = (
        "Content-Type, Authorization, X-Requested-With, Accept, Origin"
    )
    cors_method_list = "GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD"
    CORS(
        app,
        resources={r"/api/*": {"origins": cors_origins}},
        supports_credentials=True,
        methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"],
        allow_headers=["Content-Type", "Authorization", "X-Requested-With", "Accept", "Origin"],
        expose_headers=["Content-Disposition"],
    )

    def _ensure_cors(response):
        origin = (request.headers.get("Origin") or "").strip().rstrip("/")
        if origin and origin in cors_origins:
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Access-Control-Allow-Credentials"] = "true"
            requested = request.headers.get("Access-Control-Request-Headers")
            response.headers["Access-Control-Allow-Headers"] = requested or cors_header_list
            response.headers["Access-Control-Allow-Methods"] = cors_method_list
            vary = response.headers.get("Vary", "")
            if "Origin" not in vary:
                response.headers["Vary"] = ", ".join(p for p in (vary, "Origin") if p)
        return response

    @app.before_request
    def _cors_preflight():
        if request.method != "OPTIONS":
            return None
        return _ensure_cors(app.make_default_options_response())

    limiter.init_app(app)

    @limiter.request_filter
    def _skip_unauthenticated_preflight():
        return request.method == "OPTIONS"

    db.init_app(app)
    with app.app_context():
        ensure_schema()

    app.register_blueprint(ahu_bp, url_prefix="/api")
    app.register_blueprint(job_bp, url_prefix="/api")
    app.register_blueprint(tech_bp, url_prefix="/api")
    app.register_blueprint(hospital_bp, url_prefix="/api")
    app.register_blueprint(client_bp, url_prefix="/api")
    app.register_blueprint(admin_bp, url_prefix="/api/admin")
    app.register_blueprint(signature_bp, url_prefix="/api")
    app.register_blueprint(qbd_bp, url_prefix="/api/qbd")

    @app.route("/")
    def home():
        return {"message": "AFC Technician API Running"}

    @app.route("/health")
    def health():
        return jsonify({"status": "ok"}), 200

    @app.errorhandler(413)
    def request_entity_too_large(_e):
        return _ensure_cors(jsonify({"error": "File is too large (max 25 MB)"})), 413

    @app.errorhandler(429)
    def rate_limited(_e):
        return _ensure_cors(jsonify({"error": "Too many requests. Wait a minute and try again."})), 429

    @app.errorhandler(500)
    def unhandled_500(e):
        logger.exception("Unhandled server error")
        return _ensure_cors(jsonify({"error": "Import or server error. Try again."})), 500

    @app.after_request
    def add_security_headers(response):
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        return _ensure_cors(response)

    return app


app = create_app()


if __name__ == "__main__":
    debug = os.getenv("FLASK_DEBUG", "false").lower() in ("1", "true", "yes")
    app.run(debug=debug, host=os.getenv("FLASK_HOST", "127.0.0.1"))
