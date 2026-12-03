from enum import StrEnum
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

Split = Literal["public", "private", "synthetic"]


class StopReason(StrEnum):
    completed = "completed"
    judge_rejected = "judge_rejected"
    step_limit = "step_limit"
    tool_error = "tool_error"
    parse_failed = "parse_failed"
    invalid_evidence = "invalid_evidence"
    timeout = "timeout"
    budget_exceeded = "budget_exceeded"


class JobDesc(BaseModel):
    job_id: str
    title: str
    text: str


class CV(BaseModel):
    cv_id: str
    split: Split
    text: str


class Criterion(BaseModel):
    id: str
    name: str
    weight: float
    evidence_hint: str


class Criteria(BaseModel):
    job_id: str
    items: list[Criterion]

    @model_validator(mode="after")
    def _check(self) -> "Criteria":
        if not 3 <= len(self.items) <= 6:
            raise ValueError(f"need 3-6 criteria, got {len(self.items)}")
        if len({c.id for c in self.items}) != len(self.items):
            raise ValueError("criterion ids must be unique")
        if abs(sum(c.weight for c in self.items) - 1.0) > 1e-6:
            raise ValueError("criterion weights must sum to 1")
        return self


class CriterionScore(BaseModel):
    criterion_id: str
    score: int = Field(ge=1, le=5)
    evidence: list[str]
    reasoning: str


class TraceEvent(BaseModel):
    t: float
    node: str
    worker: str
    status: str
    reason: StopReason | None = None
    tokens: int | None = None
    retry: int | None = None
    target: str | None = None
    detail: str | None = None


class Final(BaseModel):
    score: float | None
    reason: StopReason


class Trace(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    schema_: str = Field("cv-trace/1", alias="schema")
    run_id: str
    job_id: str
    cv_id: str
    split: Split
    scorer: str
    model: str
    final: Final
    criteria_scores: list[CriterionScore] = []
    events: list[TraceEvent]
    config: str | None = None  # fingerprint of model + prompt + criteria; resume re-scores when it changes

    @model_validator(mode="after")
    def _score_iff_completed(self) -> "Trace":
        if (self.final.score is None) == (self.final.reason == StopReason.completed):
            raise ValueError("final.score must be set exactly when final.reason is completed")
        return self
