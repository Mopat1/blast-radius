"""Database layer for BlastRadius Cloud.

Works with SQLite (local development, tests) and PostgreSQL (production,
e.g. Neon). The engine is created lazily and startup never crashes when the
database is unreachable: the API answers 503 until it comes back, and
`/health` reports the database state. That is what keeps a dead or sleeping
database from putting the whole service into a restart loop.
"""

from __future__ import annotations

import datetime as dt
import logging
import threading
import time

from sqlalchemy import (
    Boolean,
    DateTime,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
    create_engine,
    inspect,
    text,
)
from sqlalchemy.engine import Engine
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship, sessionmaker

from .config import redact_url, settings

log = logging.getLogger("blastradius.db")


def utcnow() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc).replace(tzinfo=None)


def normalize_url(url: str) -> str:
    """Accept the URL formats Neon/Render/Heroku hand out.

    postgres://...      -> postgresql+psycopg2://...
    postgresql://...    -> postgresql+psycopg2://...
    and require TLS for any non-local Postgres host.
    """
    if url.startswith("postgres://"):
        url = "postgresql://" + url[len("postgres://"):]
    if url.startswith("postgresql://"):
        url = "postgresql+psycopg2://" + url[len("postgresql://"):]
    if url.startswith("postgresql+psycopg2://"):
        rest = url[len("postgresql+psycopg2://"):]
        hostport = rest.rsplit("@", 1)[-1].split("/", 1)[0] if "@" in rest else rest.split("/", 1)[0]
        host = hostport.rsplit(":", 1)[0] if not hostport.startswith("[") else hostport.split("]")[0] + "]"
        local = host in {"", "localhost", "127.0.0.1", "[::1]"}
        if not local and "sslmode=" not in url:
            url += ("&" if "?" in url else "?") + "sslmode=require"
    return url


DATABASE_URL = normalize_url(settings.database_url)
IS_SQLITE = DATABASE_URL.startswith("sqlite")


def _make_engine() -> Engine:
    if IS_SQLITE:
        return create_engine(DATABASE_URL, connect_args={"check_same_thread": False})
    return create_engine(
        DATABASE_URL,
        pool_pre_ping=True,       # Neon suspends idle compute; drop dead connections
        pool_recycle=280,         # recycle before server-side idle timeouts
        pool_size=5,
        max_overflow=5,
        pool_timeout=15,
        connect_args={"connect_timeout": 10, "application_name": "blastradius"},
    )


engine = _make_engine()
SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


class Base(DeclarativeBase):
    pass


class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    email: Mapped[str] = mapped_column(String(255), unique=True, index=True)
    password_hash: Mapped[str] = mapped_column(String(255))
    is_demo: Mapped[bool] = mapped_column(Boolean, default=False)
    # bumped on logout / password change -> invalidates every issued token
    token_version: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[dt.datetime] = mapped_column(DateTime, default=utcnow)

    repos: Mapped[list[Repo]] = relationship(back_populates="owner",
                                             cascade="all, delete-orphan")


class Repo(Base):
    __tablename__ = "repos"
    __table_args__ = (UniqueConstraint("owner_id", "name"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    owner_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    name: Mapped[str] = mapped_column(String(80))
    source: Mapped[str] = mapped_column(Text)            # validated https git URL
    layout_json: Mapped[str] = mapped_column(Text, default="")
    status: Mapped[str] = mapped_column(String(20), default="pending")
    # pending | analyzing | ready | failed
    error: Mapped[str] = mapped_column(Text, default="")  # user-safe message only
    created_at: Mapped[dt.datetime] = mapped_column(DateTime, default=utcnow)
    started_at: Mapped[dt.datetime | None] = mapped_column(DateTime, nullable=True)

    owner: Mapped[User] = relationship(back_populates="repos")
    analysis: Mapped[Analysis | None] = relationship(back_populates="repo",
                                                     uselist=False,
                                                     cascade="all, delete-orphan")


class Analysis(Base):
    __tablename__ = "analyses"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    repo_id: Mapped[int] = mapped_column(ForeignKey("repos.id", ondelete="CASCADE"), unique=True)
    ir_json: Mapped[str] = mapped_column(Text)
    coupling_json: Mapped[str] = mapped_column(Text, default="[]")
    n_nodes: Mapped[int] = mapped_column(Integer, default=0)
    n_edges: Mapped[int] = mapped_column(Integer, default=0)
    finished_at: Mapped[dt.datetime] = mapped_column(DateTime, default=utcnow)

    repo: Mapped[Repo] = relationship(back_populates="analysis")


# ---------------------------------------------------------------------
# schema management
# ---------------------------------------------------------------------

# columns added after the first release: (table, column, DDL type + default)
_ADDED_COLUMNS = [
    ("analyses", "coupling_json", "TEXT DEFAULT '[]'"),
    ("repos", "layout_json", "TEXT DEFAULT ''"),
    ("repos", "started_at", "TIMESTAMP"),
    ("users", "is_demo", "BOOLEAN DEFAULT FALSE"),
    ("users", "token_version", "INTEGER DEFAULT 0"),
]

_state = {"ready": False, "error": ""}
_lock = threading.Lock()


def _migrate() -> None:
    Base.metadata.create_all(engine)
    insp = inspect(engine)
    for table, col, ddl in _ADDED_COLUMNS:
        existing = {c["name"] for c in insp.get_columns(table)}
        if col not in existing:
            with engine.begin() as conn:
                conn.execute(text(f"ALTER TABLE {table} ADD COLUMN {col} {ddl}"))
            log.info("migrated: added %s.%s", table, col)
    # analyses that were running when the previous process died never finish
    with engine.begin() as conn:
        conn.execute(text(
            "UPDATE repos SET status='failed', error='Analysis was interrupted by a "
            "server restart. Click re-analyze.' WHERE status IN ('analyzing','pending')"))


def init_db(retries: int = 3, delay: float = 2.0) -> bool:
    """Create/upgrade the schema. Never raises: returns readiness instead."""
    with _lock:
        if _state["ready"]:
            return True
        for attempt in range(1, retries + 1):
            try:
                _migrate()
                _state.update(ready=True, error="")
                log.info("database ready (%s)", redact_url(DATABASE_URL).split("?")[0])
                return True
            except Exception as exc:  # noqa: BLE001 — reported via /health
                _state["error"] = type(exc).__name__
                log.warning("database not ready (attempt %d/%d): %s",
                            attempt, retries, type(exc).__name__)
                if attempt < retries:
                    time.sleep(delay * attempt)
        return False


_RETRY_EVERY_S = 10.0
_last_try = {"t": 0.0}


def db_ready() -> bool:
    """Fast path when ready; otherwise retry at most every 10 s so a dead
    database can't make every request hang on connection timeouts."""
    if _state["ready"]:
        return True
    now = time.monotonic()
    if now - _last_try["t"] < _RETRY_EVERY_S:
        return False
    _last_try["t"] = now
    return init_db(retries=1, delay=0)


def db_status() -> dict:
    db_ready()
    return {"ok": _state["ready"], "error": _state["error"] or None}


def get_db():
    from fastapi import HTTPException

    if not db_ready():
        raise HTTPException(503, "Database is unavailable. Please try again in a minute.")
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
