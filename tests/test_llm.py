import threading

import pytest
from pydantic import BaseModel

from cv_screen.llm import Budget, CachedLLM, FakeLLM, LLMParseError, QuotaExhausted, RoutedFakeLLM, make_llm
from cv_screen.models import Final, StopReason

DONE = {"score": None, "reason": "parse_failed"}


def test_fake_llm_returns_parsed_and_tokens():
    fake = FakeLLM([DONE], tokens=42)
    res = fake.ask("sys", "user", Final)
    assert res.parsed == Final(score=None, reason=StopReason.parse_failed)
    assert res.tokens == 42
    assert fake.calls == [("sys", "user")]


def test_fake_llm_invalid_dict_raises_parse_error():
    with pytest.raises(LLMParseError):
        FakeLLM([{"score": "high"}]).ask("s", "u", Final)


def test_cached_llm_second_call_hits_cache(tmp_path):
    inner = FakeLLM([DONE])
    llm = CachedLLM(inner, tmp_path)
    assert llm.ask("s", "u", Final) == llm.ask("s", "u", Final)
    assert len(inner.calls) == 1


def test_cached_llm_does_not_cache_exceptions(tmp_path):
    inner = FakeLLM([QuotaExhausted("429"), DONE])
    llm = CachedLLM(inner, tmp_path)
    with pytest.raises(QuotaExhausted):
        llm.ask("s", "u", Final)
    assert llm.ask("s", "u", Final).parsed.reason == StopReason.parse_failed


def test_cached_llm_key_depends_on_prompt(tmp_path):
    inner = FakeLLM([DONE, DONE])
    llm = CachedLLM(inner, tmp_path)
    llm.ask("s", "u1", Final)
    llm.ask("s", "u2", Final)
    assert len(inner.calls) == 2


def test_budget_reports_tokens_then_time():
    now = [0.0]
    b = Budget(max_tokens=500, max_seconds=10, clock=lambda: now[0])
    assert b.check() is None
    b.add(600)
    assert b.check() == StopReason.budget_exceeded
    b2 = Budget(max_tokens=500, max_seconds=10, clock=lambda: now[0])
    now[0] = 11.0
    assert b2.check() == StopReason.timeout
    assert b2.elapsed() == 11.0


def test_make_llm_requires_model_env(monkeypatch):
    monkeypatch.delenv("CV_SCREEN_MODEL", raising=False)
    with pytest.raises(SystemExit):
        make_llm()


class _StubChat:
    def __init__(self, outcome):
        self.outcome = outcome

    def with_structured_output(self, schema, include_raw):
        return self

    def invoke(self, messages):
        if isinstance(self.outcome, Exception):
            raise self.outcome
        return self.outcome


def test_langchain_llm_maps_provider_errors():
    from cv_screen.llm import LangChainLLM, LLMCallError

    with pytest.raises(QuotaExhausted):
        LangChainLLM("m", _StubChat(RuntimeError("429 RESOURCE_EXHAUSTED"))).ask("s", "u", Final)
    with pytest.raises(LLMCallError):
        LangChainLLM("m", _StubChat(RuntimeError("500 internal"))).ask("s", "u", Final)
    with pytest.raises(LLMParseError):
        LangChainLLM("m", _StubChat({"raw": None, "parsed": None, "parsing_error": "bad json"})).ask("s", "u", Final)


def test_langchain_llm_reads_usage_tokens():
    from types import SimpleNamespace

    from cv_screen.llm import LangChainLLM

    parsed = Final(score=None, reason=StopReason.timeout)
    raw = SimpleNamespace(usage_metadata={"total_tokens": 321})
    res = LangChainLLM("m", _StubChat({"raw": raw, "parsed": parsed, "parsing_error": None})).ask("s", "u", Final)
    assert (res.parsed, res.tokens) == (parsed, 321)


def test_cached_llm_fresh_skips_read_but_writes(tmp_path):  # I-1
    inner = FakeLLM([DONE, {"score": None, "reason": "timeout"}])
    llm = CachedLLM(inner, tmp_path)
    llm.ask("s", "u", Final)
    assert llm.ask("s", "u", Final, fresh=True).parsed.reason == StopReason.timeout
    assert llm.ask("s", "u", Final).parsed.reason == StopReason.timeout


def test_cached_llm_corrupt_entry_is_a_miss(tmp_path):  # M-1
    inner = FakeLLM([DONE, DONE])
    llm = CachedLLM(inner, tmp_path)
    llm.ask("s", "u", Final)
    for p in tmp_path.glob("*.json"):
        p.write_text("{trunc")
    assert llm.ask("s", "u", Final).parsed.reason == StopReason.parse_failed
    assert len(inner.calls) == 2


def test_langchain_llm_transient_errors_retry_later():  # I-6
    from cv_screen.llm import LangChainLLM, RetryLater

    for msg in ("503 UNAVAILABLE model overloaded", "Request timed out", "Connection reset by peer"):
        with pytest.raises(RetryLater):
            LangChainLLM("m", _StubChat(RuntimeError(msg))).ask("s", "u", Final)
    assert issubclass(QuotaExhausted, RetryLater)


class Out(BaseModel):
    x: int


def test_routed_fake_answers_by_prompt_and_raises_exceptions():
    llm = RoutedFakeLLM(lambda sys, user, schema: QuotaExhausted("429") if "boom" in user else {"x": len(user)})
    assert llm.ask("s", "abc", Out).parsed.x == 3
    with pytest.raises(QuotaExhausted):
        llm.ask("s", "boom", Out)
    assert llm.calls == [("s", "abc"), ("s", "boom")]


def test_routed_fake_invalid_answer_is_parse_error():
    with pytest.raises(LLMParseError):
        RoutedFakeLLM(lambda *_: {"y": 1}).ask("s", "u", Out)


def test_budget_add_is_thread_safe():
    b = Budget(10**9, 60)
    ts = [threading.Thread(target=lambda: [b.add(1) for _ in range(10_000)]) for _ in range(8)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    assert b.tokens == 80_000
