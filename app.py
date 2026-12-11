#!/usr/bin/env python3
"""EIEDN field map: offline MapLibre tiles plus shared pins, notes, and damage assessments."""

from __future__ import annotations

import argparse
import base64
import binascii
import json
import mimetypes
import os
import re
import sqlite3
import sys
import threading
import uuid
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

ROOT = Path(__file__).resolve().parent
STATIC_DIR = ROOT / "static"
TILE_DIR = ROOT / "tiles"
DATA_DIR = ROOT / "data"
PHOTO_DIR = DATA_DIR / "photos"
DB_PATH = DATA_DIR / "map.sqlite3"
MAX_BODY = 12 * 1024 * 1024
MAX_PHOTO = 8 * 1024 * 1024

CATEGORIES = {
    "damage",
    "hazard",
    "resource",
    "shelter",
    "staging",
    "note",
}
SEVERITIES = {"", "unknown", "none", "minor", "major", "destroyed", "inaccessible"}
STATUSES = {"open", "in_progress", "resolved"}

_db_lock = threading.Lock()


def utcnow() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def db() -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    PHOTO_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def init_db() -> None:
    with _db_lock, db() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS features (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                geom_type TEXT NOT NULL,
                geometry TEXT NOT NULL,
                title TEXT NOT NULL DEFAULT '',
                category TEXT NOT NULL DEFAULT 'note',
                severity TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'open',
                description TEXT NOT NULL DEFAULT '',
                address TEXT NOT NULL DEFAULT '',
                reporter TEXT NOT NULL DEFAULT '',
                photo TEXT NOT NULL DEFAULT '',
                properties TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_features_category ON features(category);
            CREATE INDEX IF NOT EXISTS idx_features_updated ON features(updated_at DESC);
            """
        )


def clean_text(value: object, limit: int = 4000) -> str:
    if value is None:
        return ""
    return str(value).strip()[:limit]


def clean_choice(value: object, allowed: set[str], default: str) -> str:
    text = clean_text(value, 64).lower()
    return text if text in allowed else default


def validate_geometry(geometry: object) -> dict:
    if not isinstance(geometry, dict):
        raise ValueError("geometry must be a GeoJSON geometry object")
    geom_type = geometry.get("type")
    if geom_type not in {"Point", "LineString", "Polygon"}:
        raise ValueError("only Point, LineString, and Polygon features are supported")
    coords = geometry.get("coordinates")
    if not isinstance(coords, list) or not coords:
        raise ValueError("geometry coordinates are missing")

    def valid_position(pos: object) -> bool:
        if not (isinstance(pos, list) and len(pos) >= 2):
            return False
        lon, lat = pos[0], pos[1]
        return (
            isinstance(lon, (int, float))
            and isinstance(lat, (int, float))
            and -180 <= lon <= 180
            and -90 <= lat <= 90
        )

    if geom_type == "Point":
        if not valid_position(coords):
            raise ValueError("invalid Point coordinates")
    elif geom_type == "LineString":
        if len(coords) < 2 or not all(valid_position(p) for p in coords):
            raise ValueError("invalid LineString coordinates")
    else:
        if not coords or not all(
            isinstance(ring, list) and len(ring) >= 4 and all(valid_position(p) for p in ring)
            for ring in coords
        ):
            raise ValueError("invalid Polygon coordinates")

    return {"type": geom_type, "coordinates": coords}


def feature_from_row(row: sqlite3.Row, base_url: str) -> dict:
    try:
        geometry = json.loads(row["geometry"])
    except json.JSONDecodeError:
        geometry = {"type": "Point", "coordinates": [0, 0]}
    try:
        extra = json.loads(row["properties"])
        if not isinstance(extra, dict):
            extra = {}
    except json.JSONDecodeError:
        extra = {}

    props = {
        "id": row["id"],
        "title": row["title"],
        "category": row["category"],
        "severity": row["severity"],
        "status": row["status"],
        "description": row["description"],
        "address": row["address"],
        "reporter": row["reporter"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }
    if row["photo"]:
        props["photo"] = row["photo"]
        props["photo_url"] = f"photos/{row['photo']}"
    props.update(extra)
    return {
        "type": "Feature",
        "id": row["id"],
        "geometry": geometry,
        "properties": props,
    }


def row_values(payload: dict) -> dict:
    geometry = validate_geometry(payload.get("geometry"))
    props = payload.get("properties") if isinstance(payload.get("properties"), dict) else payload

    title = clean_text(props.get("title"), 200)
    if not title:
        title = "Untitled " + geometry["type"].lower()

    category = clean_choice(props.get("category"), CATEGORIES, "note")
    severity = clean_choice(props.get("severity"), SEVERITIES, "")
    status = clean_choice(props.get("status"), STATUSES, "open")

    known = {
        "id",
        "title",
        "category",
        "severity",
        "status",
        "description",
        "address",
        "reporter",
        "photo",
        "photo_url",
        "created_at",
        "updated_at",
    }
    extra = {k: v for k, v in props.items() if k not in known}

    return {
        "geom_type": geometry["type"],
        "geometry": json.dumps(geometry, separators=(",", ":")),
        "title": title,
        "category": category,
        "severity": severity,
        "status": status,
        "description": clean_text(props.get("description"), 10000),
        "address": clean_text(props.get("address"), 500),
        "reporter": clean_text(props.get("reporter"), 120),
        "photo": clean_text(props.get("photo"), 255),
        "properties": json.dumps(extra, separators=(",", ":")),
    }


def insert_feature(payload: dict) -> int:
    values = row_values(payload)
    now = utcnow()
    with _db_lock, db() as conn:
        cur = conn.execute(
            """
            INSERT INTO features
                (geom_type, geometry, title, category, severity, status,
                 description, address, reporter, photo, properties, created_at, updated_at)
            VALUES
                (:geom_type, :geometry, :title, :category, :severity, :status,
                 :description, :address, :reporter, :photo, :properties, :created_at, :updated_at)
            """,
            {**values, "created_at": now, "updated_at": now},
        )
        return int(cur.lastrowid)


def update_feature(feature_id: int, payload: dict) -> bool:
    values = row_values(payload)
    now = utcnow()
    old_photo = ""
    with _db_lock, db() as conn:
        row = conn.execute("SELECT photo FROM features WHERE id = ?", (feature_id,)).fetchone()
        if not row:
            return False
        old_photo = row["photo"] or ""
        cur = conn.execute(
            """
            UPDATE features SET
                geom_type = :geom_type,
                geometry = :geometry,
                title = :title,
                category = :category,
                severity = :severity,
                status = :status,
                description = :description,
                address = :address,
                reporter = :reporter,
                photo = :photo,
                properties = :properties,
                updated_at = :updated_at
            WHERE id = :id
            """,
            {**values, "updated_at": now, "id": feature_id},
        )
        changed = cur.rowcount > 0
    if changed and old_photo and old_photo != values["photo"]:
        delete_photo_file(old_photo)
    return changed


def get_feature(feature_id: int, base_url: str) -> dict | None:
    with db() as conn:
        row = conn.execute("SELECT * FROM features WHERE id = ?", (feature_id,)).fetchone()
    return feature_from_row(row, base_url) if row else None


def list_features(base_url: str, query: dict[str, list[str]]) -> dict:
    where = []
    args: list[object] = []
    category = query.get("category", [""])[0]
    status = query.get("status", [""])[0]
    if category:
        where.append("category = ?")
        args.append(category)
    if status:
        where.append("status = ?")
        args.append(status)
    clause = (" WHERE " + " AND ".join(where)) if where else ""
    with db() as conn:
        rows = conn.execute(
            f"SELECT * FROM features{clause} ORDER BY updated_at DESC, id DESC", args
        ).fetchall()
    return {
        "type": "FeatureCollection",
        "features": [feature_from_row(row, base_url) for row in rows],
    }


def save_photo(data_url: str, original_name: str) -> str:
    match = re.match(r"^data:image/(png|jpeg|jpg|webp|gif);base64,(.+)$", data_url, re.S)
    if not match:
        raise ValueError("photo must be a base64 data URL for png, jpeg, webp, or gif")
    ext = "jpg" if match.group(1) in {"jpeg", "jpg"} else match.group(1)
    raw = base64.b64decode(match.group(2), validate=True)
    if len(raw) > MAX_PHOTO:
        raise ValueError("photo is larger than 8 MB")
    safe_stem = re.sub(r"[^a-z0-9_-]+", "-", Path(original_name).stem.lower()).strip("-")[:60]
    name = f"{datetime.now().strftime('%Y%m%d-%H%M%S')}-{safe_stem or 'photo'}-{uuid.uuid4().hex[:8]}.{ext}"
    PHOTO_DIR.mkdir(parents=True, exist_ok=True)
    (PHOTO_DIR / name).write_bytes(raw)
    return name


def delete_photo_file(name: str) -> None:
    """Remove a stored photo, refusing any path that is not a bare filename."""
    if not name or Path(name).name != name:
        return
    try:
        (PHOTO_DIR / name).unlink()
    except FileNotFoundError:
        pass
    except OSError:
        pass


class Handler(BaseHTTPRequestHandler):
    server_version = "EIEDNMap/1.0"

    def log_message(self, fmt: str, *args) -> None:
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def base_url(self) -> str:
        host = self.headers.get("Host") or f"localhost:{self.server.server_port}"
        proto = self.headers.get("X-Forwarded-Proto", "http")
        return f"{proto}://{host}"

    def send_json(self, data: object, status: int = 200) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_error_json(self, status: int, message: str) -> None:
        self.send_json({"error": message}, status)

    def read_json(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            raise ValueError("request body is empty")
        if length > MAX_BODY:
            raise ValueError("request body is too large")
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise ValueError(f"invalid JSON: {exc}") from exc
        if not isinstance(data, dict):
            raise ValueError("JSON body must be an object")
        return data

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        query = parse_qs(parsed.query)

        try:
            if path in {"/api/features", "/api/features.geojson", "/api/export.geojson"}:
                self.send_json(list_features(self.base_url(), query))
                return
            if path == "/api/stats":
                self.handle_stats()
                return
            if path == "/api/health":
                self.send_json({"ok": True, "service": "eiedn-map", "time": utcnow()})
                return
            if path.startswith("/api/features/"):
                feature_id = int(path.rsplit("/", 1)[1])
                feature = get_feature(feature_id, self.base_url())
                if feature:
                    self.send_json(feature)
                else:
                    self.send_error_json(404, "feature not found")
                return
            if path.startswith("/photos/"):
                self.serve_photo(path[len("/photos/") :])
                return
            if path.startswith("/tiles/"):
                self.serve_file(TILE_DIR / path[len("/tiles/") :], cache=True)
                return
            if path in {"", "/"}:
                self.serve_file(STATIC_DIR / "index.html", cache=False)
                return
            # Cache immutable-ish assets aggressively; keep app shell files
            # no-cache so fixes (like this one) are picked up on reload.
            static_path = path.lstrip("/")
            cache = static_path.startswith(("vendor/", "fonts/", "sprites/"))
            self.serve_file(STATIC_DIR / static_path, cache=cache)
        except ValueError as exc:
            self.send_error_json(400, str(exc))
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:  # pragma: no cover - last-resort server guard
            self.log_message("GET error: %s", exc)
            self.send_error_json(500, "internal server error")

    def do_HEAD(self) -> None:  # noqa: N802
        self.do_GET()

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        try:
            if path == "/api/features":
                feature_id = insert_feature(self.read_json())
                self.send_json(get_feature(feature_id, self.base_url()), 201)
                return
            if path == "/api/import":
                self.handle_import()
                return
            if path == "/api/photos":
                payload = self.read_json()
                name = save_photo(clean_text(payload.get("data_url"), MAX_BODY), clean_text(payload.get("name"), 200))
                self.send_json({"name": name, "url": f"photos/{name}"}, 201)
                return
            self.send_error_json(404, "not found")
        except (ValueError, binascii.Error) as exc:
            self.send_error_json(400, str(exc))
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:  # pragma: no cover
            self.log_message("POST error: %s", exc)
            self.send_error_json(500, "internal server error")

    def do_PUT(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        try:
            if path.startswith("/api/features/"):
                feature_id = int(path.rsplit("/", 1)[1])
                if update_feature(feature_id, self.read_json()):
                    self.send_json(get_feature(feature_id, self.base_url()))
                else:
                    self.send_error_json(404, "feature not found")
                return
            self.send_error_json(404, "not found")
        except ValueError as exc:
            self.send_error_json(400, str(exc))
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:  # pragma: no cover
            self.log_message("PUT error: %s", exc)
            self.send_error_json(500, "internal server error")

    def do_DELETE(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        try:
            if path.startswith("/api/features/"):
                feature_id = int(path.rsplit("/", 1)[1])
                with _db_lock, db() as conn:
                    row = conn.execute("SELECT photo FROM features WHERE id = ?", (feature_id,)).fetchone()
                    if not row:
                        self.send_error_json(404, "feature not found")
                        return
                    photo = row["photo"] or ""
                    conn.execute("DELETE FROM features WHERE id = ?", (feature_id,))
                if photo:
                    delete_photo_file(photo)
                self.send_json({"ok": True})
                return
            self.send_error_json(404, "not found")
        except ValueError as exc:
            self.send_error_json(400, str(exc))
        except Exception as exc:  # pragma: no cover
            self.log_message("DELETE error: %s", exc)
            self.send_error_json(500, "internal server error")

    def handle_stats(self) -> None:
        with db() as conn:
            by_category = {
                row["category"]: row["n"]
                for row in conn.execute(
                    "SELECT category, COUNT(*) AS n FROM features GROUP BY category"
                )
            }
            by_status = {
                row["status"]: row["n"]
                for row in conn.execute(
                    "SELECT status, COUNT(*) AS n FROM features GROUP BY status"
                )
            }
            total = conn.execute("SELECT COUNT(*) AS n FROM features").fetchone()["n"]
        self.send_json({"total": total, "by_category": by_category, "by_status": by_status})

    def handle_import(self) -> None:
        payload = self.read_json()
        if payload.get("type") == "Feature":
            features = [payload]
        elif payload.get("type") == "FeatureCollection":
            features = payload.get("features")
        else:
            raise ValueError("import must be a GeoJSON Feature or FeatureCollection")
        if not isinstance(features, list):
            raise ValueError("FeatureCollection.features must be a list")
        if len(features) > 5000:
            raise ValueError("import is limited to 5000 features at a time")
        inserted = 0
        errors = []
        for index, feature in enumerate(features):
            try:
                if not isinstance(feature, dict):
                    raise ValueError("feature is not an object")
                insert_feature(feature)
                inserted += 1
            except ValueError as exc:
                errors.append({"index": index, "error": str(exc)})
        self.send_json({"inserted": inserted, "errors": errors[:50]})

    def serve_photo(self, name: str) -> None:
        safe = Path(name).name
        self.serve_file(PHOTO_DIR / safe, cache=True)

    def serve_file(self, path: Path, cache: bool) -> None:
        try:
            resolved = path.resolve()
        except OSError:
            self.send_error(404)
            return
        allowed_roots = {STATIC_DIR.resolve(), TILE_DIR.resolve(), PHOTO_DIR.resolve()}
        if not any(resolved == root or root in resolved.parents for root in allowed_roots):
            self.send_error(403)
            return
        if not resolved.is_file():
            self.send_error(404)
            return

        size = resolved.stat().st_size
        content_type = mimetypes.guess_type(str(resolved))[0] or "application/octet-stream"
        if resolved.suffix == ".pmtiles":
            content_type = "application/vnd.pmtiles"
        elif resolved.suffix == ".pbf":
            content_type = "application/x-protobuf"
        elif resolved.suffix == ".geojson":
            content_type = "application/geo+json"
        elif resolved.suffix == ".mjs":
            content_type = "text/javascript"

        range_header = self.headers.get("Range")
        start = 0
        end = size - 1
        status = HTTPStatus.OK
        if range_header:
            match = re.match(r"^bytes=(\d*)-(\d*)$", range_header.strip())
            if not match:
                self.send_error(416)
                return
            if match.group(1):
                start = int(match.group(1))
                if match.group(2):
                    end = min(int(match.group(2)), size - 1)
            elif match.group(2):
                start = max(size - int(match.group(2)), 0)
            if start >= size or start > end:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.end_headers()
                return
            status = HTTPStatus.PARTIAL_CONTENT

        length = end - start + 1
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes")
        if cache:
            self.send_header("Cache-Control", "public, max-age=86400")
        else:
            self.send_header("Cache-Control", "no-cache")
        if status == HTTPStatus.PARTIAL_CONTENT:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        if self.command == "HEAD":
            return
        with resolved.open("rb") as fh:
            fh.seek(start)
            remaining = length
            while remaining > 0:
                chunk = fh.read(min(1024 * 256, remaining))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)


def main() -> None:
    parser = argparse.ArgumentParser(description="EIEDN offline field map")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8090)
    args = parser.parse_args()

    init_db()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.daemon_threads = True
    print(f"EIEDN map listening on http://{args.host}:{args.port}/", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
