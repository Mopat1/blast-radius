"""Repository sources: validation and sandboxed cloning.

Only public https git URLs on an allowlist of hosts are accepted in
production. That rules out, by construction:
- reading the server's own filesystem (local paths),
- SSRF to internal services (arbitrary hosts, IP literals, odd ports),
- credentials stored in the database or echoed in errors (userinfo in URL),
- exotic git transports (ext::, file://, ssh) that can execute commands.

Clones run with a scrubbed environment, no prompts, no symlinks, no
submodules, a timeout, and a size cap.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from .config import settings


class SourceError(ValueError):
    """Raised with a message that is safe to show to the user."""


_SEGMENT = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$")


def validate_source(source: str) -> str:
    """Return a normalized source or raise SourceError."""
    source = (source or "").strip()
    if not source:
        raise SourceError("Enter a repository URL.")
    if len(source) > 300:
        raise SourceError("Repository URL is too long.")

    if not source.lower().startswith("https://"):
        if settings.allow_local_paths and not source.startswith(("http://", "git@", "ssh://", "ext::", "file:")):
            p = Path(source).expanduser().resolve()
            if not p.is_dir():
                raise SourceError("That local directory does not exist.")
            return str(p)
        raise SourceError("Use a public https URL, e.g. https://github.com/pallets/click")

    parts = urlsplit(source)
    if parts.username or parts.password or "@" in parts.netloc:
        raise SourceError("Remove credentials from the URL. Only public repositories are supported.")
    if parts.port not in (None, 443):
        raise SourceError("Custom ports are not allowed.")
    host = (parts.hostname or "").lower()
    if host not in settings.allowed_git_hosts:
        allowed = ", ".join(settings.allowed_git_hosts)
        raise SourceError(f"Unsupported host. Allowed: {allowed}.")
    if parts.query or parts.fragment:
        raise SourceError("Remove the query string from the URL.")

    segs = [s for s in parts.path.split("/") if s]
    if segs and segs[-1].endswith(".git"):
        segs[-1] = segs[-1][:-4]
    # github.com/owner/repo, gitlab.com/group/subgroup/repo (max 4 levels)
    if not 2 <= len(segs) <= 4 or not all(_SEGMENT.match(s) for s in segs):
        raise SourceError("That doesn't look like a repository URL (expected https://host/owner/repo).")
    if any(s in {".", ".."} or s.startswith("-") for s in segs):
        raise SourceError("Invalid repository path.")
    return f"https://{host}/{'/'.join(segs)}"


# Network settings git may legitimately need (corporate proxies, custom CAs).
# Everything else — including every secret the server holds — is dropped.
_PASSTHROUGH = ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy",
                "SSL_CERT_FILE", "SSL_CERT_DIR", "GIT_SSL_CAINFO")


def _git_env(home: str) -> dict[str, str]:
    return {
        **{k: os.environ[k] for k in _PASSTHROUGH if k in os.environ},
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": home,                       # no user-level git config
        "GIT_CONFIG_NOSYSTEM": "1",         # no system-level git config
        "GIT_TERMINAL_PROMPT": "0",         # never block waiting for credentials
        "GIT_ASKPASS": "/bin/false",
        "SSH_ASKPASS": "/bin/false",
        "GIT_LFS_SKIP_SMUDGE": "1",
        "LANG": "C.UTF-8",
    }


def _dir_size_mb(path: Path) -> float:
    total = 0
    for root, _dirs, files in os.walk(path, followlinks=False):
        for f in files:
            fp = os.path.join(root, f)
            if not os.path.islink(fp):
                try:
                    total += os.path.getsize(fp)
                except OSError:
                    pass
    return total / (1024 * 1024)


def clone(source: str) -> tuple[str, str]:
    """Clone `source` into a temp dir. Returns (tmpdir, repo_path).

    Caller must `shutil.rmtree(tmpdir)`. Raises SourceError with a safe
    message on any failure.
    """
    if not source.startswith("https://"):
        return "", source  # validated local path (development only)

    tmpdir = tempfile.mkdtemp(prefix="br-")
    repo = os.path.join(tmpdir, "repo")
    cmd = [
        "git",
        "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
        "-c", "core.symlinks=false", "-c", "core.hooksPath=/dev/null",
        "-c", "submodule.recurse=false", "-c", "http.followRedirects=false",
        "clone", "--depth", "300", "--single-branch", "--no-tags",
        "--", source, repo,
    ]
    try:
        subprocess.run(cmd, check=True, capture_output=True, timeout=settings.clone_timeout_s,
                       env=_git_env(tmpdir), stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        shutil.rmtree(tmpdir, ignore_errors=True)
        raise SourceError("Cloning took too long. The repository may be too large.") from None
    except subprocess.CalledProcessError as exc:
        shutil.rmtree(tmpdir, ignore_errors=True)
        err = (exc.stderr or b"").decode(errors="ignore").lower()
        if "not found" in err or "could not read username" in err or "authentication" in err:
            raise SourceError("Repository not found, or it is private.") from None
        raise SourceError("Could not clone the repository.") from None

    if _dir_size_mb(Path(repo)) > settings.max_repo_mb:
        shutil.rmtree(tmpdir, ignore_errors=True)
        raise SourceError(f"Repository is larger than {settings.max_repo_mb} MB.")
    return tmpdir, repo
