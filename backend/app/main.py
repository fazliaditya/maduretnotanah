from __future__ import annotations

import base64
import csv
import hashlib
import hmac
import io
import json
import os
import re
import tempfile
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal

import jwt
import psycopg
import shapefile
from fastapi import Depends, FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import Response, StreamingResponse, JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from openpyxl import Workbook
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field
from pyproj import CRS, Transformer
from shapely.geometry import mapping, shape
from shapely.geometry.polygon import orient
from shapely.ops import transform as transform_geometry

DATABASE_URL = os.getenv("DATABASE_URL", "").strip()
DB_CONFIG = {
    "host": os.getenv("DB_HOST", "db"),
    "port": int(os.getenv("DB_PORT", "5432")),
    "dbname": os.getenv("DB_NAME", os.getenv("POSTGRES_DB", "terraloka")),
    "user": os.getenv("DB_USER", os.getenv("POSTGRES_USER", "terraloka")),
    "password": os.getenv("DB_PASSWORD", os.getenv("POSTGRES_PASSWORD", "GantiPasswordDatabase123")),
}
JWT_SECRET = os.getenv("JWT_SECRET", "development-only-change-this-secret")
JWT_EXPIRE_MINUTES = int(os.getenv("JWT_EXPIRE_MINUTES", "720"))
INITIAL_DATA_ZIP = Path(__file__).resolve().parent.parent / "data" / "initial_layers.zip"
NEW_DATA_ZIP = Path(__file__).resolve().parent.parent / "data" / "new_layers.zip"
MAX_UPLOAD_BYTES = 60 * 1024 * 1024

app = FastAPI(
    title="Terraloka WebGIS Persil Tanah",
    description="API pengelolaan data persil tanah berbasis PostgreSQL/PostGIS.",
    version="2.0.0",
)
security = HTTPBearer(auto_error=False)


class LoginPayload(BaseModel):
    email: str
    password: str


class RegisterPayload(BaseModel):
    """Akun mandiri hanya boleh menggunakan dua peran dengan izin terendah."""
    name: str = Field(min_length=2, max_length=120)
    email: str = Field(min_length=5, max_length=190)
    password: str = Field(min_length=8, max_length=128)
    role: str = Field(pattern="^(user|guest)$")


class UserCreatePayload(BaseModel):
    name: str = Field(min_length=2, max_length=120)
    email: str = Field(min_length=5, max_length=190)
    password: str = Field(min_length=8, max_length=128)
    role: str = Field(pattern="^(admin|user|guest)$")


def db_connect(row_factory=dict_row):
    if DATABASE_URL:
        return psycopg.connect(DATABASE_URL, row_factory=row_factory, connect_timeout=10, prepare_threshold=None)
    if os.getenv("VERCEL"):
        raise HTTPException(status_code=503, detail="DATABASE_URL belum diatur di Vercel.")
    return psycopg.connect(**DB_CONFIG, row_factory=row_factory, connect_timeout=10)


def password_hash(password: str, salt: bytes | None = None) -> str:
    salt = salt or os.urandom(16)
    iterations = 240_000
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
    return "pbkdf2_sha256${}${}${}".format(
        iterations,
        base64.urlsafe_b64encode(salt).decode("ascii"),
        base64.urlsafe_b64encode(digest).decode("ascii"),
    )


def verify_password(password: str, stored: str) -> bool:
    try:
        algorithm, iterations, salt_text, digest_text = stored.split("$", 3)
        if algorithm != "pbkdf2_sha256":
            return False
        salt = base64.urlsafe_b64decode(salt_text.encode("ascii"))
        expected = base64.urlsafe_b64decode(digest_text.encode("ascii"))
        actual = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, int(iterations))
        return hmac.compare_digest(actual, expected)
    except Exception:
        return False


def create_token(user: dict[str, Any]) -> str:
    now = int(time.time())
    payload = {
        "sub": str(user["id"]),
        "email": user["email"],
        "role": user["role"],
        "iat": now,
        "exp": now + JWT_EXPIRE_MINUTES * 60,
    }
    return jwt.encode(payload, JWT_SECRET, algorithm="HS256")


def safe_value(value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, (str, int, float, bool)):
        if isinstance(value, float) and (value != value or value in (float("inf"), float("-inf"))):
            return None
        return value
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return str(value)


def safe_properties(properties: dict[str, Any]) -> dict[str, Any]:
    return {str(key): safe_value(value) for key, value in properties.items()}


def to_2d(geometry):
    return transform_geometry(lambda x, y, z=None: (x, y), geometry)


def normalize_geometry(geometry, transformer: Transformer | None = None):
    if geometry is None or geometry.is_empty:
        return None
    geometry = to_2d(geometry)
    if transformer is not None:
        geometry = transform_geometry(transformer.transform, geometry)
    if geometry.is_empty:
        return None
    if not geometry.is_valid:
        geometry = geometry.buffer(0)
    if geometry.is_empty:
        return None
    return geometry


def find_sibling(path: Path, extension: str) -> Path | None:
    extension = extension.lower()
    for candidate in path.parent.iterdir():
        if candidate.stem.lower() == path.stem.lower() and candidate.suffix.lower() == extension:
            return candidate
    return None


def read_shapefile(shp_path: Path) -> list[tuple[dict[str, Any], Any]]:
    try:
        reader = shapefile.Reader(str(shp_path), encoding="utf-8")
    except UnicodeDecodeError:
        reader = shapefile.Reader(str(shp_path), encoding="latin1")
    field_names = [field[0] for field in reader.fields[1:]]
    prj_path = find_sibling(shp_path, ".prj")
    transformer = None
    if prj_path and prj_path.exists():
        try:
            source_crs = CRS.from_wkt(prj_path.read_text(encoding="utf-8", errors="ignore"))
            if not source_crs.equals(CRS.from_epsg(4326)):
                transformer = Transformer.from_crs(source_crs, CRS.from_epsg(4326), always_xy=True)
        except Exception as exc:
            raise ValueError(f"Sistem koordinat pada {prj_path.name} tidak dapat dibaca: {exc}") from exc
    output: list[tuple[dict[str, Any], Any]] = []
    for shape_record in reader.iterShapeRecords():
        if shape_record.shape.shapeType == shapefile.NULL:
            continue
        geometry = normalize_geometry(shape(shape_record.shape.__geo_interface__), transformer)
        if geometry is None:
            continue
        properties = safe_properties(dict(zip(field_names, list(shape_record.record))))
        output.append((properties, geometry))
    reader.close()
    return output


def safe_extract_zip(archive_bytes: bytes, destination: Path) -> None:
    with zipfile.ZipFile(io.BytesIO(archive_bytes)) as archive:
        total_size = sum(item.file_size for item in archive.infolist())
        if total_size > 150 * 1024 * 1024:
            raise ValueError("Ukuran hasil ekstraksi ZIP melebihi batas 150 MB.")
        for item in archive.infolist():
            member = Path(item.filename)
            if member.is_absolute() or ".." in member.parts:
                raise ValueError("Arsip ZIP berisi jalur file yang tidak aman.")
            target = (destination / member).resolve()
            if destination.resolve() not in target.parents and target != destination.resolve():
                raise ValueError("Arsip ZIP berisi jalur file yang tidak aman.")
        archive.extractall(destination)


def read_geojson_bytes(content: bytes) -> list[tuple[dict[str, Any], Any]]:
    try:
        document = json.loads(content.decode("utf-8-sig"))
    except Exception as exc:
        raise ValueError(f"GeoJSON tidak dapat dibaca: {exc}") from exc
    kind = document.get("type")
    if kind == "FeatureCollection":
        source_features = document.get("features", [])
    elif kind == "Feature":
        source_features = [document]
    else:
        source_features = [{"type": "Feature", "properties": {}, "geometry": document}]
    output = []
    for item in source_features:
        geometry_json = item.get("geometry")
        if not geometry_json:
            continue
        geometry = normalize_geometry(shape(geometry_json))
        if geometry is None:
            continue
        properties = safe_properties(item.get("properties") or {})
        output.append((properties, geometry))
    if not output:
        raise ValueError("GeoJSON tidak memiliki geometri yang dapat diimpor.")
    return output


def import_file_content(filename: str, content: bytes) -> tuple[list[tuple[dict[str, Any], Any]], str]:
    suffix = Path(filename).suffix.lower()
    if suffix in {".geojson", ".json"}:
        return read_geojson_bytes(content), "GeoJSON"
    if suffix == ".zip":
        with tempfile.TemporaryDirectory(prefix="terraloka_upload_") as temp_dir:
            folder = Path(temp_dir)
            safe_extract_zip(content, folder)
            shp_files = list(folder.rglob("*.shp")) + list(folder.rglob("*.SHP"))
            unique_shp = list({path.resolve(): path for path in shp_files}.values())
            if not unique_shp:
                raise ValueError("File ZIP tidak berisi Shapefile (.shp). Pastikan .shp, .shx, .dbf, dan .prj berada dalam ZIP yang sama.")
            if len(unique_shp) > 1:
                raise ValueError("ZIP berisi lebih dari satu Shapefile. Pisahkan menjadi satu ZIP untuk setiap layer.")
            return read_shapefile(unique_shp[0]), "Shapefile"
    raise ValueError("Format tidak didukung. Gunakan ZIP Shapefile atau GeoJSON (.geojson/.json).")


def insert_layer(conn, name: str, source_name: str, features: list[tuple[dict[str, Any], Any]], created_by: int | None):
    if not features:
        raise ValueError("Tidak ada fitur dengan geometri yang valid untuk disimpan.")
    geometry_type = features[0][1].geom_type
    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO layers (name, source_name, geometry_type, feature_count, created_by) VALUES (%s, %s, %s, 0, %s) RETURNING id",
            (name, source_name, geometry_type, created_by),
        )
        layer_id = cur.fetchone()["id"]
    insert_sql = """
        INSERT INTO features (layer_id, properties, geom)
        VALUES (%s, %s, ST_Force2D(ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326)))
    """
    rows = [
        (layer_id, Jsonb(properties), json.dumps(mapping(geometry), ensure_ascii=False))
        for properties, geometry in features
    ]
    with conn.cursor() as cur:
        cur.executemany(insert_sql, rows)
        cur.execute("UPDATE layers SET feature_count = %s WHERE id = %s", (len(rows), layer_id))
    return layer_id


def init_database() -> None:
    with db_connect() as conn:
        with conn.cursor() as cur:
            # Pemeriksaan ekstensi saja. Pembuatan ekstensi dilakukan oleh pemilik DB.
            cur.execute("SELECT 1 FROM pg_extension WHERE extname = 'postgis'")
            if not cur.fetchone():
                raise RuntimeError("PostGIS belum diaktifkan. Jalankan CREATE EXTENSION IF NOT EXISTS postgis di database PostgreSQL yang mendukung PostGIS.")
            cur.execute("""
                CREATE TABLE IF NOT EXISTS users (
                    id BIGSERIAL PRIMARY KEY,
                    name TEXT NOT NULL,
                    email TEXT NOT NULL UNIQUE,
                    password_hash TEXT NOT NULL,
                    role TEXT NOT NULL CHECK (role IN ('superadmin', 'admin', 'user', 'guest')),
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                )
            """)
            cur.execute("""
                CREATE TABLE IF NOT EXISTS layers (
                    id BIGSERIAL PRIMARY KEY,
                    name TEXT NOT NULL,
                    source_name TEXT NOT NULL,
                    geometry_type TEXT NOT NULL DEFAULT 'Geometry',
                    feature_count INTEGER NOT NULL DEFAULT 0,
                    created_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                )
            """)
            cur.execute("""
                CREATE TABLE IF NOT EXISTS features (
                    id BIGSERIAL PRIMARY KEY,
                    layer_id BIGINT NOT NULL REFERENCES layers(id) ON DELETE CASCADE,
                    properties JSONB NOT NULL DEFAULT '{}'::jsonb,
                    geom geometry(Geometry, 4326) NOT NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                )
            """)
            cur.execute("CREATE INDEX IF NOT EXISTS idx_features_layer_id ON features(layer_id)")
            cur.execute("CREATE INDEX IF NOT EXISTS idx_features_geom ON features USING GIST(geom)")
            cur.execute("CREATE INDEX IF NOT EXISTS idx_features_properties ON features USING GIN(properties)")


def seed_users() -> None:
    accounts = [
        ("Superadmin Terraloka", os.getenv("SUPERADMIN_EMAIL", "superadmin@webgis.local"), os.getenv("SUPERADMIN_PASSWORD", "GantiSuperAdmin123!"), "superadmin"),
        ("Administrator", os.getenv("ADMIN_EMAIL", "admin@webgis.local"), os.getenv("ADMIN_PASSWORD", "GantiAdmin123!"), "admin"),
        ("Pengguna", os.getenv("USER_EMAIL", "user@webgis.local"), os.getenv("USER_PASSWORD", "GantiUser123!"), "user"),
        ("Tamu", os.getenv("GUEST_EMAIL", "guest@webgis.local"), os.getenv("GUEST_PASSWORD", "GantiGuest123!"), "guest"),
    ]
    with db_connect() as conn:
        with conn.cursor() as cur:
            for name, email, password, role in accounts:
                cur.execute(
                    "INSERT INTO users (name, email, password_hash, role) VALUES (%s, %s, %s, %s) ON CONFLICT (email) DO NOTHING",
                    (name, email.lower().strip(), password_hash(password), role),
                )


def seed_initial_layers() -> None:
    if not INITIAL_DATA_ZIP.exists():
        return
    with tempfile.TemporaryDirectory(prefix="terraloka_seed_") as temp_dir:
        folder = Path(temp_dir)
        safe_extract_zip(INITIAL_DATA_ZIP.read_bytes(), folder)
        shp_files = list(folder.rglob("*.shp"))
        order = {
            "data persil hak milik desa maduretno": 0,
            "penggunaan lahan desa maduretno": 1,
            "batas administrasi desa maduretno": 2,
        }
        shp_files.sort(key=lambda path: order.get(path.stem.lower(), 99))
        display_names = {
            "Data Persil Hak Milik Desa Maduretno": "Persil Hak Milik — Desa Maduretno",
            "Penggunaan Lahan Desa Maduretno": "Penggunaan Lahan — Desa Maduretno",
            "Batas Administrasi Desa Maduretno": "Batas Administrasi — Desa Maduretno",
        }
        with db_connect() as conn:
            for shp_path in shp_files:
                source_name = shp_path.stem
                with conn.cursor() as cur:
                    cur.execute("SELECT id FROM layers WHERE source_name = %s", (source_name,))
                    if cur.fetchone():
                        continue
                features = read_shapefile(shp_path)
                display_name = display_names.get(source_name, source_name)
                insert_layer(conn, display_name, source_name, features, None)


def seed_new_layers() -> None:
    """Impor tiga layer unggahan DATA BARU ke database lama tanpa menghapus data.

    Disematkan dalam image Docker sehingga hasil replace + build tetap punya data.
    Startup berikutnya tidak menduplikasi layer dengan source_name yang sama.
    """
    if not NEW_DATA_ZIP.exists():
        return
    names = {
        "TOPONIM": "Toponimi — Desa Maduretno",
        "JALAN": "Jaringan Jalan — Desa Maduretno",
        "ZONA_NILAI_TANAH": "Zona Nilai Tanah — Desa Maduretno",
    }
    with tempfile.TemporaryDirectory(prefix="terraloka_new_data_") as folder_name:
        folder = Path(folder_name)
        safe_extract_zip(NEW_DATA_ZIP.read_bytes(), folder)
        for source_name, display_name in names.items():
            matches = [p for p in folder.rglob("*.shp") if p.stem.upper() == source_name]
            if not matches:
                raise RuntimeError(f"DATA BARU tidak memiliki Shapefile: {source_name}")
            with db_connect() as conn:
                with conn.cursor() as cur:
                    cur.execute("SELECT 1 FROM layers WHERE LOWER(source_name)=LOWER(%s)", (source_name,))
                    if cur.fetchone():
                        continue
                features = read_shapefile(matches[0])
                insert_layer(conn, display_name, source_name, features, None)


def wait_for_database() -> None:
    last_error = None
    for _ in range(30):
        try:
            with db_connect() as conn:
                with conn.cursor() as cur:
                    cur.execute("SELECT 1")
            return
        except Exception as exc:
            last_error = exc
            time.sleep(2)
    raise RuntimeError(f"PostgreSQL belum siap: {last_error}")


@app.on_event("startup")
def startup_event():
    # Pada Vercel, setiap cold start harus cepat dan TIDAK boleh melakukan
    # migrasi maupun mengimpor ribuan persil ke database.
    if os.getenv("VERCEL") or os.getenv("TERRALOKA_SKIP_STARTUP_SETUP") == "1":
        return
    wait_for_database()
    init_database()
    seed_users()
    seed_initial_layers()
    seed_new_layers()


@app.exception_handler(psycopg.Error)
async def database_error(request, exc):
    import logging
    logging.getLogger("terraloka").error("Database error: %s SQLSTATE=%s", type(exc).__name__, exc.sqlstate)
    if isinstance(exc, psycopg.errors.UndefinedTable):
        detail = "Tabel database belum siap. Buka /setup.html dan jalankan setup."
    elif isinstance(exc, psycopg.OperationalError):
        detail = "Koneksi PostgreSQL gagal. Periksa DATABASE_URL, password Neon dan SSL."
    else:
        detail = "Operasi database gagal. Periksa Runtime Logs Vercel (SQLSTATE)."
    return JSONResponse(status_code=503, content={"detail": detail})


@app.get("/api/health")
def health():
    if not DATABASE_URL and os.getenv("VERCEL"):
        raise HTTPException(status_code=503, detail="DATABASE_URL belum diatur.")
    with db_connect() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname='postgis') AS enabled")
            enabled = cur.fetchone()["enabled"]
            if not enabled:
                raise HTTPException(status_code=503, detail="PostGIS belum aktif di database yang terhubung.")
            cur.execute("SELECT PostGIS_Full_Version() AS version")
            version = cur.fetchone()["version"]
            cur.execute("SELECT to_regclass('public.users') IS NOT NULL AND to_regclass('public.layers') IS NOT NULL AND to_regclass('public.features') IS NOT NULL AS ready")
            ready = cur.fetchone()["ready"]
    return {"status": "ok" if ready else "setup_required", "database": "connected", "postgis": version, "schema_ready": ready}


@app.get("/api/public/stats")
def public_stats():
    with db_connect() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT COUNT(*) AS layer_count, COALESCE(SUM(feature_count), 0) AS feature_count FROM layers")
            row = cur.fetchone()
    return row


@app.post("/api/auth/login")
def login(payload: LoginPayload):
    with db_connect() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT id, name, email, password_hash, role FROM users WHERE LOWER(email) = LOWER(%s)", (payload.email.strip(),))
            user = cur.fetchone()
    if not user or not verify_password(payload.password, user["password_hash"]):
        raise HTTPException(status_code=401, detail="Email atau kata sandi tidak sesuai.")
    public_user = {"id": user["id"], "name": user["name"], "email": user["email"], "role": user["role"]}
    return {"access_token": create_token(public_user), "token_type": "bearer", "user": public_user}


@app.post("/api/auth/register", status_code=201)
def register(payload: RegisterPayload):
    """Pendaftaran publik: peran Pengguna/Tamu saja, divalidasi ulang di server."""
    name = payload.name.strip()
    email = payload.email.strip().lower()
    if len(name) < 2:
        raise HTTPException(status_code=422, detail="Nama minimal 2 karakter.")
    if not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", email):
        raise HTTPException(status_code=422, detail="Masukkan alamat email yang valid.")
    if payload.role not in {"user", "guest"}:
        raise HTTPException(status_code=403, detail="Pendaftaran mandiri hanya untuk Pengguna atau Tamu.")
    with db_connect() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """INSERT INTO users (name, email, password_hash, role)
                   VALUES (%s, %s, %s, %s)
                   ON CONFLICT (email) DO NOTHING
                   RETURNING id, name, email, role""",
                (name, email, password_hash(payload.password), payload.role),
            )
            user = cur.fetchone()
    if not user:
        raise HTTPException(status_code=409, detail="Email sudah terdaftar. Silakan masuk.")
    return {"access_token": create_token(user), "token_type": "bearer", "user": user}


def current_user(credentials: HTTPAuthorizationCredentials | None = Depends(security)):
    if credentials is None:
        raise HTTPException(status_code=401, detail="Silakan masuk terlebih dahulu.")
    try:
        payload = jwt.decode(credentials.credentials, JWT_SECRET, algorithms=["HS256"])
        user_id = int(payload.get("sub", 0))
    except Exception:
        raise HTTPException(status_code=401, detail="Sesi masuk tidak valid atau sudah berakhir.")
    with db_connect() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT id, name, email, role FROM users WHERE id = %s", (user_id,))
            user = cur.fetchone()
    if not user:
        raise HTTPException(status_code=401, detail="Akun tidak ditemukan.")
    return user


def allow_roles(*roles: str):
    def checker(user=Depends(current_user)):
        if user["role"] not in roles:
            raise HTTPException(status_code=403, detail="Peran akun tidak memiliki izin untuk tindakan ini.")
        return user
    return checker


@app.get("/api/auth/me")
def me(user=Depends(current_user)):
    return user


@app.get("/api/layers")
def list_layers(user=Depends(current_user)):
    with db_connect() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT id, name, source_name, geometry_type, feature_count, created_at FROM layers ORDER BY id")
            return cur.fetchall()


@app.get("/api/stats")
def stats(user=Depends(current_user)):
    with db_connect() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT COUNT(*) AS layer_count, COALESCE(SUM(feature_count),0) AS feature_count FROM layers")
            totals = cur.fetchone()
            cur.execute("SELECT name, feature_count FROM layers ORDER BY id")
            totals["layers"] = cur.fetchall()
    return totals


GUEST_PUBLIC_FIELDS = {
    "DESA", "KEC", "PENGGUNAAN", "JENIS", "NAMOBJ",
    "WADMKC", "WADMKD", "WADMKK", "WADMPR", "TIPADM",
    "LUASWH", "SHAPE_AREA", "SHAPE_LENG",
    "TOPONIM", "KLS", "JNS", "KEG", "FUNGSI_JAL", "NAMA_JALAN", "ZNT",
}


def guest_safe_properties(properties: dict[str, Any] | None) -> dict[str, Any]:
    """Batasi atribut yang dapat dibaca akun tamu; identitas persil tetap privat."""
    source = properties or {}
    return {
        key: value for key, value in source.items()
        if str(key).upper() in GUEST_PUBLIC_FIELDS
    }


@app.get("/api/layers/{layer_id}/features")
def layer_features(
    layer_id: int,
    bbox: str | None = Query(default=None, description="minLon,minLat,maxLon,maxLat"),
    limit: int = Query(default=6000, ge=1, le=10000),
    user=Depends(current_user),
):
    params: list[Any] = [layer_id]
    where = "f.layer_id = %s"
    if bbox:
        try:
            west, south, east, north = [float(value) for value in bbox.split(",")]
            if west > east or south > north:
                raise ValueError("Urutan bbox tidak valid")
        except Exception:
            raise HTTPException(status_code=400, detail="Parameter bbox harus minLon,minLat,maxLon,maxLat.")
        where += " AND ST_Intersects(f.geom, ST_MakeEnvelope(%s, %s, %s, %s, 4326))"
        params.extend([west, south, east, north])
    params.append(limit)
    with db_connect() as conn:
        with conn.cursor() as cur:
            cur.execute(
                f"""SELECT f.id, f.properties, ST_AsGeoJSON(f.geom, 6) AS geometry,
                           CASE WHEN GeometryType(f.geom) IN ('POLYGON','MULTIPOLYGON')
                                THEN ST_Area(f.geom::geography) ELSE 0 END AS area_m2
                    FROM features f WHERE {where} ORDER BY f.id LIMIT %s""",
                params,
            )
            rows = cur.fetchall()
    features = []
    for row in rows:
        raw_properties = row["properties"] or {}
        if user["role"] == "guest":
            raw_properties = guest_safe_properties(raw_properties)
        features.append({
            "type": "Feature",
            "id": row["id"],
            "properties": {"id": row["id"], "_area_m2": float(row["area_m2"] or 0), **raw_properties},
            "geometry": json.loads(row["geometry"]) if row["geometry"] else None,
        })
    return {"type": "FeatureCollection", "features": features}


@app.get("/api/layers/{layer_id}/table")
def layer_table(
    layer_id: int,
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    search: str | None = None,
    user=Depends(allow_roles("superadmin", "admin", "user")),
):
    where = "layer_id = %s"
    params: list[Any] = [layer_id]
    if search:
        where += " AND properties::text ILIKE %s"
        params.append(f"%{search}%")
    with db_connect() as conn:
        with conn.cursor() as cur:
            cur.execute(f"SELECT COUNT(*) AS total FROM features WHERE {where}", params)
            total = cur.fetchone()["total"]
            cur.execute(
                f"SELECT id, properties FROM features WHERE {where} ORDER BY id LIMIT %s OFFSET %s",
                params + [limit, offset],
            )
            rows = cur.fetchall()
    records = [{"id": row["id"], **(row["properties"] or {})} for row in rows]
    columns = ["id"]
    for record in records:
        for key in record:
            if key not in columns:
                columns.append(key)
    return {"total": total, "limit": limit, "offset": offset, "columns": columns, "records": records}


@app.get("/api/search")
def search_features(
    q: str = Query(min_length=1, max_length=120),
    user=Depends(allow_roles("superadmin", "admin", "user")),
):
    term = f"%{q.strip()}%"
    with db_connect() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT f.id, f.layer_id, l.name AS layer_name, f.properties,
                       ST_AsGeoJSON(ST_PointOnSurface(f.geom), 6) AS geometry
                FROM features f JOIN layers l ON l.id = f.layer_id
                WHERE f.properties::text ILIKE %s OR l.name ILIKE %s
                ORDER BY f.id LIMIT 30
                """,
                (term, term),
            )
            rows = cur.fetchall()
    return {
        "results": [
            {"id": row["id"], "layer_id": row["layer_id"], "layer_name": row["layer_name"],
             "properties": row["properties"], "geometry": json.loads(row["geometry"]) if row["geometry"] else None}
            for row in rows
        ]
    }


@app.post("/api/layers/upload")
async def upload_layer(
    file: UploadFile = File(...),
    layer_name: str = Form(default=""),
    user=Depends(allow_roles("superadmin", "admin")),
):
    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="File kosong.")
    if len(content) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Ukuran file maksimal 60 MB.")
    try:
        features, source_type = import_file_content(file.filename or "upload", content)
        final_name = (layer_name or Path(file.filename or "Layer baru").stem).strip()[:160]
        if not final_name:
            final_name = "Layer baru"
        with db_connect() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT 1 FROM layers WHERE LOWER(name) = LOWER(%s)", (final_name,))
                if cur.fetchone():
                    final_name = f"{final_name} ({datetime.now().strftime('%Y%m%d-%H%M%S')})"
            layer_id = insert_layer(conn, final_name, file.filename or source_type, features, user["id"])
        return {"message": f"Layer {final_name} berhasil diimpor.", "id": layer_id, "feature_count": len(features), "source_type": source_type}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Impor gagal: {exc}")


def get_export_rows(layer_id: int):
    with db_connect() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT id, properties, ST_AsGeoJSON(geom, 8) AS geometry FROM features WHERE layer_id = %s ORDER BY id", (layer_id,))
            rows = cur.fetchall()
            cur.execute("SELECT name FROM layers WHERE id = %s", (layer_id,))
            layer = cur.fetchone()
    if not layer:
        raise HTTPException(status_code=404, detail="Layer tidak ditemukan.")
    return layer["name"], rows


def safe_filename(name: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]+", "_", name).strip("_")
    return cleaned or "layer"


def export_shapefile(layer_name: str, rows: list[dict[str, Any]]) -> bytes:
    if not rows:
        raise HTTPException(status_code=404, detail="Layer tidak memiliki fitur.")
    geometries = [shape(json.loads(row["geometry"])) for row in rows if row["geometry"]]
    if not geometries:
        raise HTTPException(status_code=400, detail="Layer tidak memiliki geometri.")
    first_type = geometries[0].geom_type
    if "Polygon" in first_type:
        shape_type = shapefile.POLYGON
    elif "LineString" in first_type or "LinearRing" in first_type:
        shape_type = shapefile.POLYLINE
    elif "Point" in first_type:
        shape_type = shapefile.POINT
    else:
        raise HTTPException(status_code=400, detail=f"Ekspor Shapefile belum mendukung geometri {first_type}.")
    properties = [row["properties"] or {} for row in rows]
    keys: list[str] = []
    for item in properties:
        for key in item:
            if key not in keys:
                keys.append(key)
    field_names = []
    used = {"FEATURE_ID"}
    for key in keys:
        candidate = re.sub(r"[^A-Za-z0-9_]", "_", str(key))[:10] or "FIELD"
        original = candidate
        counter = 1
        while candidate.upper() in used:
            suffix = str(counter)
            candidate = original[: 10 - len(suffix)] + suffix
            counter += 1
        used.add(candidate.upper())
        field_names.append(candidate)
    with tempfile.TemporaryDirectory(prefix="terraloka_export_") as temp_dir:
        base = Path(temp_dir) / safe_filename(layer_name)
        writer = shapefile.Writer(str(base), shapeType=shape_type, encoding="utf-8")
        writer.autoBalance = 1
        writer.field("FEATURE_ID", "N", size=18, decimal=0)
        for field_name in field_names:
            writer.field(field_name, "C", size=254)
        for row, geometry in zip(rows, geometries):
            writer.shape(mapping(geometry))
            props = row["properties"] or {}
            writer.record(int(row["id"]), *[str(props.get(key, "") if props.get(key) is not None else "")[:254] for key in keys])
        writer.close()
        (Path(temp_dir) / (base.name + ".prj")).write_text(CRS.from_epsg(4326).to_wkt(), encoding="utf-8")
        archive_buffer = io.BytesIO()
        with zipfile.ZipFile(archive_buffer, "w", zipfile.ZIP_DEFLATED) as archive:
            for file_path in Path(temp_dir).iterdir():
                if file_path.is_file():
                    archive.write(file_path, arcname=f"{safe_filename(layer_name)}/{file_path.name}")
        return archive_buffer.getvalue()


@app.get("/api/layers/{layer_id}/export")
def export_layer(
    layer_id: int,
    format: str = Query(default="geojson", pattern="^(geojson|csv|xlsx|shp)$"),
    download_name: str = Query(default="", max_length=100),
    user=Depends(allow_roles("superadmin", "admin", "user")),
):
    layer_name, rows = get_export_rows(layer_id)
    # Nama unduhan tidak mengganti nama layer di database.
    filename = safe_filename(download_name.strip() or layer_name)[:100]
    if format == "geojson":
        document = {
            "type": "FeatureCollection",
            "name": download_name.strip() or layer_name,
            "features": [
                {"type": "Feature", "id": row["id"], "properties": row["properties"] or {},
                 "geometry": json.loads(row["geometry"]) if row["geometry"] else None}
                for row in rows
            ],
        }
        payload = json.dumps(document, ensure_ascii=False).encode("utf-8")
        return Response(payload, media_type="application/geo+json", headers={"Content-Disposition": f'attachment; filename="{filename}.geojson"'})
    keys: list[str] = []
    for row in rows:
        for key in (row["properties"] or {}):
            if key not in keys:
                keys.append(key)
    headers = ["id", *keys]
    if format == "csv":
        buffer = io.StringIO()
        writer = csv.DictWriter(buffer, fieldnames=headers, extrasaction="ignore")
        writer.writeheader()
        for row in rows:
            writer.writerow({"id": row["id"], **(row["properties"] or {})})
        return Response(buffer.getvalue().encode("utf-8-sig"), media_type="text/csv; charset=utf-8", headers={"Content-Disposition": f'attachment; filename="{filename}.csv"'})
    if format == "xlsx":
        workbook = Workbook()
        sheet = workbook.active
        sheet.title = "Atribut"
        sheet.append(headers)
        for row in rows:
            props = row["properties"] or {}
            sheet.append([row["id"], *[safe_value(props.get(key)) for key in keys]])
        sheet.freeze_panes = "A2"
        sheet.auto_filter.ref = sheet.dimensions
        for column in sheet.columns:
            max_length = min(max(len(str(cell.value or "")) for cell in column) + 2, 32)
            sheet.column_dimensions[column[0].column_letter].width = max(12, max_length)
        output = io.BytesIO()
        workbook.save(output)
        return Response(output.getvalue(), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", headers={"Content-Disposition": f'attachment; filename="{filename}.xlsx"'})
    if format == "shp":
        payload = export_shapefile(filename, rows)
        return Response(payload, media_type="application/zip", headers={"Content-Disposition": f'attachment; filename="{filename}_shapefile.zip"'})
    raise HTTPException(status_code=400, detail="Format ekspor tidak dikenal.")


class SpatialAnalysisExportPayload(BaseModel):
    """Ekspor hasil analisis terpilih tanpa mengubah layer pada database."""
    type: Literal["FeatureCollection"]
    features: list[dict[str, Any]] = Field(min_length=1, max_length=5000)


@app.post("/api/spatial/export")
def export_spatial_analysis(
    payload: SpatialAnalysisExportPayload,
    format: Literal["geojson", "shp", "csv", "xlsx"] = Query(default="geojson"),
    download_name: str = Query(default="", max_length=100),
    user=Depends(allow_roles("superadmin", "admin", "user")),
):
    """Konversi hasil analisis. Autentikasi wajib; tidak melakukan write ke PostGIS."""
    filename=safe_filename(download_name or "hasil_analisis")[:90]
    rows=[]
    for index,feature in enumerate(payload.features,start=1):
        if not isinstance(feature,dict) or feature.get("type")!="Feature":
            raise HTTPException(status_code=422,detail=f"Fitur {index} tidak valid.")
        raw_geom=feature.get("geometry")
        if not isinstance(raw_geom,dict):
            raise HTTPException(status_code=422,detail=f"Fitur {index} tidak memiliki geometri.")
        try:
            geom=shape(raw_geom)
            if geom.is_empty or not geom.is_valid or geom.geom_type not in ("Polygon","MultiPolygon"):
                raise ValueError("Geometri hasil analisis harus poligon yang valid.")
            minx,miny,maxx,maxy=geom.bounds
            if not(-180<=minx<=maxx<=180 and -90<=miny<=maxy<=90):
                raise ValueError("Koordinat bukan WGS 84.")
        except (ValueError,KeyError,TypeError,IndexError) as exc:
            raise HTTPException(status_code=422,detail=f"Fitur {index}: {exc}") from exc
        properties=feature.get("properties") or {}
        if not isinstance(properties,dict) or len(properties)>150:
            raise HTTPException(status_code=422,detail=f"Atribut fitur {index} tidak valid.")
        rows.append({"id":index,"properties":safe_properties(properties),
                     "geometry":json.dumps(mapping(geom),ensure_ascii=False)})
    if format=="geojson":
        geojson={"type":"FeatureCollection","name":filename,"features":[
            {"type":"Feature","id":feature["id"],"properties":feature["properties"],
             "geometry":json.loads(feature["geometry"])} for feature in rows]}
        return Response(json.dumps(geojson,ensure_ascii=False).encode("utf-8"),
            media_type="application/geo+json",headers={"Content-Disposition":f'attachment; filename="{filename}.geojson"'})
    if format=="shp":
        shp=export_shapefile(filename,rows)
        return Response(shp,media_type="application/zip",
            headers={"Content-Disposition":f'attachment; filename="{filename}_shapefile.zip"'})
    columns=[]
    for row in rows:
        for key in row["properties"]:
            if key not in columns: columns.append(key)
    # Batasi formula injection saat dibuka di Excel/LibreOffice.
    def safe_cell(value):
        value=safe_value(value)
        return "'"+value if isinstance(value,str) and value.lstrip().startswith(("=","+","-","@")) else value
    if format=="csv":
        buffer=io.StringIO()
        writer=csv.writer(buffer)
        writer.writerow(["id",*columns])
        for row in rows:
            writer.writerow([row["id"],*[safe_cell(row["properties"].get(k)) for k in columns]])
        return Response(buffer.getvalue().encode("utf-8-sig"),media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition":f'attachment; filename="{filename}.csv"'})
    workbook=Workbook()
    sheet=workbook.active
    sheet.title="Hasil analisis"
    sheet.append(["id",*columns])
    for row in rows:
        sheet.append([row["id"],*[safe_cell(row["properties"].get(k)) for k in columns]])
    sheet.freeze_panes="A2"
    sheet.auto_filter.ref=sheet.dimensions
    for column in sheet.columns:
        letter=column[0].column_letter
        width=min(38,max(13,max(len(str(cell.value or "")) for cell in column)+2))
        sheet.column_dimensions[letter].width=width
    output=io.BytesIO();workbook.save(output)
    return Response(output.getvalue(),media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition":f'attachment; filename="{filename}.xlsx"'})


class DigitizationExportPayload(BaseModel):
    """GeoJSON FeatureCollection hasil digitasi yang dikirim untuk konversi SHP.

    Tidak disimpan di basis data. Setiap geometri dipisah karena Shapefile
    hanya mendukung satu tipe geometri per berkas .shp.
    """
    type: Literal["FeatureCollection"]
    features: list[dict[str, Any]] = Field(min_length=1, max_length=1000)


@app.post("/api/digitasi/export")
def export_digitization(
    payload: DigitizationExportPayload,
    format: Literal["shp"] = Query(default="shp"),
    user=Depends(allow_roles("superadmin", "admin", "user")),
):
    """Konversi digitasi tanpa menyentuh tabel PostGIS dan layer dasar."""
    folders = {
        "Point": ("titik", shapefile.POINT),
        "LineString": ("garis", shapefile.POLYLINE),
        "Polygon": ("poligon", shapefile.POLYGON),
    }
    groups: dict[str, list[tuple[int, Any, dict[str, Any]]]] = {key: [] for key in folders}
    for index, feature in enumerate(payload.features, start=1):
        if not isinstance(feature, dict) or feature.get("type") != "Feature":
            raise HTTPException(status_code=422, detail=f"Fitur ke-{index}: bukan GeoJSON Feature.")
        obj = feature.get("geometry")
        if not isinstance(obj, dict) or obj.get("type") not in folders:
            raise HTTPException(status_code=422, detail=f"Fitur ke-{index}: hanya Point, LineString, dan Polygon yang didukung.")
        try:
            geometry = shape(obj)
        except (ValueError, TypeError, KeyError, IndexError) as exc:
            raise HTTPException(status_code=422, detail=f"Fitur ke-{index}: geometri tidak valid.") from exc
        if geometry.is_empty or not geometry.is_valid:
            raise HTTPException(status_code=422, detail=f"Fitur ke-{index}: geometri kosong atau tidak valid.")
        if geometry.geom_type != obj["type"]:
            raise HTTPException(status_code=422, detail=f"Fitur ke-{index}: geometri tidak sesuai jenis.")
        minx, miny, maxx, maxy = geometry.bounds
        if not (-180 <= minx <= maxx <= 180 and -90 <= miny <= maxy <= 90):
            raise HTTPException(status_code=422, detail=f"Fitur ke-{index}: koordinat harus berupa longitude/latitude EPSG:4326.")
        if geometry.geom_type == "LineString" and len(geometry.coords) > 500:
            raise HTTPException(status_code=422, detail=f"Fitur ke-{index}: maksimal 500 simpul.")
        if geometry.geom_type == "Polygon" and (
            len(geometry.exterior.coords) > 501 or len(geometry.interiors) > 0
        ):
            raise HTTPException(status_code=422, detail=f"Fitur ke-{index}: poligon sederhana maksimal 500 simpul.")
        if geometry.geom_type == "LineString" and len(geometry.coords) < 2:
            raise HTTPException(status_code=422, detail=f"Fitur ke-{index}: garis memerlukan dua simpul.")
        if geometry.geom_type == "Polygon" and geometry.area == 0:
            raise HTTPException(status_code=422, detail=f"Fitur ke-{index}: luas poligon tidak boleh nol.")
        if geometry.geom_type == "Polygon":
            # ESRI Shapefile menggunakan ring luar berorientasi searah jarum jam.
            geometry = orient(geometry, sign=-1.0)
        props = feature.get("properties")
        if not isinstance(props, dict):
            props = {}
        groups[geometry.geom_type].append((index, geometry, props))

    with tempfile.TemporaryDirectory(prefix="terraloka_digitasi_") as temp_dir:
        tmp = Path(temp_dir)
        prj = CRS.from_epsg(4326).to_wkt(version="WKT1_ESRI")
        for kind, (folder, shp_type) in folders.items():
            features = groups[kind]
            if not features:
                continue
            out = tmp / folder
            out.mkdir(parents=True, exist_ok=True)
            base = out / folder
            writer = shapefile.Writer(str(base), shapeType=shp_type, encoding="utf-8")
            writer.autoBalance = 1
            writer.field("ID", "N", size=10, decimal=0)
            writer.field("NAMA", "C", size=100)
            writer.field("KETERANGAN", "C", size=254)
            writer.field("JENIS", "C", size=25)
            writer.field("DIBUAT", "C", size=32)
            for index, geometry, props in features:
                writer.shape(mapping(geometry))
                writer.record(index, str(props.get("nama") or "")[:100],
                              str(props.get("keterangan") or "")[:254],
                              kind, str(props.get("dibuat_pada") or "")[:32])
            writer.close()
            (out / f"{folder}.prj").write_text(prj, encoding="utf-8")
            (out / f"{folder}.cpg").write_text("UTF-8", encoding="ascii")
        (tmp / "BACA_SAYA.txt").write_text(
            "HASIL DIGITASI TERRALOKA\n"
            "Koordinat: EPSG:4326 (WGS84; longitude, latitude).\n"
            "Titik, garis, dan poligon dipisahkan per folder karena Shapefile "
            "tidak dapat mencampur jenis geometri dalam satu berkas.\n"
            "Berkas ini merupakan ekspor hasil digitasi, bukan perubahan data persil resmi.\n",
            encoding="utf-8",
        )
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
            for path in sorted(tmp.rglob("*")):
                if path.is_file():
                    archive.write(path, arcname=str(path.relative_to(tmp)).replace("\\", "/"))
        return Response(
            output.getvalue(), media_type="application/zip",
            headers={"Content-Disposition": 'attachment; filename="digitasi_terraloka_shapefile.zip"'},
        )


@app.delete("/api/layers/{layer_id}")
def delete_layer(layer_id: int, user=Depends(allow_roles("superadmin", "admin"))):
    with db_connect() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM layers WHERE id = %s RETURNING id", (layer_id,))
            deleted = cur.fetchone()
    if not deleted:
        raise HTTPException(status_code=404, detail="Layer tidak ditemukan.")
    return {"message": "Layer berhasil dihapus."}


@app.get("/api/users")
def list_users(user=Depends(allow_roles("superadmin"))):
    with db_connect() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT id, name, email, role, created_at FROM users ORDER BY id")
            return cur.fetchall()


@app.post("/api/users")
def create_user(payload: UserCreatePayload, user=Depends(allow_roles("superadmin"))):
    with db_connect() as conn:
        with conn.cursor() as cur:
            try:
                cur.execute(
                    "INSERT INTO users (name, email, password_hash, role) VALUES (%s, %s, %s, %s) RETURNING id, name, email, role, created_at",
                    (payload.name.strip(), payload.email.lower().strip(), password_hash(payload.password), payload.role),
                )
                return cur.fetchone()
            except psycopg.errors.UniqueViolation:
                raise HTTPException(status_code=409, detail="Email sudah digunakan.")


@app.delete("/api/users/{user_id}")
def delete_user(user_id: int, user=Depends(allow_roles("superadmin"))):
    if user_id == user["id"]:
        raise HTTPException(status_code=400, detail="Akun yang sedang digunakan tidak dapat dihapus.")
    with db_connect() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM users WHERE id = %s AND role <> 'superadmin' RETURNING id", (user_id,))
            deleted = cur.fetchone()
    if not deleted:
        raise HTTPException(status_code=404, detail="Pengguna tidak ditemukan atau tidak dapat dihapus.")
    return {"message": "Pengguna berhasil dihapus."}


# ============================================================
# Analisis spasial, pencarian toponimi, navigasi, dan edit persil
# ============================================================
from .spatial_tools import route_on_road_network

# Kriteria nama sekolah diperketat karena ada atribut yang tidak sesuai
# (mis. 'Md Store' berlabel SD dan beberapa makam berlabel pendidikan).
SCHOOL_NAME_PATTERN = r"^(sdn|sdit|sd[[:space:]]|mi[[:space:]]|smp|mts|sma|smk|tk[[:space:]]|kb[[:space:]]|paud|madrasah|sekolah)"


def source_layer_id(source_name: str, conn) -> int:
    with conn.cursor() as cur:
        cur.execute("SELECT id FROM layers WHERE LOWER(source_name)=LOWER(%s) ORDER BY id LIMIT 1", (source_name,))
        result = cur.fetchone()
    if not result:
        raise HTTPException(status_code=404, detail=f"Layer {source_name} tidak tersedia. Periksa pemuatan DATA BARU.")
    return int(result['id'])


def classify_area_m2(area: float) -> str:
    if area < 60: return "0-60"
    if area < 120: return "60-120"
    if area < 250: return "120-250"
    return "250plus"


def classify_school_distance(meters: float) -> str:
    if meters <= 50: return "0-50"
    if meters <= 100: return "50-100"
    if meters <= 200: return "100-200"
    return "200plus"


def analysis_feature(row: dict, classification: str, **extras) -> dict:
    return {"type": "Feature", "id": row['id'],
            "properties": {"id": row['id'], "NO_NIB": (row['properties'] or {}).get('NO_NIB'),
                "NO_HM": (row['properties'] or {}).get('NO_HM'),
                "TIPE_HAK": (row['properties'] or {}).get('TIPE_HAK'),
                "luas_geometri_m2": round(float(row['area_m2'] or 0), 2),
                "klasifikasi": classification, **extras},
            "geometry": json.loads(row['geometry']) if row['geometry'] else None}


@app.get('/api/spatial/places')
def spatial_places(user=Depends(current_user)):
    with db_connect() as conn:
        lid = source_layer_id('TOPONIM', conn)
        with conn.cursor() as cur:
            cur.execute('''SELECT id, properties, ST_X(geom) AS lon, ST_Y(geom) AS lat
                FROM features WHERE layer_id=%s AND GeometryType(geom)='POINT' ORDER BY id''', (lid,))
            rows = cur.fetchall()
    return {"places": [{"id":r['id'],"name":(r['properties'] or {}).get('TOPONIM') or f"Tempat {r['id']}",
                         "category": (r['properties'] or {}).get('JNS') or 'Lainnya',
                         "activity": (r['properties'] or {}).get('KEG') or '',
                         "latitude": r['lat'], "longitude": r['lon']} for r in rows]}


@app.get('/api/spatial/schools')
def spatial_schools(user=Depends(allow_roles('superadmin','admin','user'))):
    with db_connect() as conn:
        lid = source_layer_id('TOPONIM', conn)
        with conn.cursor() as cur:
            cur.execute('''SELECT id, properties, ST_X(geom) AS lon, ST_Y(geom) AS lat
              FROM features WHERE layer_id=%s AND GeometryType(geom)='POINT'
                AND properties->>'JNS' = 'Pendidikan'
                AND LOWER(COALESCE(properties->>'TOPONIM','')) ~ %s
              ORDER BY properties->>'TOPONIM' ''', (lid, SCHOOL_NAME_PATTERN))
            rows = cur.fetchall()
    return {"schools": [{"id":r['id'], "name":r['properties'].get('TOPONIM'),
             "category":r['properties'].get('KEG'),"latitude":r['lat'],"longitude":r['lon']} for r in rows],
            "method": "Sekolah teridentifikasi dari jenis Pendidikan dan pola nama sekolah; toponimi yang tidak konsisten dikecualikan."}


@app.get('/api/spatial/landuse-rights')
def landuse_rights(
    band: Literal['under120','all','0-60','60-120','120-250','250plus'] = 'under120',
    user=Depends(allow_roles('superadmin','admin','user')),
):
    with db_connect() as conn:
        pid=source_layer_id('Data Persil Hak Milik Desa Maduretno',conn)
        lid=source_layer_id('Penggunaan Lahan Desa Maduretno',conn)
        with conn.cursor() as cur:
            cur.execute('''SELECT p.id, p.properties, ST_AsGeoJSON(p.geom,6) AS geometry,
                        ST_Area(p.geom::geography) AS area_m2
                    FROM features p
                    WHERE p.layer_id=%s AND LOWER(TRIM(p.properties->>'TIPE_HAK'))='hak milik'
                      AND EXISTS (
                        SELECT 1 FROM features lu
                        WHERE lu.layer_id=%s
                          AND LOWER(TRIM(COALESCE(lu.properties->>'PENGGUNAAN',lu.properties->>'JENIS','')))
                               IN ('perdagangan jasa','perdagangan dan jasa')
                          AND ST_Intersects(p.geom, lu.geom)
                          AND ST_Area(ST_CollectionExtract(ST_Intersection(p.geom,lu.geom),3)::geography) > 0.1
                      )
                    ORDER BY p.id''',(pid,lid))
            rows=cur.fetchall()
    counts={label:0 for label in ['0-60','60-120','120-250','250plus']}
    all_features=[]
    for r in rows:
        klass=classify_area_m2(float(r['area_m2']))
        counts[klass]+=1
        if band=='all' or klass == band or (band=='under120' and klass in ('0-60','60-120')):
            all_features.append(analysis_feature(r, klass))
    return {'type':'FeatureCollection','analysis':'hak_milik_perjas','band':band,
      'total_matching':len(rows),'returned':len(all_features),'counts':counts,'features':all_features,
      'method': 'Hak Milik yang memiliki irisan poligon dengan Perdagangan Jasa; luas geometri menggunakan PostGIS geography (m²), bukan LUAS_HAK.'}


@app.get('/api/spatial/school-proximity')
def school_proximity(
    band: Literal['within100','all','0-50','50-100','100-200','200plus']='within100',
    school_id: int | None=Query(default=None,ge=1),
    ownership: Literal['all','milik']='all',
    user=Depends(allow_roles('superadmin','admin','user')),
):
    with db_connect() as conn:
        pid=source_layer_id('Data Persil Hak Milik Desa Maduretno',conn)
        sid=source_layer_id('TOPONIM',conn)
        school_filter = 'AND s.id=%s' if school_id is not None else ''
        args=[sid,SCHOOL_NAME_PATTERN]
        if school_id is not None: args.append(school_id)
        args.append(pid)
        ownership_filter = "AND LOWER(TRIM(p.properties->>'TIPE_HAK'))='hak milik'" if ownership=='milik' else ''
        query=f'''WITH sekolah AS (
          SELECT s.id AS school_id, s.properties->>'TOPONIM' AS school_name,
                 ST_Transform(s.geom,32749) AS school_geom
          FROM features s
          WHERE s.layer_id=%s AND s.properties->>'JNS'='Pendidikan'
            AND LOWER(COALESCE(s.properties->>'TOPONIM','')) ~ %s {school_filter}
        )
        SELECT p.id, p.properties, ST_AsGeoJSON(p.geom,6) AS geometry,
               ST_Area(p.geom::geography) AS area_m2,
               nearest.school_id, nearest.school_name, nearest.distance_m
        FROM features p CROSS JOIN LATERAL (
             SELECT s.school_id, s.school_name,
                    ST_Distance(ST_Transform(p.geom,32749),s.school_geom) AS distance_m
             FROM sekolah s ORDER BY ST_Distance(ST_Transform(p.geom,32749),s.school_geom) LIMIT 1
        ) nearest
        WHERE p.layer_id=%s {ownership_filter} ORDER BY nearest.distance_m, p.id'''
        with conn.cursor() as cur:
            school_count_query = """SELECT COUNT(*) AS n FROM features s
               WHERE s.layer_id=%s AND s.properties->>'JNS'='Pendidikan'
               AND LOWER(COALESCE(s.properties->>'TOPONIM','')) ~ %s"""
            if school_id is not None:
                school_count_query += ' AND s.id=%s'
            cur.execute(school_count_query, args[:-1])
            if not cur.fetchone()['n']:
                raise HTTPException(status_code=404,detail='Titik sekolah terpilih tidak ditemukan. Periksa atribut toponimi.')
            cur.execute(query,args)
            rows=cur.fetchall()
    counts={label:0 for label in ['0-50','50-100','100-200','200plus']}
    features=[]
    for r in rows:
        distance=float(r['distance_m'])
        klass=classify_school_distance(distance)
        counts[klass]+=1
        if band=='all' or klass==band or (band=='within100' and klass in ('0-50','50-100')):
            features.append(analysis_feature(r,klass,jarak_sekolah_m=round(distance,2),
                  sekolah=r['school_name'],id_sekolah=r['school_id']))
    return {'type':'FeatureCollection','analysis':'jarak_sekolah','band':band,
      'total_matching':len(rows),'returned':len(features),'counts':counts,'features':features,
      'method':'Jarak minimum euclidean dari geometri bidang ke titik sekolah dalam EPSG:32749 (meter); bukan jarak mengikuti jalan.'}



# ============================================================
# Analisis tematik tambahan dari data resmi yang ada di proyek.
# Semua operasi bersifat read-only dan dibatasi pada layer sumber.
# ============================================================

@app.get('/api/spatial/analysis-options')
def spatial_analysis_options(user=Depends(allow_roles('superadmin','admin','user'))):
    """Daftar kategori riil dari atribut dataset, bukan pilihan hasil karangan."""
    mapping = {
        'landuse': ('Penggunaan Lahan Desa Maduretno',
                    "COALESCE(NULLIF(TRIM(properties->>'PENGGUNAAN'),''),NULLIF(TRIM(properties->>'JENIS'),''))"),
        'facilities': ('TOPONIM', "NULLIF(TRIM(properties->>'JNS'),'')"),
        'zones': ('ZONA_NILAI_TANAH', "NULLIF(TRIM(properties->>'ZNT'),'')"),
    }
    results = {}
    with db_connect() as conn:
        with conn.cursor() as cur:
            for label, (source, expression) in mapping.items():
                layer_id = source_layer_id(source, conn)
                cur.execute(f"""SELECT DISTINCT {expression} AS value FROM features
                    WHERE layer_id=%s AND {expression} IS NOT NULL
                    ORDER BY value""", (layer_id,))
                results[label] = [r['value'] for r in cur.fetchall() if r['value']]
    return results


def classify_diff_percent(value):
    if value is None: return 'Tidak ada data luas'
    if value <= 5: return '0-5pct'
    if value <= 15: return '5-15pct'
    return '15pluspct'


def classify_right(value):
    normalized = str(value or '').strip().lower()
    if normalized == 'hak milik': return 'Hak Milik'
    if normalized == 'hak pakai': return 'Hak Pakai'
    if not normalized or normalized == 'kosong': return 'Tidak tercatat'
    return str(value).strip()


def parse_recorded_area(value):
    try:
        numeric = float(str(value).strip().replace(',', '.'))
        return numeric if 0 < numeric < 1e12 else None
    except (ValueError, TypeError):
        return None


@app.get('/api/spatial/explore')
def explore_spatial_parcels(
    analysis: Literal['area','rights','landuse','facilities','roads','zones','area_check'],
    band: str = Query(default='all',max_length=80),
    ownership: Literal['all','milik','pakai','unrecorded']='all',
    landuse: str = Query(default='all',max_length=120),
    facility_category: str = Query(default='all',max_length=120),
    zone: str = Query(default='all',max_length=120),
    user=Depends(allow_roles('superadmin','admin','user')),
):
    """Klasifikasi bidang persil dengan operasi geometrik dan atribut PostGIS.

    Kategori penggunaan lahan dan ZNT ditentukan berdasarkan irisan poligon
    terluas, bukan sekadar bounding box. Jarak dihitung dalam EPSG:32749.
    """
    owner_filters={
        'all':'',
        'milik':"AND LOWER(TRIM(p.properties->>'TIPE_HAK'))='hak milik'",
        'pakai':"AND LOWER(TRIM(p.properties->>'TIPE_HAK'))='hak pakai'",
        'unrecorded':"AND (NULLIF(TRIM(p.properties->>'TIPE_HAK'),'') IS NULL OR LOWER(TRIM(p.properties->>'TIPE_HAK'))='kosong')",
    }
    extras=''
    join=''
    join_args=[]
    method={
        'area':'Luas persil dihitung dari geometri WGS84 dengan PostGIS geography dalam meter persegi. Tidak sama dengan luas hak tercatat.',
        'rights':'Status hak dibaca dari TIPE_HAK. Nilai Kosong diperlakukan sebagai tidak tercatat, bukan sebagai tanah tanpa hak.',
        'landuse':'Penggunaan lahan ditentukan dari poligon penggunaan lahan dengan luas irisan terbesar terhadap persil.',
        'facilities':'Jarak lurus minimum bidang ke titik toponimi yang sesuai kategori, dihitung pada EPSG:32749; bukan jarak melalui jalan.',
        'roads':'Jarak lurus minimum dari batas atau bagian persil ke jaringan jalan dari data terunggah, dihitung pada EPSG:32749.',
        'zones':'Kategori Zona Nilai Tanah ditentukan berdasarkan luas irisan terbesar dengan zona pada dataset; tidak menaksir harga bidang atau nilai jual.',
        'area_check':'Persentase selisih absolut luas geometri dan LUAS_HAK tercatat terhadap LUAS_HAK. Nilai kosong dan nol dipisahkan.',
    }[analysis]
    with db_connect() as conn:
        pid=source_layer_id('Data Persil Hak Milik Desa Maduretno',conn)
        if analysis in ('landuse','zones'):
            source='Penggunaan Lahan Desa Maduretno' if analysis=='landuse' else 'ZONA_NILAI_TANAH'
            aid=source_layer_id(source,conn)
            label_expr=("COALESCE(NULLIF(TRIM(a.properties->>'PENGGUNAAN'),''),NULLIF(TRIM(a.properties->>'JENIS'),''),'Tidak tercatat')"
                        if analysis=='landuse' else "COALESCE(NULLIF(TRIM(a.properties->>'ZNT'),''),'Tidak tercatat')")
            join=f"""LEFT JOIN LATERAL (
                SELECT {label_expr} AS class_label,
                       ST_Area(ST_CollectionExtract(ST_Intersection(p.geom,a.geom),3)::geography) AS overlap_m2
                FROM features a
                WHERE a.layer_id=%s AND a.geom && p.geom AND ST_Intersects(a.geom,p.geom)
                  AND ST_Area(ST_CollectionExtract(ST_Intersection(p.geom,a.geom),3)::geography) > 0.01
                ORDER BY overlap_m2 DESC LIMIT 1
            ) nearby ON TRUE"""
            extras=', nearby.class_label AS class_label'
            join_args=[aid]
        elif analysis == 'facilities':
            aid=source_layer_id('TOPONIM',conn)
            join="""LEFT JOIN LATERAL (
              SELECT t.properties->>'TOPONIM' AS nearest_name,
                     t.properties->>'JNS' AS nearest_category,
                     ST_Distance(ST_Transform(p.geom,32749), ST_Transform(t.geom,32749)) AS distance_m
              FROM features t WHERE t.layer_id=%s AND GeometryType(t.geom)='POINT'
                AND (%s='all' OR t.properties->>'JNS'=%s)
              ORDER BY distance_m, t.id LIMIT 1
            ) nearby ON TRUE"""
            extras=', nearby.distance_m AS distance_m, nearby.nearest_name AS nearest_name, nearby.nearest_category AS nearest_category'
            join_args=[aid,facility_category,facility_category]
        elif analysis == 'roads':
            aid=source_layer_id('JALAN',conn)
            join="""LEFT JOIN LATERAL (
              SELECT t.properties->>'NAMA_JALAN' AS nearest_name,
                     ST_Distance(ST_Transform(p.geom,32749),ST_Transform(t.geom,32749)) AS distance_m
              FROM features t WHERE t.layer_id=%s
                AND GeometryType(t.geom) IN ('LINESTRING','MULTILINESTRING')
              ORDER BY distance_m, t.id LIMIT 1
            ) nearby ON TRUE"""
            extras=', nearby.distance_m AS distance_m, nearby.nearest_name AS nearest_name'
            join_args=[aid]
        query=f"""SELECT p.id, p.properties, ST_AsGeoJSON(p.geom,6) AS geometry,
                       ST_Area(p.geom::geography) AS area_m2 {extras}
                  FROM features p {join}
                  WHERE p.layer_id=%s {owner_filters[ownership]}
                  ORDER BY p.id"""
        with conn.cursor() as cur:
            cur.execute(query, join_args+[pid])
            rows=cur.fetchall()
    counts={}
    features=[]
    eligible=0
    for row in rows:
        value=float(row['area_m2'] or 0)
        properties=row['properties'] or {}
        more={}
        if analysis=='area':
            classification=classify_area_m2(value)
        elif analysis=='rights':
            classification=classify_right(properties.get('TIPE_HAK'))
        elif analysis=='landuse':
            classification=row.get('class_label') or 'Tidak terpetakan'
            if landuse!='all' and classification!=landuse: continue
            more['penggunaan_lahan']=classification
        elif analysis=='zones':
            classification=row.get('class_label') or 'Tidak tercakup zona'
            if zone!='all' and classification!=zone: continue
            more['zona_nilai_tanah']=classification
        elif analysis in ('facilities','roads'):
            distance=row.get('distance_m')
            if distance is None: continue
            meters=float(distance)
            classification=classify_school_distance(meters)
            more['jarak_meter']=round(meters,2)
            if analysis=='facilities':
                more['toponimi_terdekat']=row.get('nearest_name') or 'Tanpa nama'
                more['kategori_toponimi']=row.get('nearest_category') or ''
            else:
                more['nama_jalan_terdekat']=row.get('nearest_name') or 'Jalan tanpa nama'
        elif analysis=='area_check':
            recorded=parse_recorded_area(properties.get('LUAS_HAK'))
            difference=abs(value-recorded)/recorded*100 if recorded is not None else None
            classification=classify_diff_percent(difference)
            more['luas_hak_tercatat_m2']=recorded
            more['selisih_luas_persen']=round(difference,2) if difference is not None else None
        else:
            raise HTTPException(status_code=400,detail='Jenis analisis tidak dikenal.')
        eligible+=1
        counts[classification]=counts.get(classification,0)+1
        selected=(band=='all' or band==classification)
        if analysis=='area' and band=='under120': selected=classification in ('0-60','60-120')
        if analysis in ('roads','facilities') and band=='within100': selected=classification in ('0-50','50-100')
        if selected:
            features.append(analysis_feature(row,classification,**more))
    return {'type':'FeatureCollection', 'analysis':analysis, 'band':band,
       'total_matching':eligible, 'returned':len(features), 'counts':counts,
       'features':features, 'method':method}


class ParcelEditPayload(BaseModel):
    no_hm: str = Field(min_length=1,max_length=40)
    no_nib: str = Field(min_length=1,max_length=40)


@app.patch('/api/spatial/parcels/{feature_id}')
def update_parcel_numbers(feature_id:int,payload:ParcelEditPayload,
                          user=Depends(allow_roles('superadmin','admin'))):
    with db_connect() as conn:
        parcel_layer=source_layer_id('Data Persil Hak Milik Desa Maduretno',conn)
        with conn.cursor() as cur:
            cur.execute('''UPDATE features SET properties = jsonb_set(
                  jsonb_set(properties,'{NO_HM}',to_jsonb(%s::text),true),
                  '{NO_NIB}',to_jsonb(%s::text),true)
                WHERE id=%s AND layer_id=%s RETURNING id, properties''',
                (payload.no_hm.strip(),payload.no_nib.strip(),feature_id,parcel_layer))
            row=cur.fetchone()
    if row is None:
        raise HTTPException(status_code=404,detail='Persil tidak ditemukan di layer utama.')
    return {'id':row['id'],'properties':row['properties'],'message':'Nomor hak dan NIB berhasil diperbarui.'}


@app.get('/api/spatial/route')
def spatial_route(start_lat:float,start_lon:float, destination_id:int=Query(ge=1),
                  user=Depends(current_user)):
    if not (-90<=start_lat<=90 and -180<=start_lon<=180):
        raise HTTPException(status_code=422,detail='Koordinat awal tidak valid.')
    with db_connect() as conn:
        topo=source_layer_id('TOPONIM',conn)
        with conn.cursor() as cur:
            cur.execute('''SELECT properties->>'TOPONIM' AS name, ST_X(geom) AS lon,
                ST_Y(geom) AS lat FROM features WHERE layer_id=%s AND id=%s
                AND GeometryType(geom)='POINT' ''',(topo,destination_id))
            target=cur.fetchone()
    if not target:
        raise HTTPException(status_code=404,detail='Tujuan tidak ditemukan.')
    result=route_on_road_network(start_lon,start_lat,target['lon'],target['lat'])
    if not result:
        raise HTTPException(status_code=422,detail='Tidak ditemukan jalur yang terhubung pada data jalan lokal. Gunakan Google Maps untuk alternatif rute.')
    return {'destination':target['name'], 'distance_m':result['distance_m'],
        'network_distance_m':result['network_distance_m'],
        'start_access_m':result['start_access_m'], 'end_access_m':result['end_access_m'],
        'route':result['route'], 'start_access':result['start_access'],'end_access':result['end_access'],
        'disclaimer':'Jalur terpendek dari 81 ruas jalan yang tersedia, tanpa data kemacetan dan belum mencakup semua jalan. Segmen penghubung ke jalan merupakan garis lurus.'}


# ------------------------------------------------------------
# Setup satu kali untuk hosting Vercel (rahasia harus diatur di Vercel).
# Endpoint ini TIDAK membuat akun demo dengan password bawaan.
# ------------------------------------------------------------
from fastapi import Header


def seed_production_superadmin():
    email = os.getenv("SUPERADMIN_EMAIL", "").strip().lower()
    password = os.getenv("SUPERADMIN_PASSWORD", "")
    if not email or len(password) < 12:
        raise HTTPException(status_code=400, detail="SUPERADMIN_EMAIL dan SUPERADMIN_PASSWORD minimal 12 karakter wajib diatur pada Environment Variables.")
    with db_connect() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """INSERT INTO users (name, email, password_hash, role)
                   VALUES (%s, %s, %s, 'superadmin')
                   ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash
                   WHERE users.role = 'superadmin'
                   RETURNING id""",
                ("Superadmin Terraloka", email, password_hash(password)),
            )
            if not cur.fetchone():
                raise HTTPException(status_code=409, detail="Email sudah digunakan oleh akun non-superadmin. Pilih email lain.")


# Kunci paket data resmi. Import tiap layer agar request tidak terlalu lama.
SETUP_LAYER_SOURCE = {
    "persil": (INITIAL_DATA_ZIP, "Data Persil Hak Milik Desa Maduretno", "Persil Hak Milik Desa Maduretno"),
    "penggunaan_lahan": (INITIAL_DATA_ZIP, "Penggunaan Lahan Desa Maduretno", "Penggunaan Lahan Desa Maduretno"),
    "administrasi": (INITIAL_DATA_ZIP, "Batas Administrasi Desa Maduretno", "Batas Administrasi Desa Maduretno"),
    "toponimi": (NEW_DATA_ZIP, "TOPONIM", "Toponimi Desa Maduretno"),
    "jalan": (NEW_DATA_ZIP, "JALAN", "Jaringan Jalan Desa Maduretno"),
    "znt": (NEW_DATA_ZIP, "ZONA_NILAI_TANAH", "Zona Nilai Tanah Desa Maduretno"),
}


def seed_one_production_layer(name: str) -> dict:
    archive_path, source_name, display_name = SETUP_LAYER_SOURCE[name]
    with db_connect() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT id, feature_count FROM layers WHERE LOWER(source_name) = LOWER(%s) LIMIT 1", (source_name,))
            existing = cur.fetchone()
        if existing:
            return {"layer": name, "status": "already_exists", "features": existing["feature_count"]}
    with tempfile.TemporaryDirectory(prefix="terraloka_one_layer_") as folder:
        path = Path(folder)
        safe_extract_zip(archive_path.read_bytes(), path)
        candidate = [p for p in path.rglob('*.shp') if p.stem.lower() == source_name.lower()]
        if len(candidate) != 1:
            raise HTTPException(status_code=500, detail=f"Sumber layer {source_name} tidak ditemukan di paket data.")
        features = read_shapefile(candidate[0])
        with db_connect() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT 1 FROM layers WHERE LOWER(source_name) = LOWER(%s)", (source_name,))
                if cur.fetchone():
                    return {"layer": name, "status": "already_exists"}
            insert_layer(conn, display_name, source_name, features, None)
    return {"layer": name, "status": "imported", "features": len(features)}


@app.post("/api/setup")
def setup_production(
    stage: str = Query(default="schema", description="schema / persil / penggunaan_lahan / administrasi / toponimi / jalan / znt"),
    provided_key: str | None = Header(default=None, alias="X-Setup-Key"),
):
    expected_key = os.getenv("TERRALOKA_SETUP_KEY", "")
    if len(expected_key) < 24 or not provided_key or not hmac.compare_digest(provided_key, expected_key):
        # Sengaja tidak mengungkap keberadaan endpoint ke pemanggil yang tidak sah.
        raise HTTPException(status_code=404, detail="Tidak ditemukan.")
    if stage == "schema":
        secret = os.getenv("JWT_SECRET", "")
        if len(secret) < 32 or secret == 'development-only-change-this-secret':
            raise HTTPException(status_code=400, detail="JWT_SECRET minimal 32 karakter acak harus disetel di Vercel.")
        if not os.getenv("DATABASE_URL"):
            raise HTTPException(status_code=400, detail="DATABASE_URL belum diatur di Vercel.")
        init_database()
        seed_production_superadmin()
        return {"status": "ok", "stage": "schema", "message": "Tabel dan superadmin siap. Lanjutkan impor 6 layer."}
    if stage in SETUP_LAYER_SOURCE:
        return seed_one_production_layer(stage)
    raise HTTPException(status_code=400, detail="Tahap tidak dikenal.")

