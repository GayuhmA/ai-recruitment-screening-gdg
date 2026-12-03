import hashlib
import json
import os
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol, TypeVar

from pydantic import BaseModel, ValidationError

from cv_screen.models import StopReason

T = TypeVar("T", bound=BaseModel)


@dataclass
class LLMResult[R: BaseModel]:
    parsed: R
    tokens: int


class LLMParseError(Exception):
    """Model output did not validate against the schema."""


class LLMCallError(Exception):
    """Provider error other than quota; recorded as tool_error."""


class RetryLater(Exception):
    """Not the CV's fault (quota, overload, network). Never recorded in a trace, so a later run retries the CV."""


class QuotaExhausted(RetryLater):
    """Rate limit / quota hit."""


class ProviderUnavailable(RetryLater):
    """Provider overloaded, timed out or unreachable."""


class StructuredLLM(Protocol):
    model: str

    def ask(self, system: str, user: str, schema: type[T], fresh: bool = False) -> LLMResult[T]: ...


class FakeLLM:
    def __init__(self, responses: list[dict | Exception], tokens: int = 100, model: str = "fake"):
        self.responses = list(responses)
        self.tokens = tokens
        self.model = model
        self.calls: list[tuple[str, str]] = []

    def ask(self, system: str, user: str, schema: type[T], fresh: bool = False) -> LLMResult[T]:
        self.calls.append((system, user))
        return _fake_answer(self.responses.pop(0), schema, self.tokens)


def _fake_answer[R: BaseModel](item: dict | Exception, schema: type[R], tokens: int) -> LLMResult[R]:
    if isinstance(item, Exception):
        raise item
    try:
        return LLMResult(schema.model_validate(item), tokens)
    except ValidationError as e:
        raise LLMParseError(str(e)) from e


class RoutedFakeLLM:
    """Fake whose answer depends on the prompt, not on call order: parallel graph branches call in any order."""

    def __init__(self, route: Callable[[str, str, type[BaseModel]], dict | Exception], tokens: int = 100,
                 model: str = "fake"):
        self.route = route
        self.tokens = tokens
        self.model = model
        self.calls: list[tuple[str, str]] = []
        self._lock = threading.Lock()

    def ask(self, system: str, user: str, schema: type[T], fresh: bool = False) -> LLMResult[T]:
        with self._lock:
            self.calls.append((system, user))
            item = self.route(system, user, schema)
        return _fake_answer(item, schema, self.tokens)


class CachedLLM:
    def __init__(self, inner: StructuredLLM, cache_dir: Path):
        self.inner = inner
        self.model = inner.model
        self.cache_dir = cache_dir

    def ask(self, system: str, user: str, schema: type[T], fresh: bool = False) -> LLMResult[T]:
        """fresh=True skips the cached answer (still stores the new one)."""
        key = hashlib.sha256(
            json.dumps([self.model, system, user, schema.model_json_schema()], sort_keys=True).encode()
        ).hexdigest()
        path = self.cache_dir / f"{key}.json"
        if path.is_file() and not fresh:
            try:
                hit = json.loads(path.read_text())
                return LLMResult(schema.model_validate(hit["parsed"]), hit["tokens"])
            except (ValueError, KeyError):
                pass  # truncated by an interrupted write: treat as a miss
        res = self.inner.ask(system, user, schema)
        write_atomic(path, json.dumps({"parsed": res.parsed.model_dump(mode="json"), "tokens": res.tokens}))
        return res


def write_atomic(path: Path, text: str) -> None:
    """Write via a temp file so a Ctrl-C never leaves truncated JSON behind."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(text)
    os.replace(tmp, path)


class LangChainLLM:
    # shortcut: checked by a manual smoke test only, not in CI; add recorded-response tests if provider behaviour drifts.
    def __init__(self, model: str, chat):
        self.model = model
        self.chat = chat

    def ask(self, system: str, user: str, schema: type[T], fresh: bool = False) -> LLMResult[T]:
        try:
            out = self.chat.with_structured_output(schema, include_raw=True).invoke(
                [("system", system), ("human", user)]
            )
        except Exception as e:
            msg = str(e)
            if "429" in msg or "RESOURCE_EXHAUSTED" in msg:
                raise QuotaExhausted(msg) from e
            if any(s in msg.lower() for s in ("503", "unavailable", "overloaded", "timed out", "timeout", "connection")):
                raise ProviderUnavailable(msg) from e
            raise LLMCallError(msg) from e
        if out.get("parsing_error") or out.get("parsed") is None:
            raise LLMParseError(str(out.get("parsing_error")))
        usage = getattr(out["raw"], "usage_metadata", None) or {}
        return LLMResult(out["parsed"], usage.get("total_tokens", 0))


def _chat_model(model: str, rpm: float):
    from langchain_core.rate_limiters import InMemoryRateLimiter

    provider, _, name = model.partition(":")
    limiter = InMemoryRateLimiter(requests_per_second=rpm / 60)
    # shortcut: one provider wired; add a branch per provider when one is needed.
    if provider == "google_genai":
        from langchain_google_genai import ChatGoogleGenerativeAI

        return ChatGoogleGenerativeAI(model=name, rate_limiter=limiter, max_retries=2, timeout=120)
    raise SystemExit(f"CV_SCREEN_MODEL provider {provider!r} is not wired; use google_genai:<model>")


def make_llm(cache_dir: Path = Path(".cache/llm")) -> StructuredLLM:
    model = os.environ.get("CV_SCREEN_MODEL", "").strip()
    if not model:
        raise SystemExit("Set CV_SCREEN_MODEL in .env, e.g. google_genai:<model-name> (see .env.example)")
    rpm = float(os.environ.get("CV_SCREEN_RPM", "10"))
    return CachedLLM(LangChainLLM(model, _chat_model(model, rpm)), cache_dir)


class Budget:
    """Per-CV token and wall-clock limits, checked before every LLM call."""

    def __init__(self, max_tokens: int, max_seconds: float, clock: Callable[[], float] = time.monotonic):
        self.max_tokens = max_tokens
        self.max_seconds = max_seconds
        self.clock = clock
        self.start = clock()
        self.tokens = 0
        self._lock = threading.Lock()  # parallel scorer branches add from worker threads

    def elapsed(self) -> float:
        return self.clock() - self.start

    def add(self, tokens: int) -> None:
        with self._lock:
            self.tokens += tokens

    def check(self) -> StopReason | None:
        if self.tokens > self.max_tokens:
            return StopReason.budget_exceeded
        if self.elapsed() > self.max_seconds:
            return StopReason.timeout
        return None
