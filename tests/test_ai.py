"""AI notes: provider order, fallback, and no key leakage."""
import dataclasses
import logging

import httpx
import pytest

import server.ai as ai

REPORT = {
    "target": "app.tax.calc_tax", "affected_functions": ["app.cart.total", "app.api.checkout"],
    "affected_files": ["app/api.py", "app/cart.py", "app/tax.py"],
    "affected_endpoints": ["endpoint:POST /checkout"], "affected_tests": ["tests.test_tax.test_rate"],
    "coupled_files": ["app/rates.py"], "call_depth": 2, "risk_score": 1.6, "risk_level": "MEDIUM",
    "depths": {"app.cart.total": 1, "app.api.checkout": 2},
    "risk_breakdown": {"callers": 0.8, "endpoints": 0.3, "tests": 0.2, "depth": 0.2, "coupled": 0.15},
}
GROQ_KEY = "gsk_" + "k" * 40


@pytest.fixture(autouse=True)
def _clear_cache():
    ai._cache.clear()
    yield
    ai._cache.clear()


def configure(monkeypatch, **kw):
    monkeypatch.setattr(ai, "settings", dataclasses.replace(ai.settings, **kw))


class FakeResponse:
    def __init__(self, status, payload=None):
        self.status_code, self._payload = status, payload or {}
        self.request = httpx.Request("POST", "https://api.groq.com/openai/v1/chat/completions")

    def raise_for_status(self):
        if self.status_code >= 400:
            raise httpx.HTTPStatusError("err", request=self.request, response=self)

    def json(self):
        return self._payload


def test_no_providers_means_builtin(monkeypatch):
    configure(monkeypatch, groq_api_key=None, gemini_api_key=None, ai_api_key=None)
    assert ai.status() == {"ai": True, "ai_provider": "built-in"}
    text, source = ai.explain_impact(REPORT, "k")
    assert source == "built-in"
    assert "calc_tax reaches 2 functions across 3 files, including 1 API endpoint" in text
    assert "- test_rate" in text and "app/rates.py" in text


def test_groq_is_used_first_with_safe_params(monkeypatch):
    configure(monkeypatch, groq_api_key=GROQ_KEY, gemini_api_key="g-key", ai_api_key=None)
    seen = {}

    def fake_post(url, json, timeout, headers):
        seen.update(url=url, body=json, auth=headers["Authorization"])
        return FakeResponse(200, {"choices": [{"message": {"content": "SUMMARY: ok\nRISK: fine"}}]})

    monkeypatch.setattr(ai.httpx, "post", fake_post)
    text, source = ai.explain_impact(REPORT, "k")
    assert source == "Groq (openai/gpt-oss-120b)" and text.startswith("SUMMARY: ok")
    assert seen["url"] == "https://api.groq.com/openai/v1/chat/completions"
    assert seen["body"]["reasoning_effort"] == "low" and seen["body"]["include_reasoning"] is False
    assert seen["auth"] == f"Bearer {GROQ_KEY}"
    assert "def " not in str(seen["body"]["messages"])          # never source code, only the summary


def test_failures_fall_through_to_builtin_and_never_leak_keys(monkeypatch, caplog):
    configure(monkeypatch, groq_api_key=GROQ_KEY, gemini_api_key=None, ai_api_key=None)
    monkeypatch.setattr(ai.httpx, "post", lambda *a, **k: FakeResponse(401))
    with caplog.at_level(logging.WARNING, logger="blastradius.ai"):
        text, source = ai.explain_impact(REPORT, "k")
    assert source == "built-in" and text.startswith("SUMMARY:")
    assert "HTTP 401" in caplog.text and GROQ_KEY not in caplog.text
    # built-in results aren't cached, so the next click retries the AI
    monkeypatch.setattr(ai.httpx, "post", lambda *a, **k: FakeResponse(
        200, {"choices": [{"message": {"content": "SUMMARY: back"}}]}))
    assert ai.explain_impact(REPORT, "k")[1].startswith("Groq")


def test_network_errors_fall_through(monkeypatch):
    configure(monkeypatch, groq_api_key=GROQ_KEY, gemini_api_key=None, ai_api_key=None)

    def boom(*a, **k):
        raise httpx.ConnectTimeout("timeout")
    monkeypatch.setattr(ai.httpx, "post", boom)
    assert ai.explain_impact(REPORT, "k")[1] == "built-in"


def test_env_keys_are_trimmed_and_aliases_work(monkeypatch):
    from server.config import load_settings
    monkeypatch.setenv("GROQ_API_KEY", "  gsk_abc \n")
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.setenv("GOOGLE_API_KEY", "AIza-test")
    s = load_settings()
    assert s.groq_api_key == "gsk_abc" and s.gemini_api_key == "AIza-test"
    assert "gsk_abc" not in repr(s) and "AIza-test" not in repr(s)


def test_builtin_note_handles_unguarded_and_isolated_code():
    lonely = {**REPORT, "affected_functions": [], "affected_tests": [], "affected_endpoints": [],
              "coupled_files": [], "depths": {}, "call_depth": 0, "risk_score": 0, "risk_level": "LOW",
              "risk_breakdown": {k: 0 for k in REPORT["risk_breakdown"]}}
    assert "Nothing in the analyzed code calls calc_tax" in ai.builtin_note(lonely)
    unguarded = {**REPORT, "affected_tests": []}
    note = ai.builtin_note(unguarded)
    assert "no test reaches this code" in note and "unguarded" in note
