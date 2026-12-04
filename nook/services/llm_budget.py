"""Gemini の使用量を記録し、1 回の収集の費用に上限を置く(#87)。

収集を毎日に戻すにあたり、API の費用を月 500 円程度に収めるための仕組み。
`LlmClient` は LLM を呼ぶ前に `ensure_within_budget` で上限を確かめ、呼んだあとに
`record_usage` で入力と出力のトークン数を collector ごとに足す。上限を超えたら
それ以降の要約は `LlmBudgetExceeded` で止まり、collector はその記事を飛ばす。
単価と上限は環境変数で与え、GitHub Actions では `collect.yml` で明示している。
"""

import contextvars
import os
import threading
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any

PRICE_INPUT_ENV = "NOOK_LLM_PRICE_INPUT_PER_M"
PRICE_OUTPUT_ENV = "NOOK_LLM_PRICE_OUTPUT_PER_M"
RUN_BUDGET_ENV = "NOOK_RUN_BUDGET_USD"
JPY_PER_USD_ENV = "NOOK_JPY_PER_USD"
# 単価の既定値(gemini-3.5-flash-lite の有料枠、USD / 100 万トークン。2026-12 時点)
DEFAULT_PRICE_INPUT_PER_M = 0.30
DEFAULT_PRICE_OUTPUT_PER_M = 2.50
DEFAULT_JPY_PER_USD = 155.0
UNKNOWN_COLLECTOR = "unknown"

_current_collector: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "nook_llm_collector", default=None
)


class LlmBudgetExceeded(RuntimeError):
    """1 回の収集で使ってよい費用を使い切った。"""


@dataclass
class _Usage:
    calls: int = 0
    input_tokens: int = 0
    output_tokens: int = 0


_lock = threading.Lock()
_ledger: dict[str, _Usage] = {}
# 上限に達して呼ばなかった回数(通知で「一部を要約していない」と知らせるため)
_skipped = 0


@contextmanager
def collector_scope(name: str) -> Iterator[None]:
    """この中で呼んだ LLM の使用量を `name` の collector に付ける(スレッドにも引き継がれる)。"""
    token = _current_collector.set(name)
    try:
        yield
    finally:
        _current_collector.reset(token)


def reset_ledger() -> None:
    global _skipped
    with _lock:
        _ledger.clear()
        _skipped = 0


def _float(
    env: Mapping[str, str | None], name: str, default: float | None
) -> float | None:
    raw = (env.get(name) or "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError as error:
        raise ValueError(f"{name} must be a number: {raw!r}") from error
    if value < 0:
        raise ValueError(f"{name} must not be negative: {raw!r}")
    return value


def _env(env: Mapping[str, str | None] | None) -> Mapping[str, str | None]:
    return os.environ if env is None else env


def _cost(usage: _Usage, env: Mapping[str, str | None]) -> float:
    price_in = _float(env, PRICE_INPUT_ENV, DEFAULT_PRICE_INPUT_PER_M) or 0.0
    price_out = _float(env, PRICE_OUTPUT_ENV, DEFAULT_PRICE_OUTPUT_PER_M) or 0.0
    return (usage.input_tokens * price_in + usage.output_tokens * price_out) / 1_000_000


def record_usage(usage: Any) -> None:
    """pydantic-ai の使用量(input_tokens / output_tokens を持つもの)を足す。

    Gemini の output_tokens には thinking のトークンも含まれる(出力と同じ単価)。
    使用量が分からない応答(None)は数えない。
    """
    if usage is None:
        return
    name = _current_collector.get() or UNKNOWN_COLLECTOR
    with _lock:
        entry = _ledger.setdefault(name, _Usage())
        entry.calls += 1
        entry.input_tokens += int(getattr(usage, "input_tokens", 0) or 0)
        entry.output_tokens += int(getattr(usage, "output_tokens", 0) or 0)


def spent_usd(env: Mapping[str, str | None] | None = None) -> float:
    resolved = _env(env)
    with _lock:
        return sum(_cost(entry, resolved) for entry in _ledger.values())


def ensure_within_budget(env: Mapping[str, str | None] | None = None) -> None:
    """上限(`NOOK_RUN_BUDGET_USD`)を使い切っていたら `LlmBudgetExceeded` を出す。未設定なら上限なし。"""
    resolved = _env(env)
    budget = _float(resolved, RUN_BUDGET_ENV, None)
    if budget is None:
        return
    spent = spent_usd(resolved)
    if spent >= budget:
        global _skipped
        with _lock:
            _skipped += 1
        raise LlmBudgetExceeded(
            f"LLM budget for this run is used up: ${spent:.4f} of ${budget:.4f}"
        )


def usage_summary(env: Mapping[str, str | None] | None = None) -> dict[str, Any]:
    """collector ごとと合計の、呼び出し回数・トークン数・費用の見込み(USD と円)。"""
    resolved = _env(env)
    rate = _float(resolved, JPY_PER_USD_ENV, DEFAULT_JPY_PER_USD) or 0.0
    with _lock:
        collectors = {
            name: {
                "calls": entry.calls,
                "input_tokens": entry.input_tokens,
                "output_tokens": entry.output_tokens,
                "usd": _cost(entry, resolved),
            }
            for name, entry in sorted(_ledger.items())
        }
        skipped = _skipped
    usd = sum(item["usd"] for item in collectors.values())
    budget = _float(resolved, RUN_BUDGET_ENV, None)
    return {
        "budget_usd": budget,
        "budget_jpy": None if budget is None else budget * rate,
        "skipped_by_budget": skipped,
        "calls": sum(item["calls"] for item in collectors.values()),
        "input_tokens": sum(item["input_tokens"] for item in collectors.values()),
        "output_tokens": sum(item["output_tokens"] for item in collectors.values()),
        "usd": usd,
        "jpy": usd * rate,
        "collectors": collectors,
    }
