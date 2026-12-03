"""Background analysis jobs for BlastRadius Cloud.

Jobs run in-process (FastAPI BackgroundTasks) behind a global semaphore so a
burst of submissions can't exhaust a small instance's memory. Errors shown
to users are always safe, generic messages; details go to the server log
(with credentials redacted).
"""

from __future__ import annotations

import json
import logging
import shutil
import threading

from blastradius import PythonParser, compute_coupling

from .config import settings
from .db import Analysis, Repo, SessionLocal, utcnow
from .sources import SourceError, clone

log = logging.getLogger("blastradius.analysis")
_slots = threading.BoundedSemaphore(max(1, settings.max_concurrent_analyses))


def run_analysis(repo_id: int) -> None:
    with _slots:
        _run(repo_id)


def _run(repo_id: int) -> None:
    db = SessionLocal()
    tmpdir = ""
    try:
        repo = db.get(Repo, repo_id)
        if repo is None:
            return
        repo.status, repo.error, repo.started_at = "analyzing", "", utcnow()
        db.commit()
        try:
            tmpdir, path = clone(repo.source)
            doc = PythonParser(path, max_files=settings.max_py_files).parse()
            try:
                pairs = compute_coupling(path)
            except Exception:  # noqa: BLE001 — coupling is optional (no git history, etc.)
                pairs = []
            db.query(Analysis).filter_by(repo_id=repo.id).delete()
            db.add(Analysis(repo_id=repo.id, ir_json=doc.to_json(indent=0),
                            coupling_json=json.dumps(pairs),
                            n_nodes=len(doc.nodes), n_edges=len(doc.edges)))
            repo.status, repo.error = "ready", ""
        except SourceError as exc:
            repo.status, repo.error = "failed", str(exc)
        except ValueError as exc:
            repo.status, repo.error = "failed", str(exc)[:200] if "Python files" in str(exc) \
                else "Analysis failed."
            log.warning("analysis %s failed: %s", repo_id, type(exc).__name__)
        except Exception as exc:  # noqa: BLE001
            repo.status, repo.error = "failed", "Analysis failed. Try again or use a smaller repository."
            log.exception("analysis %s crashed: %s", repo_id, type(exc).__name__)
        db.commit()
    finally:
        if tmpdir:
            shutil.rmtree(tmpdir, ignore_errors=True)
        db.close()
