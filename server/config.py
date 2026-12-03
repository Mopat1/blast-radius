"""Central configuration for BlastRadius Cloud.

Every setting comes from the environment so that no secret ever lives in
the repository. See `.env.example` for the full list. Production refuses
to start with unsafe settings instead of silently running insecurely.
"""

from __future__ import annotations

import os
import secrets
from dataclasses import dataclass, field

try:  # local development convenience only; never required in production
    from dotenv import load_dotenv

    load_dotenv()
except ImportError:  # pragma: no cover
    pass


def _bool(name: str, default: bool = False) -> bool:
    v = os.environ.get(name)
    if v is None:
        return default
    return v.strip().lower() in {"1", "true", "yes", "on"}


def _int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


def _list(name: str, default: str = "") -> list[str]:
    return [x.strip() for x in os.environ.get(name, default).split(",") if x.strip()]


DEFAULT_GIT_HOSTS = "github.com,gitlab.com,bitbucket.org,codeberg.org"


@dataclass(frozen=True)
class Settings:
    env: str
    database_url: str
    secret: str
    secret_is_ephemeral: bool
    # browser / network
    cors_origins: list[str]
    allowed_hosts: list[str]
    cookie_secure: bool
    trusted_proxy_hops: int
    # repository sources
    allowed_git_hosts: list[str]
    allow_local_paths: bool
    clone_timeout_s: int
    max_repo_mb: int
    max_py_files: int
    max_repos_per_user: int
    max_concurrent_analyses: int
    # auth
    token_ttl_hours: int
    max_failed_logins: int
    lockout_minutes: int
    # features
    demo_repo: str
    sample_repo: str
    # AI providers (all optional; tried in order Groq -> custom -> Gemini -> built-in)
    groq_api_key: str | None = field(repr=False, default=None)
    groq_model: str = "openai/gpt-oss-120b"
    ai_api_key: str | None = field(repr=False, default=None)
    ai_base_url: str = ""
    ai_model: str = ""
    ai_provider_name: str = "Custom"
    gemini_api_key: str | None = field(repr=False, default=None)
    ai_model_gemini: str = "gemini-3.5-flash-lite"

    @property
    def is_production(self) -> bool:
        return self.env == "production"

    def __repr__(self) -> str:  # never print secrets, even by accident
        return f"Settings(env={self.env!r}, db={redact_url(self.database_url)!r})"


def redact_url(url: str) -> str:
    """postgresql://user:pass@host/db -> postgresql://user:***@host/db"""
    if "://" not in url or "@" not in url:
        return url
    scheme, rest = url.split("://", 1)
    creds, host = rest.rsplit("@", 1)
    user = creds.split(":", 1)[0]
    return f"{scheme}://{user}:***@{host}"


def _secret(*names: str) -> str | None:
    """First non-empty env var among `names`, with pasted whitespace removed."""
    for n in names:
        v = (os.environ.get(n) or "").strip()
        if v:
            return v
    return None


def load_settings() -> Settings:
    env = os.environ.get("ENV", "development").strip().lower()
    prod = env == "production"

    secret = os.environ.get("BLASTRADIUS_SECRET", "")
    ephemeral = False
    if not secret:
        if prod:
            raise RuntimeError("BLASTRADIUS_SECRET must be set in production.")
        secret, ephemeral = secrets.token_urlsafe(64), True
    elif prod and len(secret) < 32:
        raise RuntimeError("BLASTRADIUS_SECRET must be at least 32 characters.")

    db = os.environ.get("BLASTRADIUS_DB") or os.environ.get("DATABASE_URL") or "sqlite:///blastradius.db"

    allow_local = _bool("BLASTRADIUS_ALLOW_LOCAL_PATHS", default=not prod)
    if prod and allow_local:
        raise RuntimeError("BLASTRADIUS_ALLOW_LOCAL_PATHS cannot be enabled in production.")

    cors = _list("BLASTRADIUS_CORS")
    if prod and "*" in cors:
        raise RuntimeError("BLASTRADIUS_CORS='*' is not allowed in production.")

    return Settings(
        env=env,
        database_url=db,
        secret=secret,
        secret_is_ephemeral=ephemeral,
        cors_origins=cors,
        allowed_hosts=_list("BLASTRADIUS_ALLOWED_HOSTS", "*" if not prod else ""),
        cookie_secure=_bool("BLASTRADIUS_COOKIE_SECURE", default=prod),
        trusted_proxy_hops=_int("BLASTRADIUS_TRUSTED_PROXY_HOPS", 1 if prod else 0),
        allowed_git_hosts=[h.lower() for h in _list("BLASTRADIUS_GIT_HOSTS", DEFAULT_GIT_HOSTS)],
        allow_local_paths=allow_local,
        clone_timeout_s=_int("BLASTRADIUS_CLONE_TIMEOUT", 120),
        max_repo_mb=_int("BLASTRADIUS_MAX_REPO_MB", 250),
        max_py_files=_int("BLASTRADIUS_MAX_PY_FILES", 15000),
        max_repos_per_user=_int("BLASTRADIUS_MAX_REPOS_PER_USER", 10),
        max_concurrent_analyses=_int("BLASTRADIUS_MAX_CONCURRENT_ANALYSES", 2),
        token_ttl_hours=_int("BLASTRADIUS_TOKEN_TTL_HOURS", 12),
        max_failed_logins=_int("BLASTRADIUS_MAX_FAILED_LOGINS", 5),
        lockout_minutes=_int("BLASTRADIUS_LOCKOUT_MINUTES", 15),
        demo_repo=os.environ.get("BLASTRADIUS_DEMO_REPO", "https://github.com/pallets/click"),
        sample_repo=os.environ.get("BLASTRADIUS_SAMPLE_REPO", ""),
        groq_api_key=_secret("GROQ_API_KEY"),
        groq_model=_secret("GROQ_MODEL") or "openai/gpt-oss-120b",
        ai_api_key=_secret("AI_API_KEY"),
        ai_base_url=_secret("AI_BASE_URL") or "",
        ai_model=_secret("AI_MODEL") or "",
        ai_provider_name=_secret("AI_PROVIDER_NAME") or "Custom",
        gemini_api_key=_secret("GEMINI_API_KEY", "GOOGLE_API_KEY"),
        ai_model_gemini=_secret("GEMINI_MODEL", "BLASTRADIUS_AI_MODEL") or "gemini-3.5-flash-lite",
    )


settings = load_settings()
