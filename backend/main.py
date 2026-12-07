"""Local-first community response app using only Python's standard library."""
from __future__ import annotations

import base64
import hashlib
import hmac
import http.cookies
import json
import math
import mimetypes
import os
import queue
import re
import secrets
import sqlite3
import threading
import time
import traceback
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent.parent
PUBLIC = ROOT / "public"


def load_env_file():
    path = ROOT / ".env"
    if not path.exists():
        return
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


load_env_file()
from backend.agents import (  # noqa: E402
    analyze_officer_report,
    clarify_request_with_agent,
    detect_hazard_clearance,
    generate_route_advisory,
    llm_provider_info,
    run_coordinator_graph,
    run_triage_graph,
    synthesize_cluster_alert,
)

DB_PATH = Path(os.getenv("SQLITE_PATH", str(ROOT / "community.sqlite3")))
if not DB_PATH.is_absolute():
    DB_PATH = ROOT / DB_PATH
PORT = int(os.getenv("PORT", "8001"))
HOST = os.getenv("HOST", "127.0.0.1")
SESSION_COOKIE = "community_session"
SCHEMA = """
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users (
 id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
 display_name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('people','food','rescue','hospital','local_officer')),
 is_guest INTEGER NOT NULL DEFAULT 0,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS user_sessions (
 token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 expires_at REAL NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS team_profiles (
 user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 role TEXT NOT NULL, location_label TEXT NOT NULL, latitude REAL NOT NULL, longitude REAL NOT NULL,
 food_people INTEGER NOT NULL DEFAULT 0, rescue_teams INTEGER NOT NULL DEFAULT 0,
 equipment TEXT NOT NULL DEFAULT '[]', ambulances INTEGER NOT NULL DEFAULT 0,
 beds INTEGER NOT NULL DEFAULT 0, doctors INTEGER NOT NULL DEFAULT 0,
 available INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS help_requests (
 id TEXT PRIMARY KEY, requester_id TEXT NOT NULL REFERENCES users(id), raw_message TEXT NOT NULL,
 category TEXT NOT NULL, people_count INTEGER, urgency TEXT NOT NULL DEFAULT 'normal',
 summary TEXT NOT NULL, location_label TEXT NOT NULL, latitude REAL NOT NULL, longitude REAL NOT NULL,
 status TEXT NOT NULL DEFAULT 'triaging', assigned_team_id TEXT REFERENCES users(id),
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS help_requests_requester_idx ON help_requests(requester_id, created_at DESC);
CREATE TABLE IF NOT EXISTS assignments (
 id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES help_requests(id) ON DELETE CASCADE,
 team_id TEXT NOT NULL REFERENCES users(id), status TEXT NOT NULL,
 distance_km REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(request_id,team_id)
);
CREATE INDEX IF NOT EXISTS assignments_team_idx ON assignments(team_id,status,created_at DESC);
CREATE TABLE IF NOT EXISTS notifications (
 id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 event_type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 read_at TEXT
);
CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications(user_id,created_at DESC);
CREATE TABLE IF NOT EXISTS officer_reports (
 id TEXT PRIMARY KEY, officer_id TEXT NOT NULL REFERENCES users(id), raw_message TEXT NOT NULL,
 hazard_type TEXT NOT NULL, severity TEXT NOT NULL, summary TEXT NOT NULL,
 location_label TEXT NOT NULL, latitude REAL NOT NULL, longitude REAL NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS officer_reports_created_idx ON officer_reports(created_at DESC);
"""


def db():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(DB_PATH, timeout=15)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys=ON")
    connection.execute("PRAGMA busy_timeout=15000")
    return connection


with db() as connection:
    connection.executescript(SCHEMA)


def migrate_local_officer_role():
    with db() as connection:
        row = connection.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").fetchone()
        if row is None or "local_officer" in str(row["sql"]):
            return
        connection.commit()
        connection.execute("PRAGMA foreign_keys=OFF")
        try:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute("""CREATE TABLE users_with_officer (
                id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
                display_name TEXT NOT NULL,
                role TEXT NOT NULL CHECK(role IN ('people','food','rescue','hospital','local_officer')),
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )""")
            connection.execute("INSERT INTO users_with_officer SELECT id,email,password_hash,display_name,role,created_at FROM users")
            connection.execute("DROP TABLE users")
            connection.execute("ALTER TABLE users_with_officer RENAME TO users")
            violations = connection.execute("PRAGMA foreign_key_check").fetchall()
            if violations:
                raise RuntimeError("User role migration found broken database references.")
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.execute("PRAGMA foreign_keys=ON")


migrate_local_officer_role()


def migrate_guest_column():
    with db() as connection:
        cols = [row["name"] for row in connection.execute("PRAGMA table_info(users)").fetchall()]
        if "is_guest" not in cols:
            connection.execute("ALTER TABLE users ADD COLUMN is_guest INTEGER NOT NULL DEFAULT 0")


migrate_guest_column()


def migrate_rescue_type_column():
    """Add rescue_type column to help_requests if missing."""
    with db() as connection:
        cols = [row["name"] for row in connection.execute("PRAGMA table_info(help_requests)").fetchall()]
        if "rescue_type" not in cols:
            connection.execute("ALTER TABLE help_requests ADD COLUMN rescue_type TEXT")
            print("Migration: added rescue_type column to help_requests", flush=True)


migrate_rescue_type_column()


def migrate_assignment_columns():
    """Add doctors_reserved and ambulance_dispatched columns to assignments if missing."""
    with db() as connection:
        cols = [row["name"] for row in connection.execute("PRAGMA table_info(assignments)").fetchall()]
        if "doctors_reserved" not in cols:
            connection.execute("ALTER TABLE assignments ADD COLUMN doctors_reserved INTEGER NOT NULL DEFAULT 0")
            print("Migration: added doctors_reserved column to assignments", flush=True)
        if "ambulance_dispatched" not in cols:
            connection.execute("ALTER TABLE assignments ADD COLUMN ambulance_dispatched INTEGER NOT NULL DEFAULT 0")
            print("Migration: added ambulance_dispatched column to assignments", flush=True)


migrate_assignment_columns()


def migrate_route_advisories_columns():
    """Add route_advisories column to assignments and help_requests if missing."""
    with db() as connection:
        assign_cols = [row["name"] for row in connection.execute("PRAGMA table_info(assignments)").fetchall()]
        if "route_advisories" not in assign_cols:
            connection.execute("ALTER TABLE assignments ADD COLUMN route_advisories TEXT")
            print("Migration: added route_advisories column to assignments", flush=True)
        req_cols = [row["name"] for row in connection.execute("PRAGMA table_info(help_requests)").fetchall()]
        if "route_advisories" not in req_cols:
            connection.execute("ALTER TABLE help_requests ADD COLUMN route_advisories TEXT")
            print("Migration: added route_advisories column to help_requests", flush=True)


migrate_route_advisories_columns()


def migrate_agentic_columns():
    """Add schema extensions for LangGraph split assignments, clarification chat, cluster alerts, and hazard lifecycle."""
    with db() as connection:
        req_cols = [row["name"] for row in connection.execute("PRAGMA table_info(help_requests)").fetchall()]
        if "clarification_question" not in req_cols:
            connection.execute("ALTER TABLE help_requests ADD COLUMN clarification_question TEXT")
        if "parent_request_id" not in req_cols:
            connection.execute("ALTER TABLE help_requests ADD COLUMN parent_request_id TEXT")
        if "agent_notes" not in req_cols:
            connection.execute("ALTER TABLE help_requests ADD COLUMN agent_notes TEXT")

        assign_cols = [row["name"] for row in connection.execute("PRAGMA table_info(assignments)").fetchall()]
        if "allocated_count" not in assign_cols:
            connection.execute("ALTER TABLE assignments ADD COLUMN allocated_count INTEGER NOT NULL DEFAULT 0")

        off_cols = [row["name"] for row in connection.execute("PRAGMA table_info(officer_reports)").fetchall()]
        if "status" not in off_cols:
            connection.execute("ALTER TABLE officer_reports ADD COLUMN status TEXT NOT NULL DEFAULT 'active'")
        if "cleared_at" not in off_cols:
            connection.execute("ALTER TABLE officer_reports ADD COLUMN cleared_at TEXT")
        if "cleared_by" not in off_cols:
            connection.execute("ALTER TABLE officer_reports ADD COLUMN cleared_by TEXT")
        if "stale_prompted" not in off_cols:
            connection.execute("ALTER TABLE officer_reports ADD COLUMN stale_prompted INTEGER NOT NULL DEFAULT 0")

        connection.execute("""CREATE TABLE IF NOT EXISTS cluster_alerts (
            id TEXT PRIMARY KEY,
            location_label TEXT NOT NULL,
            latitude REAL NOT NULL,
            longitude REAL NOT NULL,
            report_count INTEGER NOT NULL,
            summary TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )""")


migrate_agentic_columns()

APPROVED_ROLES = {"people", "food", "rescue", "hospital", "local_officer"}
PROVIDER_ROLES = {"food", "rescue", "hospital"}
subscribers: dict[str, list[dict]] = {}
subscribers_lock = threading.Lock()


class AppError(Exception):
    def __init__(self, status: int, detail: str):
        self.status = status
        self.detail = detail


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def user_json(user: dict) -> dict:
    return {
        "id": str(user["id"]),
        "email": user["email"],
        "displayName": user["display_name"],
        "role": user["role"],
        "isGuest": bool(user.get("is_guest", 0)),
    }


def password_hash(password: str, salt: bytes | None = None) -> str:
    salt = salt or secrets.token_bytes(16)
    derived = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=2**14, r=8, p=1, dklen=32)
    return f"scrypt${salt.hex()}${derived.hex()}"


DUMMY_PASSWORD_HASH = password_hash("dummy-constant-time-verification")


def password_matches(password: str, stored: str) -> bool:
    try:
        scheme, salt_hex, derived_hex = stored.split("$", 2)
        if scheme != "scrypt":
            return False
        return hmac.compare_digest(password_hash(password, bytes.fromhex(salt_hex)).split("$")[-1], derived_hex)
    except (ValueError, TypeError):
        return False


def notify(user_id: str, event_type: str, payload: dict):
    event = {"id": secrets.token_hex(16), "type": event_type, "payload": payload, "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    with db() as connection:
        connection.execute("INSERT INTO notifications(id,user_id,event_type,payload) VALUES(?,?,?,?)", (event["id"], user_id, event_type, json.dumps(payload)))
    with subscribers_lock:
        entries = list(subscribers.get(user_id, ()))
    for entry in entries:
        event_queue = entry["queue"]
        try:
            event_queue.put_nowait(event)
        except queue.Full:
            try:
                event_queue.get_nowait()
                event_queue.put_nowait(event)
            except queue.Empty:
                pass


def close_session_streams(t_hash: str):
    """Signal any active SSE connections authenticated with this session hash to close."""
    with subscribers_lock:
        for entries in subscribers.values():
            for entry in entries:
                if entry["token_hash"] == t_hash:
                    entry["closed"].set()
                    try:
                        entry["queue"].put_nowait(None)
                    except queue.Full:
                        pass


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    radius = 6371.0088
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    d_phi, d_lambda = math.radians(lat2 - lat1), math.radians(lon2 - lon1)
    value = math.sin(d_phi / 2) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(d_lambda / 2) ** 2
    return 2 * radius * math.atan2(math.sqrt(value), math.sqrt(1 - value))


# ---------------------------------------------------------------------------
#  Wayanad Landmark Gazetteer — known places with lat/lon
# ---------------------------------------------------------------------------
WAYANAD_LANDMARKS: dict[str, tuple[float, float]] = {
    # Major towns
    "kalpetta":          (11.6090, 76.0830),
    "sulthan bathery":   (11.6598, 76.2567),
    "sultan bathery":    (11.6598, 76.2567),
    "mananthavady":      (11.8030, 76.0000),
    "manandavadi":       (11.8030, 76.0000),
    "vythiri":           (11.5370, 76.0410),

    # Disaster-affected / key villages
    "meppadi":           (11.5550, 76.1310),
    "chooralmala":       (11.5230, 76.0780),
    "mundakkai":         (11.5180, 76.0650),
    "puthumala":         (11.5300, 76.0900),
    "attamala":          (11.5250, 76.0750),
    "vellarimala":       (11.5100, 76.0600),
    "noolpuzha":         (11.7400, 76.3100),
    "pulpally":          (11.7900, 76.1700),
    "panamaram":         (11.7400, 76.0700),
    "meenangadi":        (11.6600, 76.1500),
    "ambalavayal":       (11.6300, 76.2100),
    "pozhuthana":        (11.5800, 76.0600),
    "kaniyambetta":      (11.6500, 76.1200),
    "chundale":          (11.6100, 76.2000),
    "poothadi":          (11.6900, 76.0500),
    "thirunelli":        (11.9100, 76.0700),
    "thariyode":         (11.5400, 76.1100),
    "rippon":            (11.6600, 76.0700),
    "kambalakkad":       (11.6200, 76.1200),
    "pinangode":         (11.6200, 76.0400),
    "kenichira":         (11.7200, 76.1000),
    "thondernad":        (11.7800, 75.9800),
    "edavaka":           (11.8100, 76.0700),
    "padinjarathara":    (11.7100, 75.9500),
    "vengappally":       (11.5700, 76.0300),
    "lakkidi":           (11.5100, 76.0300),
    "chethalayam":       (11.6100, 76.3000),
    "bathery":           (11.6598, 76.2567),
    "muttil":            (11.5900, 76.1200),

    # Landmarks / institutions
    "wayanad district hospital":     (11.6100, 76.0800),
    "kalpetta district hospital":    (11.6100, 76.0800),
    "bathery taluk hospital":        (11.6600, 76.2600),
    "mananthavady hospital":         (11.8000, 76.0000),
    "meppadi grama panchayat":       (11.5550, 76.1310),
    "chooralmala gup school":        (11.5230, 76.0780),
    "st marys church meppadi":       (11.5540, 76.1300),
    "st josephs church kalpetta":    (11.6080, 76.0820),
    "wayanad bus stand":             (11.6090, 76.0830),
    "kalpetta bus stand":            (11.6085, 76.0835),
    "sulthan bathery bus stand":     (11.6600, 76.2560),
    "bathery bus stand":             (11.6600, 76.2560),
    "mananthavady bus stand":        (11.8020, 76.0010),
    "wayanad collectorate":          (11.6090, 76.0830),
    "vythiri resort":                (11.5370, 76.0410),
    "edakkal caves":                 (11.6300, 76.2200),
    "banasura dam":                  (11.6700, 75.9700),
    "banasura sagar":                (11.6700, 75.9700),
    "pookode lake":                  (11.5500, 76.0200),
    "kuruva island":                 (11.8000, 76.0900),
    "phantom rock":                  (11.6400, 76.2400),
    "soochipara falls":              (11.5100, 76.0800),
    "meenmutty falls":               (11.5300, 76.0400),
    "chembra peak":                  (11.5500, 76.0700),
    "neelimala":                     (11.5100, 76.0400),

    # Bridges / junctions
    "meppadi bridge":                (11.5542, 76.1298),
    "meppadi junction":              (11.5550, 76.1310),
    "chooralmala bridge":            (11.5230, 76.0780),
    "mundakkai bridge":              (11.5180, 76.0650),
    "panamaram bridge":              (11.7400, 76.0700),
    "vythiri bridge":                (11.5365, 76.0402),
    "kalpetta bypass":               (11.6105, 76.0852),
    "kambalakkad junction":          (11.6200, 76.1200),
    "chundale junction":             (11.6100, 76.2000),
    "ambalavayal junction":          (11.6300, 76.2100),

    # Nearby areas outside Wayanad (edge cases)
    "kozhikode":         (11.2588, 75.7804),
    "calicut":           (11.2588, 75.7804),
    "nilambur":          (11.2800, 76.2300),
    "mysore":            (12.2958, 76.6394),
    "mysuru":            (12.2958, 76.6394),
    "kannur":            (11.8745, 75.3704),
    "malappuram":        (11.0510, 76.0711),
}


def geocode_landmark(text: str) -> tuple[float, float] | None:
    """Resolve a natural-language location to (lat, lon) using the local gazetteer + Groq fallback."""
    if not text or not text.strip():
        return None
    normalised = text.lower().strip()

    # 1. Exact / substring match against gazetteer
    best_match = None
    best_len = 0
    for name, coords in WAYANAD_LANDMARKS.items():
        if name in normalised and len(name) > best_len:
            best_match = coords
            best_len = len(name)
    if best_match:
        return best_match

    # 2. Groq (openai/gpt-oss-120b) fallback for unknown places
    from urllib.request import Request, urlopen

    groq_key = os.getenv("GROQ_API_KEY", "").strip()
    if not groq_key:
        return None

    groq_model = os.getenv("GROQ_MODEL", "openai/gpt-oss-120b").strip() or "openai/gpt-oss-120b"
    groq_body = {
        "model": groq_model,
        "temperature": 0,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": 'Return JSON {"latitude": number, "longitude": number} for Wayanad, Kerala locations. Fallback center: 11.6854, 76.1320.'},
            {"role": "user", "content": f"Location in or near Wayanad district, Kerala, India: \"{text}\""},
        ],
    }
    greq = Request(
        "https://api.groq.com/openai/v1/chat/completions",
        data=json.dumps(groq_body).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {groq_key}", "User-Agent": "CommunitySupport/1.0"},
        method="POST",
    )
    try:
        with urlopen(greq, timeout=15) as resp:
            parsed = json.loads(json.loads(resp.read())["choices"][0]["message"]["content"])
        lat, lon = float(parsed["latitude"]), float(parsed["longitude"])
        if math.isfinite(lat) and math.isfinite(lon) and -90 <= lat <= 90 and -180 <= lon <= 180:
            return (lat, lon)
    except Exception as error:
        print(f"Geocode Groq fallback error: {error}", flush=True)
    return None


DEFAULT_GEMINI_VOICE_MODEL = "gemini-3.5-flash"
DEFAULT_GEMINI_TRANSCRIBE_MODEL = "gemini-3.5-flash"
_BCP47_LANGUAGE_MAP = {
    "en": "en-IN",
    "english": "en-IN",
    "ml": "ml-IN",
    "malayalam": "ml-IN",
    "ta": "ta-IN",
    "tamil": "ta-IN",
    "hi": "hi-IN",
    "hindi": "hi-IN",
    "kn": "kn-IN",
    "kannada": "kn-IN",
    "te": "te-IN",
    "telugu": "te-IN",
    "bn": "bn-IN",
    "bengali": "bn-IN",
    "mr": "mr-IN",
    "marathi": "mr-IN",
    "gu": "gu-IN",
    "gujarati": "gu-IN",
    "pa": "pa-IN",
    "punjabi": "pa-IN",
    "ur": "ur-IN",
    "urdu": "ur-IN",
}


def normalize_voice_language(code: str | None) -> str:
    """Normalize a returned language code or name to a BCP-47 locale tag."""
    raw = str(code or "").strip().replace("_", "-")
    if not raw:
        return "en-IN"
    if "-" in raw:
        lang, region = raw.split("-", 1)
        return f"{lang.lower()}-{region.upper()}"
    return _BCP47_LANGUAGE_MAP.get(raw.lower(), raw.lower())


def _dedupe_models(models: list[str]) -> list[str]:
    """Preserve order while removing empty and duplicate model IDs."""
    seen: set[str] = set()
    ordered: list[str] = []
    for m in models:
        name = (m or "").strip()
        if name and name not in seen:
            seen.add(name)
            ordered.append(name)
    return ordered


def _gemini_voice_chat_models() -> list[str]:
    """Return ordered multilingual Gemini chat models (primary + fallback)."""
    configured = os.getenv("GEMINI_VOICE_MODEL", "").strip() or os.getenv("GEMINI_MODEL", "").strip()
    return _dedupe_models([configured or DEFAULT_GEMINI_VOICE_MODEL, "gemini-3.6-flash", "gemini-3.5-flash-lite"])


def _gemini_transcribe_models() -> list[str]:
    """Return ordered multilingual Gemini speech-to-text models (primary + fast fallback)."""
    configured = (
        os.getenv("GEMINI_TRANSCRIBE_MODEL", "").strip()
        or os.getenv("GEMINI_VOICE_MODEL", "").strip()
        or os.getenv("GEMINI_MODEL", "").strip()
    )
    return _dedupe_models([configured or DEFAULT_GEMINI_TRANSCRIBE_MODEL, "gemini-flash-lite-latest", "gemini-3.5-flash-lite"])


def _call_gemini_generate(model: str, body: dict, gemini_key: str, timeout: int = 30) -> dict:
    """Invoke Gemini v1beta generateContent and return parsed JSON."""
    from urllib.request import Request, urlopen

    req = Request(
        f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "x-goog-api-key": gemini_key,
        },
        method="POST",
    )
    with urlopen(req, timeout=timeout) as response:
        return json.loads(response.read())


def transcribe_audio(audio_b64: str, mime_type: str = "audio/webm") -> str:
    """Transcribe spoken audio across 85+ languages via Google Gemini (`GEMINI_API_KEY` for voice only)."""
    from urllib.error import HTTPError, URLError

    gemini_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not gemini_key:
        raise AppError(503, "Voice transcription is unavailable: configure GEMINI_API_KEY.")

    last_error: Exception | None = None
    for voice_model in _gemini_transcribe_models():
        audio_part = {"inline_data": {"mime_type": mime_type, "data": audio_b64}}
        if "transcribe" in voice_model.lower():
            # Dedicated ASR models natively auto-detect 85+ locales and return empty content on silence.
            body = {"contents": [{"parts": [audio_part]}]}
        else:
            body = {
                "contents": [{
                    "parts": [
                        {
                            "text": (
                                "Transcribe this audio recording accurately in whatever language or mix of languages is spoken "
                                "(English, Malayalam, Tamil, Hindi, Kannada, Telugu, or any other language), preserving "
                                "Wayanad place names and numbers accurately. "
                                "Return ONLY the spoken words as plain text with no commentary. "
                                "If the recording is silent, static, or has no intelligible speech, return an empty string."
                            )
                        },
                        audio_part,
                    ]
                }],
                "generationConfig": {"temperature": 0.0},
            }
        try:
            result = _call_gemini_generate(voice_model, body, gemini_key, timeout=12)
            parts = (result.get("candidates") or [{}])[0].get("content", {}).get("parts", [])
            text = " ".join(
                str(p.get("text") or (p.get("audioTranscription") or {}).get("text") or "")
                for p in parts
            ).strip()
            if re.fullmatch(r"[\[(]?\s*(silence|no speech|inaudible|none|empty)\s*[\])]?\.?", text, re.IGNORECASE):
                return ""
            return text
        except (HTTPError, URLError, TimeoutError) as error:
            print(f"Gemini voice transcription error ({voice_model}): {error}", flush=True)
            last_error = error
        except (KeyError, IndexError, TypeError, json.JSONDecodeError) as error:
            print(f"Gemini voice parse error ({voice_model}): {error}", flush=True)
            raise AppError(502, "Could not read the transcription result. Please try again.")

    if last_error:
        raise AppError(503, "Voice transcription is temporarily unavailable. Please type your request instead.")
    return ""


def _fallback_voice_chat_turn(history: list[dict]) -> dict:
    """Slot-filling voice fallback when GEMINI_API_KEY is unset or unavailable."""
    from backend.agents import _fallback as triage_fallback

    combined_user = " ".join(
        str(e.get("text") or "") for e in history if e.get("role") == "user"
    ).strip()
    triage = triage_fallback(combined_user)
    category = triage["category"] if triage["category"] in {"food", "rescue", "hospital"} else None
    people_count = triage["people_count"] if triage["people_count"] >= 1 else None
    urgency = triage["urgency"]

    location = None
    lower = combined_user.lower()
    best_len = 0
    for name in WAYANAD_LANDMARKS:
        if name in lower and len(name) > best_len:
            location = name.title()
            best_len = len(name)
    if not location:
        m = re.search(r"\b(?:at|near|in|from|to)\s+([a-zA-Z0-9\s]{3,40})", combined_user, re.IGNORECASE)
        if m:
            location = m.group(1).strip(" .,!?")

    complete = bool(category and location and people_count)
    if complete:
        reply = f"Got it — {category} help for {people_count} people at {location}."
    elif not category:
        reply = "What kind of help do you need: food, rescue, or hospital?"
    elif not location:
        reply = f"Got it, {category} help. Where are you located?"
    else:
        reply = f"Okay, {category} help near {location}. How many people need help?"

    return {
        "reply": reply,
        "language": "en-IN",
        "category": category,
        "location": location,
        "people_count": people_count,
        "urgency": urgency,
        "complete": complete,
    }


def voice_chat_turn(history: list[dict]) -> dict:
    """Multi-turn multilingual voice conversation powered by Google Gemini (`GEMINI_API_KEY` for voice only), with local fallback."""
    from urllib.error import HTTPError, URLError

    gemini_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not gemini_key:
        return _fallback_voice_chat_turn(history)

    system_prompt = (
        "You are a multilingual voice assistant for a community disaster-response helpline in Wayanad, Kerala. "
        "You are on a phone call with someone who needs help. Speak naturally and briefly like a real call-center operator. "
        "Your job is to collect THREE things from the caller:\n"
        "1. **category**: what kind of help — food, rescue, or hospital\n"
        "2. **location**: where they are (landmark, village, road name)\n"
        "3. **people_count**: how many people need help (must be a number >= 1)\n\n"
        "Rules:\n"
        "- **LANGUAGE MATCHING (CRITICAL)**: Detect whatever language the caller is speaking (English, Malayalam, Tamil, Hindi, Kannada, Telugu, Bengali, Marathi, Arabic, or any other language — including code-mixed speech like Tanglish/Manglish/Hinglish). "
        "ALWAYS reply in the SAME language and script (natural spoken phrasing) that the caller used. "
        "Set the 'language' field to a full BCP-47 locale code such as 'ta-IN', 'ml-IN', 'hi-IN', 'en-IN', 'kn-IN', 'te-IN', 'bn-IN', 'mr-IN', etc.\n"
        "- If the caller mentions enough info in one sentence, extract everything at once.\n"
        "- If anything is missing, ask ONE short follow-up question for the most important missing field in the caller's language.\n"
        "- Keep your replies under 2 sentences. Sound warm and urgent like an emergency operator.\n"
        "- When you detect urgency words (trapped, bleeding, drowning, critical, or equivalents in any language), set urgency to 'critical' or 'urgent'.\n"
        "- Do NOT ask for confirmation once you have all three fields — just mark complete.\n"
        "- Set complete=true ONLY when category, location, AND people_count are all filled."
    )

    contents = [
        {"role": "user" if entry.get("role") == "user" else "model", "parts": [{"text": str(entry["text"])}]}
        for entry in history
    ]
    gbody = {
        "systemInstruction": {"parts": [{"text": system_prompt}]},
        "contents": contents,
        "generationConfig": {
            "temperature": 0.2,
            "responseMimeType": "application/json",
            "responseSchema": {
                "type": "OBJECT",
                "properties": {
                    "reply": {"type": "STRING"},
                    "language": {"type": "STRING"},
                    "category": {"type": "STRING", "enum": ["food", "rescue", "hospital"], "nullable": True},
                    "location": {"type": "STRING", "nullable": True},
                    "people_count": {"type": "INTEGER", "nullable": True},
                    "urgency": {"type": "STRING", "enum": ["normal", "urgent", "critical"]},
                    "complete": {"type": "BOOLEAN"},
                },
                "required": ["reply", "language", "urgency", "complete"],
            },
        },
    }
    for voice_model in _gemini_voice_chat_models():
        try:
            resp = _call_gemini_generate(voice_model, gbody, gemini_key, timeout=15)
            raw_json = resp["candidates"][0]["content"]["parts"][0]["text"]
            parsed = json.loads(raw_json)
            parsed.setdefault("reply", "I didn't catch that. Could you repeat?")
            parsed["language"] = normalize_voice_language(parsed.get("language"))
            parsed.setdefault("complete", False)
            parsed.setdefault("urgency", "normal")
            if parsed.get("people_count") is not None:
                parsed["people_count"] = max(0, int(parsed["people_count"]))
            return parsed
        except (HTTPError, URLError, TimeoutError) as error:
            print(f"Voice chat Gemini error ({voice_model}): {error}", flush=True)
        except (KeyError, IndexError, TypeError, ValueError, json.JSONDecodeError) as error:
            print(f"Voice chat Gemini parse error ({voice_model}): {error}", flush=True)
            return _fallback_voice_chat_turn(history)

    return _fallback_voice_chat_turn(history)


RESCUE_EQUIPMENT_REQUIRED: dict[str, str | None] = {
    "flood": "Boats",
    "structural": "Rescue Radar",
    "stranded": None,
    "other": None,
}


PEOPLE_HAZARD_RE = re.compile(
    r"\b(rock ?fall|rockslide|land ?slide|mudslide|flood|flooding|road ?block|roadblock|blocked|"
    r"bridge\s+(?:collaps|wash|damag|block|broke)\w*|(?:collaps|wash|damag|block|broken)\w*\s+bridge|"
    r"debris|collapse|fallen tree|submerge)\b",
    re.IGNORECASE,
)


def _parse_advisories(raw: str | None) -> list[dict]:
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, list) else []
    except (json.JSONDecodeError, TypeError):
        return []


def check_route_hazards(lat: float, lon: float, radius_km: float = 5.0, exclude_request_id: str | None = None) -> list[dict]:
    """Find nearby active/clearing officer hazard reports and hazard-mentioning people requests within radius_km."""
    with db() as connection:
        officer_rows = connection.execute(
            "SELECT id, hazard_type, severity, summary, location_label, latitude, longitude, COALESCE(status, 'active') AS status, created_at "
            "FROM officer_reports WHERE COALESCE(status, 'active') IN ('active', 'clearing') "
            "ORDER BY created_at DESC LIMIT 200"
        ).fetchall()
        people_rows = connection.execute(
            "SELECT id, raw_message, summary, urgency, location_label, latitude, longitude, created_at "
            "FROM help_requests WHERE status != 'completed' ORDER BY created_at DESC LIMIT 200"
        ).fetchall()

    hazards = []
    for report in officer_rows:
        dist = haversine_km(lat, lon, report["latitude"], report["longitude"])
        if dist <= radius_km:
            hazards.append({
                "id": report["id"],
                "source": "officer",
                "status": report["status"],
                "hazard_type": report["hazard_type"],
                "severity": report["severity"],
                "summary": report["summary"],
                "location_label": report["location_label"],
                "latitude": report["latitude"],
                "longitude": report["longitude"],
                "distance_km": round(dist, 2),
                "reported_at": report["created_at"],
            })

    urgency_to_severity = {"critical": "critical", "urgent": "high", "normal": "medium"}
    for req in people_rows:
        if exclude_request_id and req["id"] == exclude_request_id:
            continue
        text = f"{req['raw_message']} {req['summary']}"
        match = PEOPLE_HAZARD_RE.search(text)
        if not match:
            continue
        dist = haversine_km(lat, lon, req["latitude"], req["longitude"])
        if dist <= radius_km:
            kw = match.group(1).lower().replace(" ", "")
            if "rock" in kw:
                h_type = "rockfall"
            elif "land" in kw or "mud" in kw:
                h_type = "landslide"
            elif "flood" in kw or "submerge" in kw:
                h_type = "flood"
            elif "block" in kw or "bridge" in kw or "tree" in kw or "debris" in kw or "collapse" in kw:
                h_type = "road_blockage"
            else:
                h_type = "other"
            hazards.append({
                "id": req["id"],
                "source": "people",
                "status": "active",
                "hazard_type": h_type,
                "severity": urgency_to_severity.get(req["urgency"], "medium"),
                "summary": req["summary"] or req["raw_message"][:160],
                "location_label": req["location_label"],
                "latitude": req["latitude"],
                "longitude": req["longitude"],
                "distance_km": round(dist, 2),
                "reported_at": req["created_at"],
            })

    hazards.sort(key=lambda h: h["distance_km"])
    return hazards


def _hazards_blocking_route(team_lat: float, team_lon: float, req_lat: float, req_lon: float, active_hazards: list[dict]) -> list[dict]:
    """Return active blocking hazards that sit along the corridor between team and request."""
    blocking_types = {"rockfall", "landslide", "flood", "road_blockage"}
    # Planar km projection centered near Wayanad (~11.6 deg N)
    km_per_lat = 111.32
    km_per_lon = 111.32 * math.cos(math.radians((team_lat + req_lat) / 2.0))
    ax, ay = 0.0, 0.0
    bx = (req_lon - team_lon) * km_per_lon
    by = (req_lat - team_lat) * km_per_lat
    seg_len_sq = bx * bx + by * by
    blocking = []
    for h in active_hazards:
        if h.get("hazard_type") not in blocking_types:
            continue
        h_lat = float(h.get("latitude") or 0.0)
        h_lon = float(h.get("longitude") or 0.0)
        if not h_lat and not h_lon:
            continue
        dist_to_req = haversine_km(h_lat, h_lon, req_lat, req_lon)
        dist_to_team = haversine_km(h_lat, h_lon, team_lat, team_lon)
        # If hazard is right at the destination (<150m), every team hits it equally
        if dist_to_req < 0.15:
            continue
        if dist_to_team <= 1.5:
            blocking.append(h)
            continue
        if seg_len_sq <= 0.01:
            continue
        hx = (h_lon - team_lon) * km_per_lon
        hy = (h_lat - team_lat) * km_per_lat
        proj_t = (hx * bx + hy * by) / seg_len_sq
        if 0.02 <= proj_t <= 0.98:
            cx, cy = proj_t * bx, proj_t * by
            perp_km = math.hypot(hx - cx, hy - cy)
            if perp_km <= 1.5:
                blocking.append(h)
    return blocking


def build_route_advisories(category: str, location_label: str, raw_message: str, lat: float, lon: float, exclude_request_id: str | None = None, radius_km: float = 5.0) -> list[dict]:
    """Cross-analyze nearby officer & people reports and attach an actionable suggestion."""
    hazards = check_route_hazards(lat, lon, radius_km=radius_km, exclude_request_id=exclude_request_id)
    if not hazards:
        return []
    suggestion = generate_route_advisory(category, location_label, raw_message, hazards)
    if suggestion:
        hazards[0]["suggestion"] = suggestion
    return hazards


def refresh_active_assignment_advisories(lat: float, lon: float, hazard_type: str, severity: str, exclude_request_id: str | None = None, event_name: str = "route.advisory"):
    """Re-analyze offered/accepted assignments near a hazard change and notify teams."""
    with db() as connection:
        active_rows = connection.execute(
            """SELECT a.id AS assignment_id, a.team_id, a.request_id,
                r.category, r.raw_message, r.location_label, r.latitude, r.longitude
            FROM assignments a JOIN help_requests r ON r.id=a.request_id
            WHERE a.status IN ('offered', 'accepted')"""
        ).fetchall()
    for active in active_rows:
        if exclude_request_id and active["request_id"] == exclude_request_id:
            continue
        if haversine_km(lat, lon, active["latitude"], active["longitude"]) <= 5.0:
            advisories = build_route_advisories(
                active["category"],
                active["location_label"],
                active["raw_message"],
                active["latitude"],
                active["longitude"],
                exclude_request_id=active["request_id"],
            )
            advisories_json = json.dumps(advisories)
            with db() as connection:
                connection.execute("UPDATE assignments SET route_advisories=?, updated_at=CURRENT_TIMESTAMP WHERE id=?", (advisories_json, active["assignment_id"]))
                connection.execute("UPDATE help_requests SET route_advisories=?, updated_at=CURRENT_TIMESTAMP WHERE id=?", (advisories_json, active["request_id"]))
            suggestion = advisories[0].get("suggestion", "") if advisories else ""
            notify(active["team_id"], event_name, {
                "assignmentId": active["assignment_id"],
                "requestId": active["request_id"],
                "locationLabel": active["location_label"],
                "hazardType": hazard_type,
                "severity": severity,
                "suggestion": suggestion,
                "routeAdvisories": advisories,
            })


def clear_matching_hazards(lat: float, lon: float, cleared_by: str, radius_km: float = 3.0) -> list[dict]:
    """Mark active/clearing officer hazards within radius_km as cleared and refresh team advisories."""
    with db() as connection:
        rows = connection.execute(
            "SELECT id, hazard_type, severity, location_label, latitude, longitude FROM officer_reports "
            "WHERE COALESCE(status, 'active') IN ('active', 'clearing')"
        ).fetchall()
        cleared = []
        for r in rows:
            if haversine_km(lat, lon, r["latitude"], r["longitude"]) <= radius_km:
                connection.execute(
                    "UPDATE officer_reports SET status='cleared', cleared_at=CURRENT_TIMESTAMP, cleared_by=? WHERE id=?",
                    (cleared_by, r["id"]),
                )
                cleared.append(dict(r))
        officer_ids = [row["id"] for row in connection.execute("SELECT id FROM users WHERE role='local_officer'").fetchall()]
    for item in cleared:
        for oid in officer_ids:
            notify(oid, "hazard.cleared", {
                "reportId": item["id"],
                "hazardType": item["hazard_type"],
                "locationLabel": item["location_label"],
                "status": "cleared",
            })
        refresh_active_assignment_advisories(
            item["latitude"], item["longitude"], item["hazard_type"], "low", event_name="hazard.cleared"
        )
    return cleared


def _doctors_needed(urgency: str, people_count: int) -> int:
    """Calculate doctors needed based on urgency and patient count."""
    if urgency == "critical":
        return max(1, people_count)
    if urgency == "urgent":
        return max(1, math.ceil(people_count / 3))
    return 1


def _restore_assignment_capacity(connection: sqlite3.Connection, assignment_row: sqlite3.Row, req_row: sqlite3.Row | None):
    """Restore food/bed/doctor/ambulance/rescue capacity reserved by an assignment."""
    if req_row is None:
        return
    cap_category = req_row["category"]
    cap_count = assignment_row["allocated_count"] or req_row["people_count"] or 0
    team_id = assignment_row["team_id"]
    if cap_category == "food" and cap_count > 0:
        connection.execute("UPDATE team_profiles SET food_people = food_people + ?, updated_at=CURRENT_TIMESTAMP WHERE user_id=?", (cap_count, team_id))
    elif cap_category == "hospital":
        docs_reserved = assignment_row["doctors_reserved"] or 0
        if cap_count > 0:
            connection.execute("UPDATE team_profiles SET beds = beds + ?, updated_at=CURRENT_TIMESTAMP WHERE user_id=?", (cap_count, team_id))
        if docs_reserved > 0:
            connection.execute("UPDATE team_profiles SET doctors = doctors + ?, updated_at=CURRENT_TIMESTAMP WHERE user_id=?", (docs_reserved, team_id))
        if assignment_row["ambulance_dispatched"]:
            connection.execute("UPDATE team_profiles SET ambulances = ambulances + 1, updated_at=CURRENT_TIMESTAMP WHERE user_id=?", (team_id,))
    elif cap_category == "rescue":
        connection.execute("UPDATE team_profiles SET rescue_teams = rescue_teams + 1, updated_at=CURRENT_TIMESTAMP WHERE user_id=?", (team_id,))


def dispatch_request(request_id: str) -> dict:
    """Dispatch a help request via the LangGraph tool-calling coordinator."""
    with db() as connection:
        request = connection.execute("SELECT * FROM help_requests WHERE id=?", (request_id,)).fetchone()
        if request is None:
            return {"status": "missing_request"}
        req_dict = dict(request)
        already_covered = connection.execute(
            "SELECT COALESCE(SUM(CASE WHEN allocated_count > 0 THEN allocated_count ELSE ? END), 0) AS covered "
            "FROM assignments WHERE request_id=? AND status IN ('offered','accepted','completed')",
            (req_dict.get("people_count") or 0, request_id),
        ).fetchone()["covered"]

    total_needed = int(req_dict.get("people_count") or 0)
    remaining_needed = max(0, total_needed - int(already_covered or 0)) if total_needed > 0 else 0
    if req_dict["category"] in {"food", "rescue", "hospital"} and total_needed > 0 and remaining_needed <= 0:
        return {"status": req_dict["status"]}

    req_dict["request_id"] = request_id
    req_dict["people_count"] = remaining_needed if remaining_needed > 0 else total_needed
    urgency = req_dict.get("urgency") or "normal"
    rescue_type = req_dict.get("rescue_type") or "other"

    def _tool_get_nearby_hazards(lat: float, lon: float, radius_km: float = 5.0) -> list[dict]:
        return check_route_hazards(float(lat), float(lon), radius_km=float(radius_km), exclude_request_id=request_id)

    def _tool_get_available_teams(role: str, lat: float, lon: float) -> list[dict]:
        req_lat, req_lon = float(lat), float(lon)
        need = int(req_dict["people_count"] or 0)
        with db() as connection:
            team_rows = connection.execute(
                """SELECT p.*,u.display_name FROM team_profiles p JOIN users u ON u.id=p.user_id
                WHERE p.role=? AND p.available=1
                AND NOT EXISTS(SELECT 1 FROM assignments a WHERE a.request_id=? AND a.team_id=p.user_id)""",
                (role, request_id),
            ).fetchall()
            active_hazards = [
                {
                    "id": r["id"],
                    "hazard_type": r["hazard_type"],
                    "severity": r["severity"],
                    "summary": r["summary"],
                    "location_label": r["location_label"],
                    "latitude": r["latitude"],
                    "longitude": r["longitude"],
                }
                for r in connection.execute(
                    "SELECT id, hazard_type, severity, summary, location_label, latitude, longitude "
                    "FROM officer_reports WHERE COALESCE(status,'active') IN ('active','clearing')"
                ).fetchall()
            ]
            candidates = []
            for row in team_rows:
                item = dict(row)
                item["distance_km"] = round(haversine_km(req_lat, req_lon, row["latitude"], row["longitude"]), 2)
                active_count = connection.execute(
                    "SELECT COUNT(*) AS cnt FROM assignments WHERE team_id=? AND status IN ('offered','accepted')",
                    (row["user_id"],),
                ).fetchone()["cnt"]
                item["active_count"] = active_count

                if role == "food":
                    avail = int(row["food_people"] or 0)
                    if avail <= 0:
                        continue
                    item["max_allocatable"] = avail
                    item["can_cover_full"] = avail >= need
                elif role == "hospital":
                    beds = int(row["beds"] or 0)
                    docs = int(row["doctors"] or 0)
                    if beds <= 0 or docs < 1:
                        continue
                    # Determine maximum patients this hospital can take given both beds & doctor ratio
                    if urgency == "critical":
                        max_by_docs = docs
                    elif urgency == "urgent":
                        max_by_docs = docs * 3
                    else:
                        max_by_docs = beds
                    max_cap = min(beds, max_by_docs)
                    if max_cap <= 0:
                        continue
                    item["max_allocatable"] = max_cap
                    item["can_cover_full"] = beds >= need and docs >= _doctors_needed(urgency, need)
                elif role == "rescue":
                    if int(row["rescue_teams"] or 0) < 1:
                        continue
                    required_equip = RESCUE_EQUIPMENT_REQUIRED.get(rescue_type)
                    if required_equip:
                        try:
                            team_equipment = json.loads(row["equipment"] or "[]")
                        except (json.JSONDecodeError, TypeError):
                            team_equipment = []
                        if required_equip not in team_equipment:
                            continue
                    item["max_allocatable"] = max(1, need)
                    item["can_cover_full"] = True
                else:
                    continue

                blocking = _hazards_blocking_route(row["latitude"], row["longitude"], req_lat, req_lon, active_hazards)
                item["route_blocked"] = bool(blocking)
                item["blocking_hazards"] = [
                    {"hazard_type": b["hazard_type"], "location_label": b["location_label"], "summary": b["summary"]}
                    for b in blocking
                ]
                candidates.append(item)

        if role == "hospital" and urgency == "critical":
            candidates.sort(key=lambda t: (t["route_blocked"], -t["doctors"], t["distance_km"]))
        else:
            candidates.sort(key=lambda t: (t["route_blocked"], t["distance_km"], t["active_count"]))
        return candidates

    def _tool_split_and_assign(req_id_arg: str, team_allocations: list[dict], note: str = "") -> dict:
        if not team_allocations:
            return {"status": "unmatched"}
        role = req_dict["category"]
        advisories = build_route_advisories(
            role,
            req_dict["location_label"],
            req_dict["raw_message"],
            req_dict["latitude"],
            req_dict["longitude"],
            exclude_request_id=req_id_arg,
        )
        advisories_json = json.dumps(advisories)
        created_items = []
        with db() as connection:
            for alloc in team_allocations:
                tid = str(alloc.get("team_id") or "")
                amount = int(alloc.get("allocated_count") or 0)
                if not tid or amount <= 0:
                    continue
                prof = connection.execute(
                    "SELECT p.*, u.display_name FROM team_profiles p JOIN users u ON u.id=p.user_id WHERE p.user_id=? AND p.role=? AND p.available=1",
                    (tid, role),
                ).fetchone()
                if prof is None:
                    continue
                if role == "food" and prof["food_people"] < amount:
                    continue
                docs_reserved = 0
                if role == "hospital":
                    docs_reserved = _doctors_needed(urgency, amount)
                    if prof["beds"] < amount or prof["doctors"] < docs_reserved:
                        continue
                    connection.execute(
                        "UPDATE team_profiles SET beds = beds - ?, doctors = doctors - ?, updated_at=CURRENT_TIMESTAMP WHERE user_id=?",
                        (amount, docs_reserved, tid),
                    )
                elif role == "food":
                    connection.execute(
                        "UPDATE team_profiles SET food_people = food_people - ?, updated_at=CURRENT_TIMESTAMP WHERE user_id=?",
                        (amount, tid),
                    )
                elif role == "rescue":
                    if prof["rescue_teams"] < 1:
                        continue
                    connection.execute(
                        "UPDATE team_profiles SET rescue_teams = rescue_teams - 1, updated_at=CURRENT_TIMESTAMP WHERE user_id=?",
                        (tid,),
                    )

                aid = secrets.token_hex(16)
                dist_km = haversine_km(req_dict["latitude"], req_dict["longitude"], prof["latitude"], prof["longitude"])
                connection.execute(
                    "INSERT INTO assignments(id,request_id,team_id,status,distance_km,doctors_reserved,allocated_count,route_advisories) VALUES(?,?,?,'offered',?,?,?,?)",
                    (aid, req_id_arg, tid, dist_km, docs_reserved, amount, advisories_json),
                )
                created_items.append({
                    "assignment_id": aid,
                    "team_id": tid,
                    "team_name": prof["display_name"],
                    "distance_km": dist_km,
                    "allocated_count": amount,
                })

            if not created_items:
                connection.execute("UPDATE help_requests SET status='unmatched',updated_at=CURRENT_TIMESTAMP WHERE id=?", (req_id_arg,))
                return {"status": "unmatched"}

            primary_tid = created_items[0]["team_id"]
            existing_notes = str(req_dict.get("agent_notes") or "").strip()
            combined_note = " ".join(x for x in (existing_notes, note) if x).strip()[:500]
            connection.execute(
                "UPDATE help_requests SET status='offered', assigned_team_id=?, route_advisories=?, agent_notes=?, clarification_question=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?",
                (primary_tid, advisories_json, combined_note or None, req_id_arg),
            )

        for item in created_items:
            notify(item["team_id"], "assignment.offered", {
                "requestId": req_id_arg,
                "assignmentId": item["assignment_id"],
                "category": role,
                "message": req_dict["raw_message"],
                "peopleCount": item["allocated_count"],
                "totalPeopleCount": req_dict.get("people_count"),
                "locationLabel": req_dict["location_label"],
                "distanceKm": round(item["distance_km"], 1),
                "urgency": urgency,
                "status": "offered",
                "routeAdvisories": advisories,
                "agentNote": note,
            })
        team_names = ", ".join(item["team_name"] for item in created_items)
        notify(req_dict["requester_id"], "request.offered", {
            "requestId": req_id_arg,
            "teamName": team_names,
            "distanceKm": round(created_items[0]["distance_km"], 1),
            "status": "offered",
            "splitCount": len(created_items),
        })
        return {
            "status": "offered",
            "assignmentId": created_items[0]["assignment_id"],
            "assignmentIds": [i["assignment_id"] for i in created_items],
            "routeAdvisories": advisories,
            "note": note,
        }

    def _tool_pair_rescue_clearance(req_id_arg: str, hazard_summary: str, hazard_type: str, location_label: str, lat: float, lon: float) -> dict:
        # Prevent duplicate paired clearance tasks for same parent request
        with db() as connection:
            existing = connection.execute(
                "SELECT id FROM help_requests WHERE parent_request_id=? AND status IN ('offered','accepted','triaging')",
                (req_id_arg,),
            ).fetchone()
            if existing is not None:
                return {"status": "already_paired", "clearanceRequestId": existing["id"]}
            clearance_id = secrets.token_hex(16)
            r_type = "flood" if hazard_type == "flood" else "structural" if hazard_type in {"rockfall", "landslide", "road_blockage"} else "other"
            msg = f"[Auto route clearance] Clear {hazard_type.replace('_', ' ')} near {location_label}: {hazard_summary}"[:400]
            connection.execute(
                """INSERT INTO help_requests(id,requester_id,raw_message,category,people_count,urgency,summary,location_label,latitude,longitude,status,rescue_type,parent_request_id,agent_notes)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (
                    clearance_id,
                    req_dict["requester_id"],
                    msg,
                    "rescue",
                    1,
                    "urgent" if urgency == "normal" else urgency,
                    msg[:280],
                    location_label,
                    float(lat),
                    float(lon),
                    "triaging",
                    r_type,
                    req_id_arg,
                    f"Paired route clearance for {req_dict['category']} request {req_id_arg[:8]}",
                ),
            )
        clr_res = dispatch_request(clearance_id)
        return {"clearanceRequestId": clearance_id, "dispatchStatus": clr_res.get("status")}

    def _tool_ask_requester(req_id_arg: str, question: str) -> dict:
        st = "needs_human" if req_dict["category"] not in {"food", "rescue", "hospital"} else "needs_count"
        with db() as connection:
            connection.execute(
                "UPDATE help_requests SET status=?, clarification_question=?, updated_at=CURRENT_TIMESTAMP WHERE id=?",
                (st, question[:300], req_id_arg),
            )
        notify(req_dict["requester_id"], "request.clarification", {
            "requestId": req_id_arg,
            "status": st,
            "question": question[:300],
        })
        return {"status": st, "question": question[:300]}

    def _tool_mark_unmatched(req_id_arg: str) -> dict:
        with db() as connection:
            connection.execute("UPDATE help_requests SET status='unmatched',updated_at=CURRENT_TIMESTAMP WHERE id=?", (req_id_arg,))
        notify(req_dict["requester_id"], "request.unmatched", {"requestId": req_id_arg, "status": "unmatched"})
        return {"status": "unmatched"}

    callbacks = {
        "get_available_teams": _tool_get_available_teams,
        "get_nearby_hazards": _tool_get_nearby_hazards,
        "split_and_assign": _tool_split_and_assign,
        "pair_rescue_clearance": _tool_pair_rescue_clearance,
        "ask_requester": _tool_ask_requester,
        "mark_unmatched": _tool_mark_unmatched,
    }
    res = run_coordinator_graph(req_dict, callbacks)
    if res.get("notes"):
        note_str = " ".join(res["notes"])[:500]
        with db() as connection:
            connection.execute(
                "UPDATE help_requests SET agent_notes=?, updated_at=CURRENT_TIMESTAMP WHERE id=?",
                (note_str, request_id),
            )
    return {
        "status": res.get("status", "unmatched"),
        "assignmentId": (res.get("assignment_ids") or [None])[0],
        "assignmentIds": res.get("assignment_ids", []),
        "pairedClearanceId": res.get("paired_clearance_id"),
        "routeAdvisories": res.get("advisories", []),
        "agentNotes": " ".join(res.get("notes", [])),
    }


def retry_unmatched_requests() -> int:
    """Re-run LangGraph coordinator dispatch for waiting unmatched requests."""
    with db() as connection:
        rows = connection.execute(
            "SELECT id FROM help_requests WHERE status='unmatched' "
            "AND created_at >= datetime('now', '-24 hours') ORDER BY "
            "CASE urgency WHEN 'critical' THEN 0 WHEN 'urgent' THEN 1 ELSE 2 END, created_at ASC LIMIT 25"
        ).fetchall()
    retried = 0
    for row in rows:
        res = dispatch_request(row["id"])
        if res.get("status") == "offered":
            retried += 1
    return retried


def run_watchdog_cycle(offer_timeout_seconds: int | None = None, stale_hazard_hours: float | None = None) -> dict:
    """
    Background Watchdog & Auto-Escalation Agent cycle:
    1. Expire timed-out 'offered' assignments, restore capacity, and re-dispatch.
    2. Retry waiting 'unmatched' requests.
    3. Cluster & escalate spikes (>= 4 requests/reports within 2 km in 15 min) to critical.
    4. Prompt local officers to confirm stale active hazards after stale_hazard_hours.
    """
    timeout_s = offer_timeout_seconds if offer_timeout_seconds is not None else int(os.getenv("OFFER_TIMEOUT_SECONDS", "300"))
    stale_hrs = stale_hazard_hours if stale_hazard_hours is not None else float(os.getenv("STALE_HAZARD_HOURS", "4"))
    stats = {"timed_out": 0, "unmatched_dispatched": 0, "clusters_escalated": 0, "stale_prompted": 0}

    # 1. Timeout re-dispatch
    with db() as connection:
        expired = connection.execute(
            """SELECT a.*, r.category, r.people_count, r.requester_id
            FROM assignments a JOIN help_requests r ON r.id=a.request_id
            WHERE a.status='offered' AND strftime('%s', 'now') - strftime('%s', a.updated_at) >= ?""",
            (timeout_s,),
        ).fetchall()
        timed_out_req_ids = []
        for row in expired:
            connection.execute("UPDATE assignments SET status='timed_out', updated_at=CURRENT_TIMESTAMP WHERE id=?", (row["id"],))
            _restore_assignment_capacity(connection, row, row)
            # Reset help_request status to triaging only if no active offered/accepted assignments remain
            still_active = connection.execute(
                "SELECT 1 FROM assignments WHERE request_id=? AND status IN ('offered','accepted')",
                (row["request_id"],),
            ).fetchone()
            if still_active is None:
                connection.execute(
                    "UPDATE help_requests SET assigned_team_id=NULL, status='triaging', updated_at=CURRENT_TIMESTAMP WHERE id=?",
                    (row["request_id"],),
                )
            timed_out_req_ids.append((row["request_id"], row["team_id"], row["id"]))
            stats["timed_out"] += 1

    for req_id, team_id, aid in timed_out_req_ids:
        notify(team_id, "assignment.timed_out", {"assignmentId": aid, "requestId": req_id, "status": "timed_out"})
        dispatch_request(req_id)

    # 2. Unmatched retry
    stats["unmatched_dispatched"] = retry_unmatched_requests()

    # 3. Cluster & Escalate (>= 4 recent requests + active officer reports within 2 km in 15 min)
    with db() as connection:
        recent_reqs = connection.execute(
            "SELECT id, summary, location_label, latitude, longitude, urgency FROM help_requests "
            "WHERE status != 'completed' AND created_at >= datetime('now', '-15 minutes')"
        ).fetchall()
        recent_reps = connection.execute(
            "SELECT id, summary, location_label, latitude, longitude FROM officer_reports "
            "WHERE COALESCE(status,'active') IN ('active','clearing') AND created_at >= datetime('now', '-15 minutes')"
        ).fetchall()
        recent_alerts = connection.execute(
            "SELECT latitude, longitude FROM cluster_alerts WHERE created_at >= datetime('now', '-30 minutes')"
        ).fetchall()
        officer_ids = [r["id"] for r in connection.execute("SELECT id FROM users WHERE role='local_officer'").fetchall()]

    points = (
        [{"kind": "request", "id": r["id"], "summary": r["summary"], "location_label": r["location_label"], "lat": r["latitude"], "lon": r["longitude"], "urgency": r["urgency"]} for r in recent_reqs]
        + [{"kind": "report", "id": r["id"], "summary": r["summary"], "location_label": r["location_label"], "lat": r["latitude"], "lon": r["longitude"]} for r in recent_reps]
    )
    escalated_centers = [(a["latitude"], a["longitude"]) for a in recent_alerts]
    for anchor in points:
        if any(haversine_km(anchor["lat"], anchor["lon"], clat, clon) <= 2.0 for clat, clon in escalated_centers):
            continue
        cluster = [p for p in points if haversine_km(anchor["lat"], anchor["lon"], p["lat"], p["lon"]) <= 2.0]
        if len(cluster) >= 4:
            escalated_centers.append((anchor["lat"], anchor["lon"]))
            alert_text = synthesize_cluster_alert(anchor["location_label"], cluster)
            alert_id = secrets.token_hex(16)
            req_ids_to_bump = [p["id"] for p in cluster if p["kind"] == "request" and p.get("urgency") != "critical"]
            with db() as connection:
                connection.execute(
                    "INSERT INTO cluster_alerts(id,location_label,latitude,longitude,report_count,summary) VALUES(?,?,?,?,?,?)",
                    (alert_id, anchor["location_label"], anchor["lat"], anchor["lon"], len(cluster), alert_text),
                )
                for rid in req_ids_to_bump:
                    connection.execute(
                        "UPDATE help_requests SET urgency='critical', agent_notes=COALESCE(agent_notes || ' ', '') || ?, updated_at=CURRENT_TIMESTAMP WHERE id=?",
                        (f"Escalated to critical (area cluster: {len(cluster)} incidents).", rid),
                    )
            for oid in officer_ids:
                notify(oid, "cluster.escalated", {
                    "alertId": alert_id,
                    "locationLabel": anchor["location_label"],
                    "count": len(cluster),
                    "summary": alert_text,
                    "latitude": anchor["lat"],
                    "longitude": anchor["lon"],
                })
            stats["clusters_escalated"] += 1

    # 4. Stale hazard confirmation prompt
    stale_seconds = int(stale_hrs * 3600)
    with db() as connection:
        stale_reports = connection.execute(
            """SELECT id, hazard_type, severity, location_label, created_at
            FROM officer_reports
            WHERE COALESCE(status, 'active')='active' AND COALESCE(stale_prompted, 0)=0
            AND strftime('%s', 'now') - strftime('%s', created_at) >= ?""",
            (stale_seconds,),
        ).fetchall()
        for sr in stale_reports:
            connection.execute("UPDATE officer_reports SET stale_prompted=1 WHERE id=?", (sr["id"],))
            stats["stale_prompted"] += 1
        if stale_reports and not officer_ids:
            officer_ids = [r["id"] for r in connection.execute("SELECT id FROM users WHERE role='local_officer'").fetchall()]
    for sr in stale_reports:
        for oid in officer_ids:
            notify(oid, "hazard.stale_check", {
                "reportId": sr["id"],
                "hazardType": sr["hazard_type"],
                "locationLabel": sr["location_label"],
                "message": f"{sr['hazard_type'].replace('_', ' ')} near {sr['location_label']} has been active for hours — is the road cleared?",
            })

    return stats


watchdog_stop_event = threading.Event()


def start_watchdog_agent():
    """Optional background watchdog thread (disabled by default so agents run only on live requests/events)."""
    if os.getenv("ENABLE_BACKGROUND_WATCHDOG", "false").strip().lower() != "true":
        return None
    interval = max(10, int(os.getenv("WATCHDOG_INTERVAL_SECONDS", "30")))

    def _loop():
        while not watchdog_stop_event.wait(interval):
            try:
                run_watchdog_cycle()
            except Exception as err:
                print(f"Watchdog agent cycle error: {err}", flush=True)

    t = threading.Thread(target=_loop, name="watchdog-agent", daemon=True)
    t.start()
    return t


class Handler(BaseHTTPRequestHandler):
    server_version = "CommunitySupport/1.0"

    def log_message(self, fmt, *args):
        print(f"{self.address_string()} - {fmt % args}", flush=True)

    def _send_security_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")

    def _json(self, status: int, payload: dict, cookie: str | None = None):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self._send_security_headers()
        if cookie:
            self.send_header("Set-Cookie", cookie)
        self.end_headers()
        self.wfile.write(data)

    def _body(self, max_size: int = 1_000_000) -> dict:
        raw_length = self.headers.get("Content-Length", "0")
        try:
            length = int(raw_length)
        except ValueError:
            raise AppError(400, "Invalid Content-Length header.")
        if length < 0:
            raise AppError(400, "Invalid Content-Length header.")
        if length > max_size:
            raise AppError(413, "Request is too large.")
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            raise AppError(400, "Request body must be valid JSON.")
        if not isinstance(body, dict):
            raise AppError(400, "Request body must be a JSON object.")
        return body

    def _is_tab_isolated(self) -> bool:
        return self.headers.get("X-Session-Isolation", "").strip().lower() == "tab"

    def _session_token(self) -> str:
        auth = self.headers.get("Authorization", "")
        if auth:
            scheme, _, value = auth.partition(" ")
            if scheme.lower() == "bearer":
                return value.strip()
            return ""
        if self._is_tab_isolated():
            return ""
        cookie = http.cookies.SimpleCookie()
        try:
            cookie.load(self.headers.get("Cookie", ""))
            return cookie[SESSION_COOKIE].value if SESSION_COOKIE in cookie else ""
        except Exception:
            return ""

    def _user_and_token_hash(self, required: bool = True) -> tuple[dict | None, str]:
        token = self._session_token()
        if not token:
            if required:
                raise AppError(401, "Please sign in.")
            return None, ""
        t_hash = token_hash(token)
        now = time.time()
        with db() as connection:
            row = connection.execute(
                """SELECT u.* FROM user_sessions s JOIN users u ON u.id=s.user_id
                WHERE s.token_hash=? AND s.expires_at>?""",
                (t_hash, now),
            ).fetchone()
            if row is None:
                connection.execute("DELETE FROM user_sessions WHERE token_hash=? AND expires_at<=?", (t_hash, now))
        if row is None:
            if required:
                raise AppError(401, "Your session has expired. Please sign in again.")
            return None, ""
        return dict(row), t_hash

    def _user(self, required: bool = True) -> dict | None:
        user, _ = self._user_and_token_hash(required=required)
        return user

    def _path(self) -> str:
        return unquote(urlsplit(self.path).path)

    def _handle(self, callback):
        try:
            callback()
        except AppError as error:
            self._json(error.status, {"detail": error.detail})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception:
            traceback.print_exc()
            try:
                self._json(500, {"detail": "Server error. Check the Python terminal for details."})
            except (BrokenPipeError, ConnectionResetError):
                pass

    def do_GET(self):
        self._handle(self._get)

    def _get(self):
        path = self._path()
        if path == "/api/events":
            self._events()
            return
        if path == "/healthz":
            with db() as connection:
                connection.execute("SELECT 1").fetchone()
            provider, active_model = llm_provider_info()
            voice_model = _gemini_voice_chat_models()[0]
            transcribe_model = _gemini_transcribe_models()[0]
            voice_provider = "gemini" if os.getenv("GEMINI_API_KEY", "").strip() else "local_fallback"
            self._json(200, {
                "status": "ok",
                "database": "sqlite",
                "provider": provider,
                "model": active_model,
                "voiceProvider": voice_provider,
                "voiceModel": voice_model,
                "voiceTranscribeModel": transcribe_model,
            })
        elif path == "/api/auth/me":
            self._json(200, {"user": user_json(self._user())})
        elif path == "/api/team/profile":
            user = self._user()
            self._require_team(user)
            with db() as connection:
                row = connection.execute("SELECT * FROM team_profiles WHERE user_id=?", (user["id"],)).fetchone()
            profile = dict(row) if row else None
            if profile:
                profile["equipment"] = json.loads(profile["equipment"])
                profile["available"] = bool(profile["available"])
            self._json(200, {"profile": profile})
        elif path == "/api/officer/reports":
            user = self._user()
            self._require_officer(user)
            with db() as connection:
                rows = connection.execute("""SELECT r.*,u.display_name AS officer_name
                    FROM officer_reports r JOIN users u ON u.id=r.officer_id
                    ORDER BY r.created_at DESC LIMIT 500""").fetchall()
                alerts = connection.execute("SELECT * FROM cluster_alerts ORDER BY created_at DESC LIMIT 20").fetchall()
            self._json(200, {"reports": [dict(row) for row in rows], "clusterAlerts": [dict(a) for a in alerts]})
        elif path == "/api/requests/mine":
            user = self._user()
            self._require_people(user)
            with db() as connection:
                rows = connection.execute(
                    """SELECT r.*,u.display_name AS team_name,req.display_name AS requester_name,req.email AS requester_email
                    FROM help_requests r
                    JOIN users req ON req.id=r.requester_id
                    LEFT JOIN users u ON u.id=r.assigned_team_id
                    WHERE r.requester_id=? AND r.parent_request_id IS NULL ORDER BY r.created_at DESC LIMIT 100""",
                    (user["id"],),
                ).fetchall()
                requests_list = []
                for row in rows:
                    item = dict(row)
                    item["route_advisories"] = _parse_advisories(item.get("route_advisories"))
                    team_rows = connection.execute(
                        """SELECT u.display_name, a.allocated_count, a.status
                        FROM assignments a JOIN users u ON u.id=a.team_id
                        WHERE a.request_id=? AND a.status IN ('offered','accepted','completed')""",
                        (item["id"],),
                    ).fetchall()
                    item["assigned_teams"] = [dict(t) for t in team_rows]
                    requests_list.append(item)
            self._json(200, {"requests": requests_list})
        elif path == "/api/team/assignments":
            user = self._user()
            self._require_team(user)
            with db() as connection:
                rows = connection.execute("""SELECT a.id AS assignment_id,a.status AS assignment_status,a.distance_km,
                    a.created_at AS offered_at,a.doctors_reserved,a.ambulance_dispatched,a.allocated_count,a.route_advisories,
                    r.id AS request_id,r.raw_message,r.category,r.people_count,r.urgency,r.rescue_type,
                    r.parent_request_id,r.agent_notes,r.location_label,r.latitude,r.longitude
                    FROM assignments a JOIN help_requests r ON r.id=a.request_id
                    WHERE a.team_id=? ORDER BY a.created_at DESC LIMIT 100""", (user["id"],)).fetchall()
            assignments_list = []
            for row in rows:
                item = dict(row)
                item["route_advisories"] = _parse_advisories(item.get("route_advisories"))
                assignments_list.append(item)
            self._json(200, {"assignments": assignments_list})
        elif path == "/api/notifications":
            user = self._user()
            with db() as connection:
                rows = connection.execute(
                    "SELECT id,event_type,payload,created_at FROM notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 50",
                    (user["id"],),
                ).fetchall()
            self._json(200, {
                "notifications": [
                    {"id": row["id"], "type": row["event_type"], "payload": json.loads(row["payload"]), "createdAt": row["created_at"]}
                    for row in rows
                ]
            })
        else:
            self._static(path)

    def do_POST(self):
        self._handle(self._post)

    def _post(self):
        path = self._path()
        if path == "/api/auth/logout":
            body = {}
        elif path == "/api/transcribe":
            body = self._body(max_size=12_000_000)  # ~10 MB base64 audio
        else:
            body = self._body()
        if path == "/api/auth/signup":
            self._signup(body)
        elif path == "/api/auth/login":
            self._login(body)
        elif path == "/api/auth/guest":
            self._guest_session()
        elif path == "/api/auth/logout":
            token = self._session_token()
            if token:
                t_hash = token_hash(token)
                with db() as connection:
                    connection.execute("DELETE FROM user_sessions WHERE token_hash=?", (t_hash,))
                close_session_streams(t_hash)
            clear_cookie = None
            if not self._is_tab_isolated():
                secure = "; Secure" if os.getenv("COOKIE_SECURE", "false").lower() == "true" else ""
                clear_cookie = f"{SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax{secure}"
            self._json(200, {"ok": True}, clear_cookie)
        elif path == "/api/requests":
            self._create_request(body)
        elif path == "/api/transcribe":
            self._transcribe(body)
        elif path == "/api/voice-chat":
            self._voice_chat(body)
        elif path == "/api/geocode":
            self._geocode(body)
        elif path == "/api/officer/reports":
            self._create_officer_report(body)
        else:
            clarify_match = re.fullmatch(r"/api/requests/([^/]+)/clarify", path)
            if clarify_match:
                self._clarify_request(clarify_match.group(1), body)
                return
            status_match = re.fullmatch(r"/api/officer/reports/([^/]+)/status", path)
            if status_match:
                self._update_officer_report_status(status_match.group(1), body)
                return
            match = re.fullmatch(r"/api/assignments/([^/]+)/(respond|complete)", path)
            if not match:
                raise AppError(404, "Route not found.")
            if match.group(2) == "respond":
                self._respond(match.group(1), body)
            else:
                self._complete(match.group(1), body)

    def do_PUT(self):
        self._handle(self._put)

    def _put(self):
        if self._path() != "/api/team/profile":
            raise AppError(404, "Route not found.")
        self._save_profile(self._body())

    @staticmethod
    def _require_str(body: dict, key: str, label: str) -> str:
        val = body.get(key)
        if not isinstance(val, str):
            raise AppError(422, f"{label} must be a valid text value.")
        return val

    def _signup(self, body: dict):
        email = self._require_str(body, "email", "Email").strip().lower()
        password = self._require_str(body, "password", "Password")
        display_name = self._require_str(body, "display_name", "Name").strip()
        role = self._require_str(body, "role", "Role").strip().lower()
        if not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", email) or len(email) > 254 or email.endswith("@guest.local"):
            raise AppError(422, "Enter a valid email address.")
        if len(password) < 8 or len(password) > 128:
            raise AppError(422, "Password must be 8 to 128 characters.")
        if len(display_name) < 2 or len(display_name) > 80:
            raise AppError(422, "Enter a name with 2 to 80 characters.")
        if role not in APPROVED_ROLES:
            raise AppError(422, "Choose a valid role.")
        if role in PROVIDER_ROLES | {"local_officer"}:
            invite_raw = body.get("invite_code", "")
            if not isinstance(invite_raw, str):
                raise AppError(403, "A valid team invite code is required for this account.")
            role_invite = os.getenv(f"{role.upper()}_INVITE_CODE", "")
            invite = role_invite or os.getenv("TEAM_INVITE_CODE", "")
            if not invite or not hmac.compare_digest(invite_raw, invite):
                raise AppError(403, "A valid team invite code is required for this account.")
        user_id = secrets.token_hex(16)
        try:
            with db() as connection:
                connection.execute("INSERT INTO users(id,email,password_hash,display_name,role,is_guest) VALUES(?,?,?,?,?,0)", (user_id, email, password_hash(password), display_name, role))
        except sqlite3.IntegrityError:
            raise AppError(409, "An account with that email already exists.")
        self._new_session(user_id, {"id": user_id, "email": email, "display_name": display_name, "role": role, "is_guest": 0})

    def _guest_session(self):
        user_id = secrets.token_hex(16)
        guest_email = f"guest-{user_id}@guest.local"
        guest_name = f"Guest-{user_id[:6]}"
        unusable_hash = password_hash(secrets.token_urlsafe(32))
        with db() as connection:
            connection.execute(
                "INSERT INTO users(id,email,password_hash,display_name,role,is_guest) VALUES(?,?,?,?,?,1)",
                (user_id, guest_email, unusable_hash, guest_name, "people"),
            )
        self._new_session(user_id, {"id": user_id, "email": guest_email, "display_name": guest_name, "role": "people", "is_guest": 1})

    def _login(self, body: dict):
        email = self._require_str(body, "email", "Email").strip().lower()
        password = self._require_str(body, "password", "Password")
        role = self._require_str(body, "role", "Role").strip().lower()
        if not email or not password or role not in APPROVED_ROLES:
            password_matches(password or "dummy", DUMMY_PASSWORD_HASH)
            raise AppError(401, "Email, password, or role did not match.")
        with db() as connection:
            row = connection.execute("SELECT * FROM users WHERE email=?", (email,)).fetchone()
        stored_hash = row["password_hash"] if row is not None else DUMMY_PASSWORD_HASH
        pwd_ok = password_matches(password, stored_hash)
        if row is None or bool(row["is_guest"]) or row["role"] != role or not pwd_ok:
            raise AppError(401, "Email, password, or role did not match.")
        self._new_session(str(row["id"]), dict(row))

    def _new_session(self, user_id: str, user: dict):
        token = secrets.token_urlsafe(36)
        now = time.time()
        expires_at = now + 14 * 86400
        with db() as connection:
            connection.execute("DELETE FROM user_sessions WHERE expires_at<=?", (now,))
            connection.execute("INSERT INTO user_sessions(token_hash,user_id,expires_at) VALUES(?,?,?)", (token_hash(token), user_id, expires_at))
        cookie = None
        if not self._is_tab_isolated():
            secure = "; Secure" if os.getenv("COOKIE_SECURE", "false").lower() == "true" else ""
            cookie = f"{SESSION_COOKIE}={token}; Path=/; Max-Age=1209600; HttpOnly; SameSite=Lax{secure}"
        self._json(200, {"user": user_json(user), "sessionToken": token, "expiresAt": expires_at}, cookie)

    @staticmethod
    def _require_role(user: dict, allowed_roles: set[str], detail: str):
        if user["role"] not in allowed_roles:
            raise AppError(403, detail)

    def _require_people(self, user: dict):
        self._require_role(user, {"people"}, "Only people accounts can access help requests.")

    def _require_team(self, user: dict):
        self._require_role(user, PROVIDER_ROLES, "This account is not a provider team.")

    def _require_officer(self, user: dict):
        self._require_role(user, {"local_officer"}, "This account is not a local officer.")

    @staticmethod
    def _coordinates(body: dict, missing_message: str) -> tuple[float, float]:
        lat_raw, lon_raw = body.get("latitude"), body.get("longitude")
        if isinstance(lat_raw, bool) or isinstance(lon_raw, bool):
            raise AppError(422, "Location coordinates are invalid.")
        try:
            latitude, longitude = float(lat_raw), float(lon_raw)
        except (ValueError, TypeError):
            raise AppError(422, missing_message)
        if not (math.isfinite(latitude) and math.isfinite(longitude) and -90 <= latitude <= 90 and -180 <= longitude <= 180):
            raise AppError(422, "Location coordinates are invalid.")
        return latitude, longitude

    @staticmethod
    def _resolve_coordinates(body: dict, location: str) -> tuple[float, float]:
        """Use explicit coordinates when provided, otherwise geocode from natural-language location."""
        lat_raw, lon_raw = body.get("latitude"), body.get("longitude")
        try:
            if lat_raw is not None and lon_raw is not None and not isinstance(lat_raw, bool) and not isinstance(lon_raw, bool):
                lat_f, lon_f = float(lat_raw), float(lon_raw)
                if math.isfinite(lat_f) and math.isfinite(lon_f) and -90 <= lat_f <= 90 and -180 <= lon_f <= 180 and (abs(lat_f) > 0.01 or abs(lon_f) > 0.01):
                    return lat_f, lon_f
        except (ValueError, TypeError):
            pass
        coords = geocode_landmark(location)
        if coords:
            return coords
        return 11.6854, 76.1320

    def _geocode(self, body: dict):
        """Resolve a natural-language Wayanad landmark/place to coordinates for map preview."""
        self._user()
        location = str(body.get("location_label", "")).strip() if isinstance(body.get("location_label"), str) else ""
        if len(location) < 2 or len(location) > 160:
            raise AppError(422, "Enter at least 2 characters for a place or landmark.")
        coords = geocode_landmark(location)
        if coords:
            self._json(200, {"latitude": coords[0], "longitude": coords[1], "matched": True})
        else:
            self._json(200, {"latitude": 11.6854, "longitude": 76.1320, "matched": False})

    def _create_officer_report(self, body: dict):
        user = self._user()
        self._require_officer(user)
        message = self._require_str(body, "message", "Report message").strip() if isinstance(body.get("message"), str) else ""
        location = self._require_str(body, "location_label", "Location").strip() if isinstance(body.get("location_label"), str) else ""
        if len(message) < 5 or len(message) > 2000:
            raise AppError(422, "Describe the reported incident in 5 to 2000 characters.")
        if len(location) < 2 or len(location) > 160:
            raise AppError(422, "Add a road, landmark, or nearby place name.")
        latitude, longitude = self._resolve_coordinates(body, location)
        analysis = analyze_officer_report(message, location)
        is_clearance = bool(analysis.get("is_clearance"))
        explicit_severity = str(body.get("severity") or "").strip().lower()
        if not is_clearance and explicit_severity in {"low", "medium", "high", "critical"}:
            analysis["severity"] = explicit_severity
        report_status = "cleared" if is_clearance else "active"
        report_id = secrets.token_hex(16)
        with db() as connection:
            connection.execute("""INSERT INTO officer_reports
                (id,officer_id,raw_message,hazard_type,severity,summary,location_label,latitude,longitude,status)
                VALUES(?,?,?,?,?,?,?,?,?,?)""", (
                    report_id, user["id"], message, analysis["hazard_type"], analysis["severity"],
                    analysis["summary"], location, latitude, longitude, report_status,
                ))
            officer_ids = [row["id"] for row in connection.execute(
                "SELECT id FROM users WHERE role='local_officer'").fetchall()]
        cleared_items = []
        if is_clearance:
            cleared_items = clear_matching_hazards(latitude, longitude, user["id"], radius_km=3.0)
        payload = {
            "reportId": report_id, "hazardType": analysis["hazard_type"],
            "severity": analysis["severity"], "summary": analysis["summary"],
            "locationLabel": location, "latitude": latitude, "longitude": longitude,
            "status": report_status, "isClearance": is_clearance, "clearedCount": len(cleared_items),
        }
        for officer_id in officer_ids:
            notify(officer_id, "officer.reported", payload)
        if not is_clearance:
            refresh_active_assignment_advisories(latitude, longitude, analysis["hazard_type"], analysis["severity"])
        self._json(201, {"report": {"id": report_id, **payload, "message": message, "officer_name": user["display_name"], "created_at": time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime())}})

    def _update_officer_report_status(self, report_id: str, body: dict):
        """Allow local officers to update hazard status ('active', 'clearing', 'cleared')."""
        user = self._user()
        self._require_officer(user)
        new_status = str(body.get("status", "")).strip().lower()
        if new_status not in {"active", "clearing", "cleared"}:
            raise AppError(422, "Choose active, clearing, or cleared.")
        with db() as connection:
            row = connection.execute("SELECT * FROM officer_reports WHERE id=?", (report_id,)).fetchone()
            if row is None:
                raise AppError(404, "Officer report not found.")
            if new_status == "cleared":
                connection.execute(
                    "UPDATE officer_reports SET status='cleared', cleared_at=CURRENT_TIMESTAMP, cleared_by=? WHERE id=?",
                    (user["id"], report_id),
                )
            else:
                connection.execute(
                    "UPDATE officer_reports SET status=?, cleared_at=NULL, cleared_by=NULL, stale_prompted=0 WHERE id=?",
                    (new_status, report_id),
                )
            officer_ids = [r["id"] for r in connection.execute("SELECT id FROM users WHERE role='local_officer'").fetchall()]
        event_type = "hazard.cleared" if new_status == "cleared" else "officer.reported"
        for oid in officer_ids:
            notify(oid, event_type, {
                "reportId": report_id,
                "hazardType": row["hazard_type"],
                "severity": row["severity"],
                "locationLabel": row["location_label"],
                "status": new_status,
            })
        refresh_active_assignment_advisories(
            row["latitude"], row["longitude"], row["hazard_type"], row["severity"], event_name=event_type
        )
        self._json(200, {"ok": True, "reportId": report_id, "status": new_status})

    @staticmethod
    def _number(value, label: str, minimum: int = 0, maximum: int = 1_000_000) -> int:
        if isinstance(value, bool):
            raise AppError(422, f"{label} must be a number.")
        try:
            number = int(value)
        except (ValueError, TypeError):
            raise AppError(422, f"{label} must be a number.")
        if number < minimum or number > maximum:
            raise AppError(422, f"{label} must be between {minimum} and {maximum}.")
        return number

    def _save_profile(self, body: dict):
        user = self._user()
        self._require_team(user)
        location = str(body.get("location_label", "")).strip() if isinstance(body.get("location_label"), str) else ""
        if len(location) < 2 or len(location) > 160:
            raise AppError(422, "Add a team location.")
        latitude, longitude = self._coordinates(body, "Use your location so nearby requests can be matched.")
        equipment = body.get("equipment", [])
        if not isinstance(equipment, list):
            equipment = []
        equipment = [str(item)[:80] for item in equipment[:20]]
        with db() as connection:
            connection.execute("""INSERT INTO team_profiles(user_id,role,location_label,latitude,longitude,food_people,rescue_teams,equipment,ambulances,beds,doctors,available)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET role=excluded.role,
                location_label=excluded.location_label,latitude=excluded.latitude,longitude=excluded.longitude,
                food_people=excluded.food_people,rescue_teams=excluded.rescue_teams,equipment=excluded.equipment,
                ambulances=excluded.ambulances,beds=excluded.beds,doctors=excluded.doctors,available=excluded.available,updated_at=CURRENT_TIMESTAMP""",
                (user["id"], user["role"], location, latitude, longitude,
                 self._number(body.get("food_people", 0), "Food capacity"), self._number(body.get("rescue_teams", 0), "Rescue teams"), json.dumps(equipment),
                 self._number(body.get("ambulances", 0), "Ambulances"), self._number(body.get("beds", 0), "Beds"), self._number(body.get("doctors", 0), "Doctors"), int(bool(body.get("available", True)))))
        notify(user["id"], "team.profile.updated", {"available": bool(body.get("available", True)), "locationLabel": location})
        retried_count = retry_unmatched_requests() if bool(body.get("available", True)) else 0
        with db() as connection:
            row = dict(connection.execute("SELECT * FROM team_profiles WHERE user_id=?", (user["id"],)).fetchone())
        row["equipment"] = json.loads(row["equipment"])
        row["available"] = bool(row["available"])
        self._json(200, {"profile": row, "retriedRequests": retried_count})

    def _transcribe(self, body: dict):
        """Accept base64-encoded audio and return the Gemini voice transcript."""
        audio_data = body.get("audio", "")
        if not isinstance(audio_data, str) or len(audio_data) < 100:
            raise AppError(422, "No audio data received. Please try recording again.")
        # Limit to ~10 MB of base64 (about 7.5 MB raw audio = plenty for a voice message)
        if len(audio_data) > 10_000_000:
            raise AppError(413, "Audio recording is too long. Please keep it under 60 seconds.")
        try:
            base64.b64decode(audio_data, validate=True)
        except Exception:
            raise AppError(422, "Invalid audio encoding. Please try recording again.")
        mime_type = str(body.get("mimeType", "audio/webm")).split(";")[0].strip().lower()
        if mime_type not in {"audio/webm", "audio/mp4", "audio/ogg", "audio/wav", "audio/mpeg", "audio/aac"}:
            mime_type = "audio/webm"
        text = transcribe_audio(audio_data, mime_type)
        self._json(200, {"text": text})

    def _voice_chat(self, body: dict):
        """Multi-turn voice conversation: Gemini extracts request fields and asks follow-ups."""
        history = body.get("history", [])
        if not isinstance(history, list) or len(history) < 1:
            raise AppError(422, "Conversation history is required.")
        if len(history) > 30:
            raise AppError(422, "Conversation is too long. Please end the call and try again.")
        # Validate each entry has role and text
        for entry in history:
            if not isinstance(entry, dict) or "role" not in entry or "text" not in entry:
                raise AppError(422, "Each history entry must have role and text.")
            if entry["role"] not in {"user", "bot"}:
                raise AppError(422, "Role must be user or bot.")
        result = voice_chat_turn(history)
        self._json(200, result)

    def _create_request(self, body: dict):
        user = self._user()
        self._require_people(user)
        clarify_id = str(body.get("clarify_request_id") or "").strip()
        if clarify_id:
            self._clarify_request(clarify_id, body)
            return
        message = body.get("message", "").strip() if isinstance(body.get("message"), str) else ""
        location = body.get("location_label", "").strip() if isinstance(body.get("location_label"), str) else ""
        if len(message) < 3 or len(message) > 2000:
            raise AppError(422, "Describe the help needed in 3 to 2000 characters.")
        if len(location) < 2 or len(location) > 160:
            raise AppError(422, "Add the request location.")

        latitude, longitude = self._resolve_coordinates(body, location)

        triage = run_triage_graph(message, location)
        request_id = secrets.token_hex(16)
        status = "triaging"
        clarification_question = None
        if triage["route"] == "needs_count":
            status = "needs_count"
            clarification_question = triage.get("clarification_question")
        elif triage["route"] == "needs_human":
            status = "needs_human"
            clarification_question = triage.get("clarification_question")
        advisories = build_route_advisories(
            triage["category"], location, message, latitude, longitude, exclude_request_id=request_id
        )
        with db() as connection:
            connection.execute("""INSERT INTO help_requests(id,requester_id,raw_message,category,people_count,urgency,summary,location_label,latitude,longitude,status,rescue_type,route_advisories,clarification_question)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (request_id, user["id"], message, triage["category"], triage["people_count"], triage["urgency"], triage["summary"], location, latitude, longitude, status, triage.get("rescue_type"), json.dumps(advisories), clarification_question))
        agent_notes = ""
        paired_clearance_id = None
        if triage["route"] in {"food", "rescue", "hospital"}:
            dres = dispatch_request(request_id)
            status = dres["status"]
            if "routeAdvisories" in dres and dres["routeAdvisories"]:
                advisories = dres["routeAdvisories"]
            agent_notes = dres.get("agentNotes", "")
            paired_clearance_id = dres.get("pairedClearanceId")
        elif clarification_question:
            notify(user["id"], "request.clarification", {
                "requestId": request_id,
                "status": status,
                "question": clarification_question,
            })
        if PEOPLE_HAZARD_RE.search(message):
            urgency_sev = {"critical": "critical", "urgent": "high", "normal": "medium"}.get(triage["urgency"], "medium")
            refresh_active_assignment_advisories(latitude, longitude, "reported_hazard", urgency_sev, exclude_request_id=request_id)
        result = {
            "requestId": request_id,
            "category": triage["category"],
            "peopleCount": triage["people_count"],
            "summary": triage["summary"],
            "status": status,
            "clarificationQuestion": clarification_question,
            "pairedClearanceId": paired_clearance_id,
            "agentNotes": agent_notes,
            "routeAdvisories": advisories,
            "requester": user_json(user),
        }
        notify(user["id"], "request.created", result)
        self._json(200, result)

    def _clarify_request(self, request_id: str, body: dict):
        """Autonomous clarification handler: merge user's reply with incomplete request and dispatch."""
        user = self._user()
        self._require_people(user)
        reply = body.get("message", "").strip() if isinstance(body.get("message"), str) else ""
        if len(reply) < 1 or len(reply) > 1000:
            raise AppError(422, "Enter your clarification reply.")
        with db() as connection:
            existing = connection.execute(
                "SELECT * FROM help_requests WHERE id=? AND requester_id=?",
                (request_id, user["id"]),
            ).fetchone()
        if existing is None:
            raise AppError(404, "Help request not found.")
        if existing["status"] not in {"needs_count", "needs_human", "triaging"}:
            raise AppError(409, "This request has already been clarified.")

        triage = clarify_request_with_agent(existing["raw_message"], existing["location_label"], reply)
        combined_raw = f"{existing['raw_message']} · {reply}"[:2000]
        new_status = "triaging"
        clarification_q = None
        if triage["route"] == "needs_count":
            new_status = "needs_count"
            clarification_q = triage.get("clarification_question")
        elif triage["route"] == "needs_human":
            new_status = "needs_human"
            clarification_q = triage.get("clarification_question")

        with db() as connection:
            connection.execute(
                """UPDATE help_requests SET raw_message=?, category=?, people_count=?, urgency=?, summary=?,
                rescue_type=?, status=?, clarification_question=?, updated_at=CURRENT_TIMESTAMP WHERE id=?""",
                (
                    combined_raw,
                    triage["category"],
                    triage["people_count"],
                    triage["urgency"],
                    triage["summary"],
                    triage.get("rescue_type"),
                    new_status,
                    clarification_q,
                    request_id,
                ),
            )

        agent_notes = ""
        paired_clearance_id = None
        advisories = build_route_advisories(
            triage["category"], existing["location_label"], combined_raw, existing["latitude"], existing["longitude"], exclude_request_id=request_id
        )
        with db() as connection:
            connection.execute("UPDATE help_requests SET route_advisories=?, updated_at=CURRENT_TIMESTAMP WHERE id=?", (json.dumps(advisories), request_id))
        if triage["route"] in {"food", "rescue", "hospital"}:
            dres = dispatch_request(request_id)
            new_status = dres["status"]
            if dres.get("routeAdvisories"):
                advisories = dres["routeAdvisories"]
            agent_notes = dres.get("agentNotes", "")
            paired_clearance_id = dres.get("pairedClearanceId")
        elif clarification_q:
            notify(user["id"], "request.clarification", {
                "requestId": request_id,
                "status": new_status,
                "question": clarification_q,
            })
        if PEOPLE_HAZARD_RE.search(combined_raw):
            urgency_sev = {"critical": "critical", "urgent": "high", "normal": "medium"}.get(triage["urgency"], "medium")
            refresh_active_assignment_advisories(
                existing["latitude"], existing["longitude"], "reported_hazard", urgency_sev, exclude_request_id=request_id
            )

        self._json(200, {
            "requestId": request_id,
            "category": triage["category"],
            "peopleCount": triage["people_count"],
            "summary": triage["summary"],
            "status": new_status,
            "clarificationQuestion": clarification_q,
            "pairedClearanceId": paired_clearance_id,
            "agentNotes": agent_notes,
            "routeAdvisories": advisories,
            "requester": user_json(user),
        })

    def _respond(self, assignment_id: str, body: dict):
        user = self._user()
        self._require_team(user)
        response = body.get("response")
        if response not in {"accepted", "declined"}:
            raise AppError(422, "Choose accept or decline for a team assignment.")
        with db() as connection:
            row = connection.execute("SELECT * FROM assignments WHERE id=? AND team_id=?", (assignment_id, user["id"])).fetchone()
            if row is None or row["status"] != "offered":
                raise AppError(404, "This offer is no longer available.")
            request_id = row["request_id"]
            connection.execute("UPDATE assignments SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?", (response, assignment_id))
            if response == "accepted":
                connection.execute("UPDATE help_requests SET status='accepted',updated_at=CURRENT_TIMESTAMP WHERE id=?", (request_id,))
                # Auto-dispatch ambulance if hospital team has one
                req_row_cat = connection.execute("SELECT category FROM help_requests WHERE id=?", (request_id,)).fetchone()
                if req_row_cat and req_row_cat["category"] == "hospital":
                    team_prof = connection.execute("SELECT ambulances FROM team_profiles WHERE user_id=?", (user["id"],)).fetchone()
                    if team_prof and team_prof["ambulances"] >= 1:
                        connection.execute("UPDATE team_profiles SET ambulances = ambulances - 1, updated_at=CURRENT_TIMESTAMP WHERE user_id=?", (user["id"],))
                        connection.execute("UPDATE assignments SET ambulance_dispatched=1, updated_at=CURRENT_TIMESTAMP WHERE id=?", (assignment_id,))
            else:
                req_row_cap = connection.execute("SELECT category, people_count FROM help_requests WHERE id=?", (request_id,)).fetchone()
                _restore_assignment_capacity(connection, row, req_row_cap)
                still_active = connection.execute(
                    "SELECT 1 FROM assignments WHERE request_id=? AND status IN ('offered','accepted')",
                    (request_id,),
                ).fetchone()
                if still_active is None:
                    connection.execute("UPDATE help_requests SET assigned_team_id=NULL,status='triaging',updated_at=CURRENT_TIMESTAMP WHERE id=?", (request_id,))
            req_row = connection.execute("SELECT requester_id FROM help_requests WHERE id=?", (request_id,)).fetchone()
            if req_row is None:
                raise AppError(404, "Help request not found.")
            requester = req_row["requester_id"]
        notify(requester, f"request.{response}", {"requestId": request_id, "teamName": user["display_name"], "status": response})
        notify(user["id"], f"assignment.{response}", {"assignmentId": assignment_id, "status": response})
        if response == "declined":
            dispatch_request(request_id)
        self._json(200, {"ok": True, "status": response})

    def _complete(self, assignment_id: str, body: dict | None = None):
        user = self._user()
        self._require_team(user)
        body = body or {}
        clearance_note = str(body.get("clearance_note") or "").strip()
        explicit_cleared = bool(body.get("road_cleared", False)) or (bool(clearance_note) and detect_hazard_clearance(clearance_note))
        with db() as connection:
            row = connection.execute("SELECT request_id, ambulance_dispatched FROM assignments WHERE id=? AND team_id=? AND status='accepted'", (assignment_id, user["id"])).fetchone()
            if row is None:
                raise AppError(404, "No accepted assignment found.")
            request_id = row["request_id"]
            connection.execute("UPDATE assignments SET status='completed',updated_at=CURRENT_TIMESTAMP WHERE id=?", (assignment_id,))
            still_open = connection.execute(
                "SELECT 1 FROM assignments WHERE request_id=? AND status IN ('offered','accepted')",
                (request_id,),
            ).fetchone()
            if still_open is None:
                connection.execute("UPDATE help_requests SET status='completed',updated_at=CURRENT_TIMESTAMP WHERE id=?", (request_id,))
            # Return ambulance to pool on completion
            if row["ambulance_dispatched"]:
                connection.execute("UPDATE team_profiles SET ambulances = ambulances + 1, updated_at=CURRENT_TIMESTAMP WHERE user_id=?", (user["id"],))
            req_row = connection.execute(
                "SELECT requester_id, category, parent_request_id, latitude, longitude FROM help_requests WHERE id=?",
                (request_id,),
            ).fetchone()
            if req_row is None:
                raise AppError(404, "Help request not found.")
            requester = req_row["requester_id"]
        cleared_hazards = []
        if req_row["category"] == "rescue" and (req_row["parent_request_id"] or explicit_cleared):
            cleared_hazards = clear_matching_hazards(req_row["latitude"], req_row["longitude"], user["id"], radius_km=2.0)
        retried_count = retry_unmatched_requests()
        payload = {
            "requestId": request_id,
            "status": "completed",
            "teamName": user["display_name"],
            "clearedHazards": len(cleared_hazards),
            "retriedRequests": retried_count,
        }
        notify(requester, "request.completed", payload)
        notify(user["id"], "assignment.completed", payload)
        self._json(200, {"ok": True, "status": "completed", "clearedHazards": len(cleared_hazards), "retriedRequests": retried_count})

    @staticmethod
    def _session_still_valid(t_hash: str) -> bool:
        with db() as connection:
            row = connection.execute(
                "SELECT 1 FROM user_sessions WHERE token_hash=? AND expires_at>?",
                (t_hash, time.time()),
            ).fetchone()
        return row is not None

    def _events(self):
        user, t_hash = self._user_and_token_hash(required=True)
        event_queue: queue.Queue = queue.Queue(maxsize=100)
        entry = {"queue": event_queue, "token_hash": t_hash, "closed": threading.Event()}
        with subscribers_lock:
            subscribers.setdefault(user["id"], []).append(entry)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache, no-transform")
        self.send_header("Connection", "keep-alive")
        self.send_header("X-Accel-Buffering", "no")
        self._send_security_headers()
        self.end_headers()
        try:
            self.wfile.write(b"retry: 3000\n\n")
            self.wfile.flush()
            while not entry["closed"].is_set():
                try:
                    event = event_queue.get(timeout=15)
                    if event is None or entry["closed"].is_set() or not self._session_still_valid(t_hash):
                        break
                    data = json.dumps(event, separators=(",", ":"))
                    self.wfile.write(f"id: {event['id']}\nevent: notification\ndata: {data}\n\n".encode("utf-8"))
                except queue.Empty:
                    if entry["closed"].is_set() or not self._session_still_valid(t_hash):
                        break
                    self.wfile.write(b": keep-alive\n\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            with subscribers_lock:
                entries = subscribers.get(user["id"], [])
                if entry in entries:
                    entries.remove(entry)
                if not entries:
                    subscribers.pop(user["id"], None)

    def _static(self, path: str):
        relative = "index.html" if path in {"", "/"} else path.lstrip("/")
        target = (PUBLIC / relative).resolve()
        try:
            target.relative_to(PUBLIC.resolve())
        except ValueError:
            raise AppError(404, "File not found.")
        if not target.is_file():
            raise AppError(404, "File not found.")
        body = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", mimetypes.guess_type(target.name)[0] or "application/octet-stream")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store" if target.suffix == ".html" else "no-cache")
        self._send_security_headers()
        self.end_headers()
        self.wfile.write(body)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    server = Server((HOST, PORT), Handler)
    provider, active_model = llm_provider_info()
    print(f"Community Support running at http://{HOST}:{PORT}", flush=True)
    print(f"SQLite database: {DB_PATH}", flush=True)
    print(f"Agentic LLM: {active_model} ({provider})", flush=True)
    start_watchdog_agent()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping Community Support...", flush=True)
    finally:
        watchdog_stop_event.set()
        server.server_close()


if __name__ == "__main__":
    main()
