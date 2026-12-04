"""Gemini の使用量の記録と、1 回の収集の費用の上限(#87)。"""

from types import SimpleNamespace

import pytest

from nook.services import llm_budget
from nook.services.llm_budget import (
    LlmBudgetExceeded,
    collector_scope,
    ensure_within_budget,
    record_usage,
    usage_summary,
)

ENV = {
    "NOOK_LLM_PRICE_INPUT_PER_M": "0.30",
    "NOOK_LLM_PRICE_OUTPUT_PER_M": "2.50",
    "NOOK_RUN_BUDGET_USD": "0.01",
    "NOOK_JPY_PER_USD": "150",
}


@pytest.fixture(autouse=True)
def _reset() -> None:
    llm_budget.reset_ledger()


def test_records_tokens_per_collector_and_estimates_cost() -> None:
    with collector_scope("hacker_news"):
        record_usage(SimpleNamespace(input_tokens=4000, output_tokens=500))
        record_usage(SimpleNamespace(input_tokens=1000, output_tokens=100))
    with collector_scope("jp_tech_news"):
        record_usage(SimpleNamespace(input_tokens=2000, output_tokens=1000))

    summary = usage_summary(ENV)

    assert summary["collectors"]["hacker_news"] == {
        "calls": 2,
        "input_tokens": 5000,
        "output_tokens": 600,
        "usd": pytest.approx(0.003),
    }
    assert summary["calls"] == 3
    assert summary["usd"] == pytest.approx(0.003 + 0.0031)
    assert summary["jpy"] == pytest.approx((0.003 + 0.0031) * 150)


def test_stops_new_calls_once_the_run_budget_is_spent() -> None:
    ensure_within_budget(ENV)
    with collector_scope("paper_summarizer"):
        record_usage(SimpleNamespace(input_tokens=20000, output_tokens=2000))

    with pytest.raises(LlmBudgetExceeded):
        ensure_within_budget(ENV)


def test_no_budget_means_no_limit_and_unknown_usage_is_ignored() -> None:
    record_usage(SimpleNamespace(input_tokens=10**9, output_tokens=10**9))
    record_usage(None)

    ensure_within_budget({})
    assert usage_summary({})["collectors"]["unknown"]["calls"] == 1


def test_notification_shows_the_cost_and_warns_when_the_budget_cut_summaries() -> None:
    from nook.deploy.github.notify import cost_line

    with collector_scope("hacker_news"):
        record_usage(SimpleNamespace(input_tokens=20000, output_tokens=2000))
    with pytest.raises(LlmBudgetExceeded):
        ensure_within_budget(ENV)

    line = cost_line(usage_summary(ENV))

    assert line is not None
    # 20,000 x 0.30 + 2,000 x 2.50 = 0.011 ドル、150 円 / ドルで約 1.6 円
    assert line.startswith("要約 1 回・費用の見込み 約 1.6 円(上限 1.5 円)")
    assert "一部の記事を要約していません" in line
    llm_budget.reset_ledger()
    assert cost_line(usage_summary({})) is None
