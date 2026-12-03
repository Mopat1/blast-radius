"""BlastRadius Cloud — FastAPI application.

Run locally:   uvicorn server.main:app --reload
API docs:      http://localhost:8000/api/docs   (disabled in production)
Dashboard:     http://localhost:8000/           (React build in web/dist)

All JSON endpoints live under /api. Everything else serves the React app.
"""

from __future__ import annotations

import json
import logging
import secrets
import threading
from collections import OrderedDict
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated

from fastapi import BackgroundTasks, Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, EmailStr, Field, field_validator
from sqlalchemy.orm import Session
from starlette.exceptions import HTTPException as StarletteHTTPException

from blastradius import BlastEngine, IRDocument, build_graph, coupling_map

from . import ai
from .analysis import run_analysis
from .auth import (
    current_session,
    current_user,
    end_session,
    hash_password,
    login_guard,
    password_problem,
    start_session,
    verify_password,
    writable_user,
)
from .config import settings
from .db import Repo, User, db_status, get_db, init_db
from .security import BodySizeLimit, GlobalRateLimit, SecurityHeaders, configure_logging, limit, limiter
from .sources import SourceError, validate_source

VERSION = "0.8.0"
configure_logging()
log = logging.getLogger("blastradius.api")



@asynccontextmanager
async def lifespan(_app):
    if settings.secret_is_ephemeral:
        log.warning("BLASTRADIUS_SECRET not set: using a temporary secret (sessions reset on restart)")
    init_db()
    yield


app = FastAPI(
    title="BlastRadius Cloud",
    lifespan=lifespan,
    version=VERSION,
    docs_url=None if settings.is_production else "/api/docs",
    redoc_url=None,
    openapi_url=None if settings.is_production else "/api/openapi.json",
)

# Middleware order: the last added runs first.
app.add_middleware(BodySizeLimit)
app.add_middleware(GlobalRateLimit)
if settings.cors_origins:
    app.add_middleware(CORSMiddleware, allow_origins=settings.cors_origins,
                       allow_credentials=True, allow_methods=["GET", "POST", "PUT", "DELETE"],
                       allow_headers=["Content-Type", "X-CSRF-Token"], max_age=600)
app.add_middleware(SecurityHeaders)


@app.middleware("http")
async def host_check(request: Request, call_next):
    """Reject unexpected Host headers (health checks are exempt)."""
    hosts = settings.allowed_hosts
    if hosts and "*" not in hosts and request.url.path != "/health":
        host = request.headers.get("host", "").split(":")[0].lower()
        if host not in hosts:
            return JSONResponse({"detail": "Invalid host."}, status_code=400)
    return await call_next(request)


# ---------------------------------------------------------------------
# errors: never leak internals
# ---------------------------------------------------------------------

@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, exc: RequestValidationError):
    # FastAPI's default echoes submitted values (e.g. passwords) back; don't.
    errors = [{"field": ".".join(str(p) for p in e.get("loc", []) if p != "body"),
               "msg": e.get("msg", "invalid")} for e in exc.errors()]
    return JSONResponse({"detail": errors}, status_code=422)


@app.exception_handler(StarletteHTTPException)
async def http_error(request: Request, exc: StarletteHTTPException):
    return JSONResponse({"detail": exc.detail}, status_code=exc.status_code,
                        headers=getattr(exc, "headers", None))


@app.exception_handler(Exception)
async def unhandled(request: Request, exc: Exception):
    rid = getattr(request.state, "request_id", "-")
    log.exception("unhandled error rid=%s path=%s: %s", rid, request.url.path, type(exc).__name__)
    return JSONResponse({"detail": "Something went wrong.", "request_id": rid}, status_code=500)


# ---------------------------------------------------------------------
# schemas
# ---------------------------------------------------------------------

class Credentials(BaseModel):
    email: EmailStr = Field(max_length=254)
    password: str = Field(min_length=1, max_length=128)

    @field_validator("email")
    @classmethod
    def _lower(cls, v: str) -> str:
        return v.strip().lower()


class PasswordConfirm(BaseModel):
    password: str = Field(min_length=1, max_length=128)


class RepoIn(BaseModel):
    name: str = Field(min_length=1, max_length=80, pattern=r"^[A-Za-z0-9][A-Za-z0-9 ._()-]*$")
    source: str = Field(min_length=1, max_length=300)


class ExplainIn(BaseModel):
    target: str = Field(min_length=1, max_length=300)


class LayoutIn(BaseModel):
    layout: dict


# ---------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------

def user_limit(rule: str):
    def dep(user: User = Depends(current_user)) -> None:
        limiter.check(rule, f"user:{user.id}")
    return dep


def _owned(repo_id: int, user: User, db: Session) -> Repo:
    repo = db.get(Repo, repo_id)
    if repo is None or repo.owner_id != user.id:
        raise HTTPException(404, "Repository not found.")
    return repo


_ENGINES: OrderedDict[tuple[int, str], tuple[IRDocument, BlastEngine]] = OrderedDict()
_ENGINES_LOCK = threading.Lock()


def _loaded(repo: Repo) -> tuple[IRDocument, BlastEngine]:
    """Parsed graph for a repo, cached per analysis run (LRU, 6 entries)."""
    if repo.status != "ready" or repo.analysis is None:
        raise HTTPException(409, f"Analysis not ready (status: {repo.status}).")
    a = repo.analysis
    key = (a.id, str(a.finished_at))
    with _ENGINES_LOCK:
        if key in _ENGINES:
            _ENGINES.move_to_end(key)
            return _ENGINES[key]
    doc = IRDocument.from_dict(json.loads(a.ir_json))
    built = (doc, BlastEngine(build_graph(doc)))
    with _ENGINES_LOCK:
        _ENGINES[key] = built
        while len(_ENGINES) > 6:
            _ENGINES.popitem(last=False)
    return built


def _coupling(repo: Repo):
    try:
        pairs = json.loads(repo.analysis.coupling_json or "[]")
        return coupling_map(pairs) if pairs else None
    except (ValueError, TypeError):
        return None


def _repo_out(r: Repo) -> dict:
    return {
        "id": r.id, "name": r.name, "source": r.source, "status": r.status, "error": r.error,
        "n_nodes": r.analysis.n_nodes if r.analysis else 0,
        "n_edges": r.analysis.n_edges if r.analysis else 0,
        "analyzed_at": r.analysis.finished_at.isoformat() + "Z" if r.analysis else None,
    }


def _queue(repo: Repo, tasks: BackgroundTasks, db: Session) -> None:
    repo.status, repo.error = "pending", ""
    db.commit()
    tasks.add_task(run_analysis, repo.id)


# ---------------------------------------------------------------------
# health + meta
# ---------------------------------------------------------------------

@app.get("/health", include_in_schema=False)
def health():
    """Liveness for Render: always 200 while the process runs."""
    return {"status": "ok", "version": VERSION, "db": "up" if db_status()["ok"] else "down"}


@app.get("/api/meta")
def meta():
    return {"version": VERSION, "ai": ai.is_configured(), "demo": bool(settings.demo_repo),
            "git_hosts": settings.allowed_git_hosts}


# ---------------------------------------------------------------------
# auth
# ---------------------------------------------------------------------

@app.post("/api/auth/register", status_code=201, dependencies=[Depends(limit("register"))])
def register(creds: Credentials, response: Response, tasks: BackgroundTasks,
             db: Session = Depends(get_db)):
    if problem := password_problem(creds.password, creds.email):
        raise HTTPException(422, problem)
    if db.query(User).filter_by(email=creds.email).first():
        raise HTTPException(409, "An account with this email already exists.")
    user = User(email=creds.email, password_hash=hash_password(creds.password))
    db.add(user)
    db.commit()
    if settings.sample_repo:
        try:
            src = validate_source(settings.sample_repo)
            repo = Repo(owner_id=user.id, name="sample", source=src)
            db.add(repo)
            db.commit()
            tasks.add_task(run_analysis, repo.id)
        except SourceError:
            log.warning("BLASTRADIUS_SAMPLE_REPO is not an allowed source; skipped")
    return start_session(response, user)


@app.post("/api/auth/login", dependencies=[Depends(limit("login"))])
def login(creds: Credentials, response: Response, db: Session = Depends(get_db)):
    limiter.check("login_acct", creds.email)
    if login_guard.locked(creds.email):
        raise HTTPException(429, "Too many failed attempts. Try again in a few minutes.",
                            headers={"Retry-After": str(settings.lockout_minutes * 60)})
    user = db.query(User).filter_by(email=creds.email).first()
    ok, rehash = verify_password(creds.password, user.password_hash if user and not user.is_demo else None)
    if not ok:
        login_guard.fail(creds.email)
        raise HTTPException(401, "Invalid email or password.")
    login_guard.success(creds.email)
    if rehash:
        user.password_hash = hash_password(creds.password)
        db.commit()
    return start_session(response, user)


DEMO_EMAIL = "demo@blastradius.dev"


@app.post("/api/auth/demo", dependencies=[Depends(limit("demo"))])
def demo_login(response: Response, tasks: BackgroundTasks, db: Session = Depends(get_db)):
    if not settings.demo_repo:
        raise HTTPException(404, "Demo is disabled.")
    try:
        src = validate_source(settings.demo_repo)
    except SourceError:
        log.error("BLASTRADIUS_DEMO_REPO is not an allowed source")
        raise HTTPException(503, "Demo is unavailable.") from None
    user = db.query(User).filter_by(email=DEMO_EMAIL).first()
    if user is None:
        # random password nobody knows; demo logins never check it
        user = User(email=DEMO_EMAIL, password_hash=hash_password(secrets.token_urlsafe(32)),
                    is_demo=True)
        db.add(user)
        db.commit()
    elif not user.is_demo:
        user.is_demo = True
        db.commit()
    repo = db.query(Repo).filter_by(owner_id=user.id, name="click-demo").first()
    if repo is None:
        repo = Repo(owner_id=user.id, name="click-demo", source=src)
        db.add(repo)
        db.commit()
        _queue(repo, tasks, db)
    elif repo.status == "failed":
        _queue(repo, tasks, db)
    return start_session(response, user)


@app.get("/api/auth/me")
def me(session=Depends(current_session)):
    from .auth import csrf_for
    user, payload = session
    return {"email": user.email, "demo": user.is_demo, "csrf": csrf_for(payload["jti"])}


@app.post("/api/auth/logout", status_code=204)
def logout(response: Response, user: User = Depends(current_user), db: Session = Depends(get_db)):
    if not user.is_demo:            # the demo account is shared: don't sign everyone out
        user.token_version += 1     # revokes every session for this account
        db.commit()
    end_session(response)


@app.delete("/api/auth/me", status_code=204)
def delete_account(body: PasswordConfirm, response: Response,
                   user: User = Depends(writable_user), db: Session = Depends(get_db)):
    ok, _ = verify_password(body.password, user.password_hash)
    if not ok:
        raise HTTPException(403, "Password is incorrect.")
    db.delete(user)
    db.commit()
    end_session(response)


# ---------------------------------------------------------------------
# repositories
# ---------------------------------------------------------------------

@app.get("/api/repos")
def list_repos(user: User = Depends(current_user)):
    return [_repo_out(r) for r in sorted(user.repos, key=lambda r: r.id)]


@app.post("/api/repos", status_code=201, dependencies=[Depends(user_limit("repo_add"))])
def create_repo(body: RepoIn, tasks: BackgroundTasks,
                user: User = Depends(writable_user), db: Session = Depends(get_db)):
    try:
        source = validate_source(body.source)
    except SourceError as exc:
        raise HTTPException(422, str(exc)) from None
    name = body.name.strip()
    if len(user.repos) >= settings.max_repos_per_user:
        raise HTTPException(409, f"You can have up to {settings.max_repos_per_user} repositories. "
                                 "Delete one to add another.")
    if db.query(Repo).filter_by(owner_id=user.id, name=name).first():
        raise HTTPException(409, "A repository with that name already exists.")
    repo = Repo(owner_id=user.id, name=name, source=source)
    db.add(repo)
    db.commit()
    _queue(repo, tasks, db)
    return _repo_out(repo)


@app.post("/api/repos/{repo_id}/analyze", dependencies=[Depends(user_limit("analyze"))])
def reanalyze(repo_id: int, tasks: BackgroundTasks,
              user: User = Depends(writable_user), db: Session = Depends(get_db)):
    repo = _owned(repo_id, user, db)
    if repo.status in ("pending", "analyzing"):
        raise HTTPException(409, "Analysis is already running.")
    _queue(repo, tasks, db)
    return _repo_out(repo)


@app.delete("/api/repos/{repo_id}", status_code=204)
def delete_repo(repo_id: int, user: User = Depends(writable_user), db: Session = Depends(get_db)):
    db.delete(_owned(repo_id, user, db))
    db.commit()


# ---------------------------------------------------------------------
# analysis results
# ---------------------------------------------------------------------

Heavy = Depends(user_limit("heavy"))


@app.get("/api/repos/{repo_id}/graph", dependencies=[Heavy])
def graph(repo_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    doc, _ = _loaded(_owned(repo_id, user, db))
    return doc.to_dict()


@app.get("/api/repos/{repo_id}/impact", dependencies=[Heavy])
def impact(repo_id: int, target: Annotated[str, Query(min_length=1, max_length=300)],
           user: User = Depends(current_user), db: Session = Depends(get_db)):
    repo = _owned(repo_id, user, db)
    _, engine = _loaded(repo)
    matches = engine.find(target)
    if not matches:
        raise HTTPException(404, "No symbol matches that name.")
    if len(matches) > 1 and target not in matches:
        return {"ambiguous": True, "candidates": matches[:20]}
    return {"ambiguous": False,
            **engine.blast_radius(matches[0], coupling=_coupling(repo)).to_dict()}


@app.get("/api/repos/{repo_id}/hotspots", dependencies=[Heavy])
def hotspots(repo_id: int, limit_: Annotated[int, Query(alias="limit", ge=1, le=50)] = 10,
             user: User = Depends(current_user), db: Session = Depends(get_db)):
    _, engine = _loaded(_owned(repo_id, user, db))
    scored = []
    for n, data in engine.g.nodes(data=True):
        if data.get("kind") in ("function", "method"):
            r = engine.blast_radius(n)
            scored.append({"id": n, "risk": r.risk_score, "level": r.risk_level,
                           "callers": len(r.affected_functions),
                           "endpoints": len(r.affected_endpoints),
                           "tests": len(r.affected_tests),
                           "file": data.get("file"), "line": data.get("line")})
    scored.sort(key=lambda x: -x["risk"])
    return {"hotspots": scored[:limit_]}


@app.get("/api/repos/{repo_id}/search", dependencies=[Heavy])
def search(repo_id: int, q: Annotated[str, Query(min_length=1, max_length=100)],
           user: User = Depends(current_user), db: Session = Depends(get_db)):
    doc, _ = _loaded(_owned(repo_id, user, db))
    ql = q.lower()
    hits = [{"id": n.id, "kind": n.kind.value, "file": n.file, "line": n.line}
            for n in doc.nodes if ql in n.id.lower()]
    return {"query": q, "results": hits[:50]}


@app.post("/api/repos/{repo_id}/explain", dependencies=[Depends(user_limit("explain"))])
def explain(repo_id: int, body: ExplainIn, user: User = Depends(current_user),
            db: Session = Depends(get_db)):
    if not ai.is_configured():
        raise HTTPException(503, "AI explanations are not configured on this server.")
    repo = _owned(repo_id, user, db)
    _, engine = _loaded(repo)
    matches = engine.find(body.target)
    if not matches:
        raise HTTPException(404, "No symbol matches that name.")
    if len(matches) > 1 and body.target not in matches:
        raise HTTPException(400, "Ambiguous name; pass the fully qualified symbol.")
    report = engine.blast_radius(matches[0], coupling=_coupling(repo)).to_dict()
    try:
        text = ai.explain_impact(report, cache_key=f"{repo.analysis.id}:{matches[0]}")
    except ai.AIError as exc:
        raise HTTPException(502, str(exc)) from None
    return {"target": matches[0], "explanation": text}


@app.get("/api/repos/{repo_id}/layout")
def get_layout(repo_id: int, user: User = Depends(current_user), db: Session = Depends(get_db)):
    repo = _owned(repo_id, user, db)
    try:
        return {"layout": json.loads(repo.layout_json) if repo.layout_json else None}
    except ValueError:
        return {"layout": None}


@app.put("/api/repos/{repo_id}/layout")
def put_layout(repo_id: int, body: LayoutIn, user: User = Depends(writable_user),
               db: Session = Depends(get_db)):
    repo = _owned(repo_id, user, db)
    repo.layout_json = json.dumps(body.layout)
    db.commit()
    return {"ok": True}


# ---------------------------------------------------------------------
# React app (built into web/dist)
# ---------------------------------------------------------------------

DIST = Path(__file__).resolve().parent.parent / "web" / "dist"

if (DIST / "assets").is_dir():
    app.mount("/assets", StaticFiles(directory=DIST / "assets"), name="assets")


@app.api_route("/api/{rest:path}", methods=["GET", "POST", "PUT", "DELETE"], include_in_schema=False)
def api_not_found(rest: str):
    raise HTTPException(404, "Not found.")


@app.get("/{path:path}", include_in_schema=False)
def spa(path: str):
    index = DIST / "index.html"
    if path:
        candidate = (DIST / path).resolve()
        if candidate.is_file() and candidate.is_relative_to(DIST) and candidate.name != "index.html":
            return FileResponse(candidate)
    if index.is_file():
        return FileResponse(index)
    return JSONResponse({"detail": "Frontend not built. Run: cd web && npm ci && npm run build"},
                        status_code=503)
