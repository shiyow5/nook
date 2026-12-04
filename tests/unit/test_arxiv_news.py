import time
import tomllib
from datetime import date, timedelta
from pathlib import Path

import feedparser
import pytest

import nook.services.tech_news.service as tech_news_service
from nook.services.catalog import get_service_definition
from nook.services.collect_window import collect_window
from nook.services.registry import resolve_collector_runner
from nook.services.storage import FilesystemStorageBackend
from nook.services.viewer.content import display_label, viewer_service_names

CONFIG_PATH = Path("configs/arxiv_news/feed.toml")


@pytest.fixture
def collector(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    from nook.services.arxiv_news.service import ArxivNews

    monkeypatch.setattr(tech_news_service, "create_client", lambda **kwargs: object())
    monkeypatch.setattr(
        tech_news_service,
        "build_storage_backend",
        lambda env: FilesystemStorageBackend(data_dir=tmp_path),
    )
    return ArxivNews()


def _entry(link: str, announce_type: str, title: str = "KV cache compression") -> dict:
    return {
        "link": link,
        "title": title,
        "summary": "We study long-context inference.",
        "arxiv_announce_type": announce_type,
        # 範囲(収集日の 6:00 まで、#109)の終わりの 1 時間前。RSS の日時は UTC
        "published_parsed": time.gmtime(
            (collect_window()[1] - timedelta(hours=1)).timestamp()
        ),
    }


def test_arxiv_news_is_registered_with_its_own_tab() -> None:
    assert get_service_definition("arxiv_news").kind == "collector"
    assert resolve_collector_runner("arxiv_news").class_name == "ArxivNews"
    assert display_label("arxiv_news") == "arXiv"
    names = viewer_service_names()
    assert names.index("arxiv_news") == names.index("paper_summarizer") + 1


def test_arxiv_news_config_covers_three_categories_with_keywords() -> None:
    with CONFIG_PATH.open("rb") as file:
        feeds = tomllib.load(file)["feeds"]

    assert [feed["url"] for feed in feeds] == [
        "https://rss.arxiv.org/rss/cs.CL",
        "https://rss.arxiv.org/rss/cs.LG",
        "https://rss.arxiv.org/rss/cs.AI",
    ]
    for feed in feeds:
        assert feed["keywords"]
        assert all(isinstance(keyword, str) and keyword for keyword in feed["keywords"])


def test_arxiv_news_skips_replacements_and_keeps_new_and_cross_lists(
    collector,
) -> None:
    parsed = feedparser.FeedParserDict(
        entries=[
            _entry("https://arxiv.org/abs/2611.00001", "new"),
            _entry("https://arxiv.org/abs/2611.00002", "cross"),
            _entry("https://arxiv.org/abs/2601.00003", "replace"),
            _entry("https://arxiv.org/abs/2601.00004", "replace-cross"),
        ]
    )

    kept = collector._filter_entries(parsed, ["KV cache"])

    assert [entry["link"] for entry in kept] == [
        "https://arxiv.org/abs/2611.00001",
        "https://arxiv.org/abs/2611.00002",
    ]


def test_arxiv_news_treats_recent_hugging_face_papers_as_processed(
    collector, tmp_path: Path
) -> None:
    backend = FilesystemStorageBackend(data_dir=tmp_path)
    yesterday = date.today() - timedelta(days=1)
    old = date.today() - timedelta(days=10)
    backend.write_state(
        "paper_summarizer", f"arxiv_ids-{yesterday.isoformat()}.txt", "2611.00001\n"
    )
    backend.write_state(
        "paper_summarizer", f"arxiv_ids-{old.isoformat()}.txt", "2601.99999\n"
    )

    processed = collector._initially_processed_urls()

    assert processed == {"https://arxiv.org/abs/2611.00001"}


def test_tech_news_starts_without_processed_urls(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(tech_news_service, "create_client", lambda **kwargs: object())
    monkeypatch.setattr(
        tech_news_service,
        "build_storage_backend",
        lambda env: FilesystemStorageBackend(data_dir=tmp_path),
    )

    assert tech_news_service.TechNews()._initially_processed_urls() == set()


def test_old_entries_are_still_dropped_by_threshold(collector) -> None:
    stale = _entry("https://arxiv.org/abs/2611.00005", "new")
    # 収集の期間(既定 7 日、#85)より古い記事は落とす
    stale["published_parsed"] = time.gmtime(
        (collect_window()[1] - timedelta(days=8)).timestamp()
    )

    kept = collector._filter_entries(
        feedparser.FeedParserDict(entries=[stale]), ["KV cache"]
    )

    assert kept == []


class _FakeResponse:
    def __init__(self, status_code: int, text: str = "") -> None:
        self.status_code = status_code
        self.text = text
        self.encoding = "utf-8"


_PAPER_HTML = """<html><body><header>arXiv</header>
<h1>KV cache compression</h1>
<p>Department of Computer Science, Example University</p>
<p>We propose a method that compresses the key value cache by merging similar heads and evaluate it on long context benchmarks.</p>
<p>Our results show a 40 percent memory reduction with less than one point drop in accuracy across all tasks.</p>
<footer>footer</footer></body></html>"""


def _abstract_entry(link: str = "https://arxiv.org/abs/2611.34051?context=cs") -> dict:
    entry = _entry(link, "new")
    entry["summary_detail"] = {
        "value": "arXiv:2611.34051v1 Announce Type: new \n"
        "Abstract: Gated DeltaNet <b>suffers</b> from recurrent state instability."
    }
    return entry


def test_arxiv_news_reads_abstract_and_html_body(
    collector, monkeypatch: pytest.MonkeyPatch
) -> None:
    import nook.services.arxiv_news.service as arxiv_service

    requested: list[str] = []

    def fake_get(url: str, **kwargs) -> _FakeResponse:
        requested.append(url)
        return _FakeResponse(200, _PAPER_HTML)

    monkeypatch.setattr(arxiv_service.requests, "get", fake_get)

    article = collector._retrieve_article(_abstract_entry(), feed_name="arXiv cs.CL")

    assert requested == ["https://arxiv.org/html/2611.34051"]
    assert article is not None
    assert article.url == "https://arxiv.org/abs/2611.34051"
    assert article.text == (
        "KV cache compression\n\n"
        "Abstract: Gated DeltaNet suffers from recurrent state instability.\n\n"
        "本文:\n"
        "We propose a method that compresses the key value cache by merging similar heads"
        " and evaluate it on long context benchmarks.\n"
        "Our results show a 40 percent memory reduction with less than one point drop"
        " in accuracy across all tasks."
    )


def test_arxiv_news_falls_back_to_abstract_without_html_version(
    collector, monkeypatch: pytest.MonkeyPatch
) -> None:
    import nook.services.arxiv_news.service as arxiv_service

    monkeypatch.setattr(
        arxiv_service.requests,
        "get",
        lambda url, **kwargs: _FakeResponse(404, "Not Found"),
    )

    article = collector._retrieve_article(_abstract_entry(), feed_name="arXiv cs.CL")

    assert article is not None
    assert article.text == (
        "KV cache compression\n\n"
        "Abstract: Gated DeltaNet suffers from recurrent state instability."
    )


def test_arxiv_news_skips_entries_without_abstract(collector) -> None:
    entry = _entry("https://arxiv.org/abs/2611.00009", "new")
    entry["summary_detail"] = {"value": "arXiv:2611.00009v1 Announce Type: new \n"}

    assert collector._retrieve_article(entry, feed_name="arXiv cs.CL") is None


def test_arxiv_news_uses_the_first_figure_as_thumbnail(
    collector, monkeypatch: pytest.MonkeyPatch
) -> None:
    import nook.services.arxiv_news.service as arxiv_service

    html = _PAPER_HTML.replace(
        "<footer>", '<figure><img src="2611.34051v1/x1.png"></figure><footer>'
    )
    monkeypatch.setattr(
        arxiv_service.requests, "get", lambda url, **kwargs: _FakeResponse(200, html)
    )

    article = collector._retrieve_article(_abstract_entry(), feed_name="arXiv cs.CL")
    article.summary = "要約"

    assert article.image == "https://arxiv.org/html/2611.34051v1/x1.png"
    markdown = collector._stylize_article(article)
    assert (
        "[View on arXiv cs.CL](https://arxiv.org/abs/2611.34051)\n\n"
        "![thumbnail](https://arxiv.org/html/2611.34051v1/x1.png)"
    ) in markdown
