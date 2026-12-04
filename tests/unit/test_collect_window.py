"""直近 7 日からタブごとに上位 N 本を選ぶ(#85)のテスト。"""

import asyncio
import threading
import time
from datetime import date, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import feedparser
import pytest

import nook.services.collect_window as collect_window
import nook.services.github_trending.service as github_service
import nook.services.hacker_news.service as hn
import nook.services.paper_summarizer.service as paper_service
import nook.services.product_hunt.service as product_hunt_service
import nook.services.reddit_explorer.service as reddit_service
import nook.services.tech_feed.service as tech_feed_service
import nook.services.tech_news.service as tech_news_service
from nook.services.storage import FilesystemStorageBackend


@pytest.fixture(autouse=True)
def _default_window(monkeypatch: pytest.MonkeyPatch) -> None:
    # 期間の扱い(複数日の記事の選び方)を確かめるため、週 1 回のころの 7 日に固定する。
    # 既定値(毎日の収集で 1 日、#87)は test_window_and_cap_defaults で確かめる
    monkeypatch.setenv(collect_window.WINDOW_DAYS_ENV, "7")
    monkeypatch.delenv(collect_window.MAX_ARTICLES_ENV, raising=False)


# --- 設定 ---------------------------------------------------------------


def test_window_and_cap_defaults() -> None:
    assert collect_window.collect_window_days({}) == 1
    assert collect_window.max_articles_per_tab(env={}) == 15


def test_window_and_cap_read_env() -> None:
    env = {"NOOK_COLLECT_WINDOW_DAYS": "1", "NOOK_MAX_ARTICLES_PER_TAB": " 30 "}

    assert collect_window.collect_window_days(env) == 1
    assert collect_window.max_articles_per_tab(env=env) == 30


@pytest.mark.parametrize("raw", ["0", "-1", "seven"])
def test_window_and_cap_reject_bad_values(raw: str) -> None:
    with pytest.raises(ValueError, match="NOOK_COLLECT_WINDOW_DAYS"):
        collect_window.collect_window_days({"NOOK_COLLECT_WINDOW_DAYS": raw})
    with pytest.raises(ValueError, match="NOOK_MAX_ARTICLES_PER_TAB"):
        collect_window.max_articles_per_tab(env={"NOOK_MAX_ARTICLES_PER_TAB": raw})


def test_collect_window_ends_at_six_on_the_collect_day() -> None:
    # 範囲は収集日の 6:00 まで。実行した時刻(GitHub の遅れ)によらない(#109)
    today = date(2026, 11, 30)

    assert collect_window.collect_window(
        {"NOOK_COLLECT_WINDOW_DAYS": "7"}, today=today
    ) == (datetime(2026, 11, 23, 6, 0), datetime(2026, 11, 30, 6, 0))
    assert collect_window.collect_window(
        {"NOOK_COLLECT_WINDOW_DAYS": "1"}, today=today
    ) == (datetime(2026, 11, 29, 6, 0), datetime(2026, 11, 30, 6, 0))


def test_collect_window_is_the_same_when_rerun_later() -> None:
    # 収集日を指定して作り直しても、最初の収集と同じ範囲になる(#96、#109)
    env = {"NOOK_COLLECT_WINDOW_DAYS": "1", "NOOK_COLLECT_DATE": "2026-12-04"}

    assert collect_window.collect_window(
        env, today=date(2026, 12, 4)
    ) == collect_window.collect_window(env, today=date(2026, 12, 6))


def test_consecutive_days_neither_overlap_nor_leave_gaps() -> None:
    env = {"NOOK_COLLECT_WINDOW_DAYS": "1"}
    _, first_end = collect_window.collect_window(env, today=date(2026, 12, 4))
    second_start, _ = collect_window.collect_window(env, today=date(2026, 12, 5))

    assert first_end == second_start


@pytest.mark.parametrize(
    ("published", "inside"),
    [
        (datetime(2026, 12, 3, 6, 0), False),
        (datetime(2026, 12, 3, 6, 1), True),
        (datetime(2026, 12, 4, 6, 0), True),
        (datetime(2026, 12, 4, 6, 1), False),
    ],
)
def test_in_window_excludes_the_start_and_includes_the_end(
    published: datetime, inside: bool
) -> None:
    window = (datetime(2026, 12, 3, 6, 0), datetime(2026, 12, 4, 6, 0))

    assert collect_window.in_window(published, window) is inside


def test_rss_struct_time_is_read_as_utc() -> None:
    # feedparser の *_parsed は UTC。12/3 21:00 UTC は日本時間の 12/4 6:00
    parsed = time.strptime("2026-12-03 21:00", "%Y-%m-%d %H:%M")

    assert collect_window.utc_struct_to_local(parsed) == datetime(2026, 12, 4, 6, 0)
    assert collect_window.entry_timestamp({"published_parsed": parsed}) == (
        datetime(2026, 12, 4, 6, 0).timestamp()
    )


def test_collect_yml_sets_the_window_and_cap_explicitly() -> None:
    workflow = Path(".github/workflows/collect.yml").read_text(encoding="utf-8")

    # 毎日の収集(#87): 期間 1 日、タブごとの本数、1 回の費用の上限を明示する
    assert 'cron: "17 21 * * *"' in workflow
    assert 'NOOK_COLLECT_WINDOW_DAYS: "1"' in workflow
    assert 'NOOK_MAX_ARTICLES_PER_TAB: "3"' in workflow
    assert 'NOOK_MAX_ARTICLES_JP_TECH_NEWS: "6"' in workflow
    assert 'NOOK_RUN_BUDGET_USD: "0.08"' in workflow


# --- 選び方の道具 ---------------------------------------------------------


def test_round_robin_takes_one_from_each_group_in_turn() -> None:
    groups = [["a1", "a2", "a3", "a4"], ["b1"], [], ["c1", "c2"]]

    assert collect_window.round_robin(groups) == [
        "a1",
        "b1",
        "c1",
        "a2",
        "c2",
        "a3",
        "a4",
    ]
    assert collect_window.round_robin([]) == []


def test_take_top_stops_at_the_limit() -> None:
    calls: list[int] = []
    lock = threading.Lock()

    def process(item: int) -> str:
        with lock:
            calls.append(item)
        return f"done {item}"

    selected = collect_window.take_top(range(10), process, 3)

    assert selected == [(0, "done 0"), (1, "done 1"), (2, "done 2")]
    assert sorted(calls) == [0, 1, 2]


def test_take_top_fills_failures_with_the_next_candidates() -> None:
    calls: list[int] = []
    lock = threading.Lock()

    def process(item: int) -> str | None:
        with lock:
            calls.append(item)
        return None if item in (1, 2) else f"done {item}"

    selected = collect_window.take_top(range(10), process, 3)

    assert selected == [(0, "done 0"), (3, "done 3"), (4, "done 4")]
    # 上限 3 本 + 失敗した 2 本の分だけ処理し、それ以上は呼ばない
    assert sorted(calls) == [0, 1, 2, 3, 4]


def test_take_top_returns_what_it_could_when_candidates_run_out() -> None:
    selected = collect_window.take_top([1, 2], lambda item: item, 5)

    assert selected == [(0, 1), (1, 2)]


def test_newest_first_sorts_by_published_time_and_keeps_undated_last() -> None:
    old = {"link": "old", "published_parsed": time.localtime(1_700_000_000)}
    new = {"link": "new", "published_parsed": time.localtime(1_700_100_000)}
    rfc822 = {"link": "rfc822", "published": "Mon, 30 Nov 2026 00:00:00 +0000"}
    undated = {"link": "undated"}

    ordered = collect_window.newest_first([undated, old, rfc822, new])

    assert [entry["link"] for entry in ordered] == ["rfc822", "new", "old", "undated"]


# --- RSS(tech_news / jp_tech_news / arxiv_news) --------------------------


@pytest.fixture
def tech_news(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    monkeypatch.setattr(tech_news_service, "create_client", lambda **kwargs: object())
    monkeypatch.setattr(
        tech_news_service,
        "build_storage_backend",
        lambda env: FilesystemStorageBackend(data_dir=tmp_path),
    )
    return tech_news_service.TechNews()


def _dated_entry(link: str, days_ago: float, title: str | None = None) -> dict:
    # 範囲の終わり(収集日の 6:00、#109)から数えて days_ago 日前。RSS の日時は UTC
    published = collect_window.collect_window()[1] - timedelta(days=days_ago)
    return {
        "link": link,
        "title": title or link,
        "summary": "body",
        "published_parsed": time.gmtime(published.timestamp()),
    }


def test_tech_news_keeps_articles_from_the_last_seven_days(tech_news) -> None:
    parsed = feedparser.FeedParserDict(
        entries=[
            _dated_entry("https://x.example/fresh", 0.5),
            _dated_entry("https://x.example/six-days", 6),
            _dated_entry("https://x.example/eight-days", 8),
        ]
    )

    kept = tech_news._filter_entries(parsed, None)

    assert [entry["link"] for entry in kept] == [
        "https://x.example/fresh",
        "https://x.example/six-days",
    ]


def test_tech_news_caps_the_tab_before_summarizing_and_spreads_feeds(
    monkeypatch: pytest.MonkeyPatch, tech_news
) -> None:
    monkeypatch.setenv("NOOK_MAX_ARTICLES_PER_TAB", "4")
    feeds = {
        name: tech_news_service.FeedConfig(
            name=name, url=f"https://{name}.example/rss", feed_name_display=name
        )
        for name in ("big", "small", "empty")
    }
    tech_news._feeds = list(feeds.values())
    entries = {
        # 新しい順でない並びでも、各フィードの中は新しい順に選ぶ
        "big": [
            _dated_entry(f"https://big.example/{i}", i, f"big{i}")
            for i in (3, 1, 2, 4, 5)
        ],
        "small": [_dated_entry("https://small.example/0", 6, "small0")],
        "empty": [],
    }
    monkeypatch.setattr(
        tech_news,
        "_fetch_feed_entries",
        lambda feed: tech_news_service.newest_first(entries[feed.name]),
    )

    summarized: list[str] = []
    lock = threading.Lock()

    def retrieve(entry: dict, feed_name: str) -> tech_news_service.Article:
        return tech_news_service.Article(
            feed_name=feed_name,
            title=entry["title"],
            url=entry["link"],
            text="body",
            soup=None,  # type: ignore[arg-type]
        )

    def summarize(article: tech_news_service.Article) -> str:
        with lock:
            summarized.append(article.title)
        return "要約"

    monkeypatch.setattr(tech_news, "_retrieve_article", retrieve)
    monkeypatch.setattr(tech_news, "_summarize_article", summarize)
    stored: list[str] = []
    monkeypatch.setattr(tech_news, "_store_summaries", stored.extend)

    tech_news()

    # big から新しい順に 3 本、small から 1 本。要約は 4 回だけ
    assert sorted(summarized) == ["big1", "big2", "big3", "small0"]
    titles = [section.strip().splitlines()[0] for section in stored]
    assert titles == ["# big1", "# big2", "# big3", "# small0"]


def test_tech_news_fills_unreadable_articles_from_the_next_candidates(
    monkeypatch: pytest.MonkeyPatch, tech_news
) -> None:
    monkeypatch.setenv("NOOK_MAX_ARTICLES_PER_TAB", "2")
    feed = tech_news_service.FeedConfig(
        name="a", url="https://a.example/rss", feed_name_display="a"
    )
    tech_news._feeds = [feed]
    entries = [_dated_entry(f"https://a.example/{i}", i, f"a{i}") for i in range(5)]
    monkeypatch.setattr(tech_news, "_fetch_feed_entries", lambda feed: entries)

    def retrieve(entry: dict, feed_name: str):
        if entry["title"] == "a0":
            return None  # 本文が取れなかった記事
        return tech_news_service.Article(
            feed_name=feed_name,
            title=entry["title"],
            url=entry["link"],
            text="body",
            soup=None,  # type: ignore[arg-type]
        )

    monkeypatch.setattr(tech_news, "_retrieve_article", retrieve)
    monkeypatch.setattr(tech_news, "_summarize_article", lambda article: "要約")
    stored: list[str] = []
    monkeypatch.setattr(tech_news, "_store_summaries", stored.extend)

    tech_news()

    titles = [section.strip().splitlines()[0] for section in stored]
    assert titles == ["# a1", "# a2"]


def test_tech_feed_caps_the_tab_with_round_robin(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("NOOK_MAX_ARTICLES_PER_TAB", "3")
    monkeypatch.setattr(tech_feed_service, "create_client", lambda **kwargs: object())
    monkeypatch.setattr(
        tech_feed_service,
        "build_storage_backend",
        lambda env: FilesystemStorageBackend(data_dir=tmp_path),
    )
    monkeypatch.setattr(
        tech_feed_service.Config,
        "load_feeds",
        classmethod(lambda cls: {"a": "https://a/rss", "b": "https://b/rss"}),
    )
    collector = tech_feed_service.TechFeed()
    entries = {
        "https://a/rss": [_dated_entry(f"https://a/{i}", i, f"a{i}") for i in range(4)],
        "https://b/rss": [_dated_entry(f"https://b/{i}", i, f"b{i}") for i in range(4)],
    }
    monkeypatch.setattr(collector, "_fetch_feed_entries", lambda feed: entries[feed[1]])
    monkeypatch.setattr(
        collector,
        "_retrieve_article",
        lambda entry, feed_name: tech_feed_service.Article(
            feed_name=feed_name,
            title=entry["title"],
            url=entry["link"],
            text="body",
            soup=None,  # type: ignore[arg-type]
        ),
    )
    summarized: list[str] = []
    monkeypatch.setattr(
        collector,
        "_summarize_article",
        lambda article: summarized.append(article.title) or "要約",
    )
    stored: list[str] = []
    monkeypatch.setattr(collector, "_store_summaries", stored.extend)

    collector()

    assert sorted(summarized) == ["a0", "a1", "b0"]
    assert [section.strip().splitlines()[0] for section in stored] == [
        "# a0",
        "# a1",
        "# b0",
    ]


# --- Hacker News ---------------------------------------------------------


class _JsonResponse:
    def __init__(self, payload: object, status: int = 200) -> None:
        self._payload = payload
        self.status_code = status

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise hn.requests.exceptions.HTTPError(f"{self.status_code}")

    def json(self) -> object:
        return self._payload


@pytest.fixture
def retriever(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    monkeypatch.setattr(hn, "create_client", lambda **kwargs: object())
    monkeypatch.setattr(
        hn,
        "build_storage_backend",
        lambda env: FilesystemStorageBackend(data_dir=tmp_path),
    )
    return hn.HackerNewsRetriever()


def test_hacker_news_searches_the_window_and_ranks_by_points(
    monkeypatch: pytest.MonkeyPatch, retriever
) -> None:
    requested: dict = {}

    def fake_get(url: str, **kwargs):
        requested["url"] = url
        requested["params"] = kwargs.get("params")
        return _JsonResponse(
            {
                "hits": [
                    {"objectID": "1", "points": 50},
                    {"objectID": "2", "points": 900},
                    {"objectID": "bad", "points": 800},
                    {"objectID": "3", "points": 120},
                ]
            }
        )

    monkeypatch.setattr(hn.requests, "get", fake_get)

    ids = retriever._get_top_storie_ids()

    assert ids == [2, 3, 1]
    assert requested["url"] == "https://hn.algolia.com/api/v1/search"
    filters = requested["params"]["numericFilters"].split(",")
    start, end = collect_window.collect_window()
    assert filters[0] == f"created_at_i>{int(start.timestamp())}"
    assert filters[1] == f"created_at_i<={int(end.timestamp())}"
    assert "points>=20" in requested["params"]["numericFilters"]
    assert requested["params"]["tags"] == "story"


def test_hacker_news_falls_back_to_current_top_stories(
    monkeypatch: pytest.MonkeyPatch, retriever
) -> None:
    def fake_get(url: str, **kwargs):
        if "algolia" in url:
            return _JsonResponse({}, status=503)
        return _JsonResponse([7, 8, 9])

    monkeypatch.setattr(hn.requests, "get", fake_get)

    assert retriever._get_top_storie_ids() == [7, 8, 9]


def test_hacker_news_summarizes_only_the_top_n_stories(
    monkeypatch: pytest.MonkeyPatch, retriever
) -> None:
    monkeypatch.setenv("NOOK_MAX_ARTICLES_PER_TAB", "3")
    monkeypatch.setattr(retriever, "_get_top_storie_ids", lambda: list(range(1, 11)))
    built: list[int] = []
    lock = threading.Lock()

    def build(story_id: int):
        with lock:
            built.append(story_id)
        if story_id == 2:
            return None  # 取れなかった投稿は次の候補で埋める
        return hn.Story(title=f"s{story_id}", score=100 - story_id)

    monkeypatch.setattr(retriever, "_build_story", build)

    stories = retriever._get_top_stories()

    assert [story.title for story in stories] == ["s1", "s3", "s4"]
    assert sorted(built) == [1, 2, 3, 4]


# --- GitHub Trending -------------------------------------------------------


def test_trending_period_follows_the_window() -> None:
    assert github_service.trending_since(1) == "daily"
    assert github_service.trending_since(7) == "weekly"
    assert github_service.trending_since(30) == "monthly"


def test_github_trending_uses_weekly_ranking_and_caps_before_summarizing(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("NOOK_MAX_ARTICLES_PER_TAB", "3")
    monkeypatch.setattr(github_service, "create_client", lambda **kwargs: object())
    monkeypatch.setattr(
        github_service,
        "build_storage_backend",
        lambda env: FilesystemStorageBackend(data_dir=tmp_path),
    )
    monkeypatch.setattr(
        github_service.Config,
        "load_languages",
        classmethod(lambda cls: ["python", "rust"]),
    )
    collector = github_service.GithubTrending()
    urls: list[str] = []

    def retrieve(url: str) -> list[github_service.Repository]:
        urls.append(url)
        language = url.split("/trending/")[1].split("?")[0]
        names = ["shared/repo", f"{language}/b", f"{language}/c"]
        return [
            github_service.Repository(
                name=name, description=None, link=f"https://github.com/{name}", stars=1
            )
            for name in names
        ]

    summarized: list[str] = []
    lock = threading.Lock()

    def enrich(repo: github_service.Repository) -> github_service.Repository:
        with lock:
            summarized.append(repo.name)
        repo.summary = "要約"
        return repo

    monkeypatch.setattr(collector, "_retrieve_repositories", retrieve)
    monkeypatch.setattr(collector, "_enrich_repository", enrich)
    stored: list[str] = []
    monkeypatch.setattr(collector, "_store_summaries", stored.extend)

    collector()

    assert all(url.endswith("?since=weekly") for url in urls)
    # 1 位どうし(重複は 1 つ)→ 2 位どうし の順に 3 本
    assert sorted(summarized) == ["python/b", "rust/b", "shared/repo"]
    assert [section.strip().splitlines()[0] for section in stored] == [
        "# shared/repo",
        "# python/b",
        "# rust/b",
    ]


# --- Papers(Hugging Face Daily Papers) -----------------------------------


class _FixedDate(date):
    @classmethod
    def today(cls) -> "_FixedDate":
        return cls(2026, 11, 30)


def test_hugging_face_papers_are_merged_over_the_window(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    requested: list[str] = []

    def fake_get(*, url: str, timeout: int):
        requested.append(url.split("date=")[1])
        day = url.split("date=")[1]
        if day == "2026-11-27":
            raise paper_service.requests.HTTPError("one day down")
        payload = {
            "2026-11-29": [{"id": "2611.00001", "upvotes": 5}],
            "2026-11-28": [
                {"id": "2611.00001", "upvotes": 9},
                {"id": "2611.00002", "upvotes": 3},
            ],
        }.get(day, [])
        return SimpleNamespace(raise_for_status=lambda: None, json=lambda: payload)

    monkeypatch.setattr(paper_service, "date", _FixedDate)
    monkeypatch.setattr(paper_service.requests, "get", fake_get)

    papers = paper_service.PaperIdRetriever().retrieve_from_hugging_face()

    assert requested == [f"2026-11-{day:02d}" for day in range(29, 22, -1)]
    assert sorted(papers, key=lambda paper: paper.arxiv_id) == [
        paper_service.HuggingFacePaper(arxiv_id="2611.00001", upvotes=9),
        paper_service.HuggingFacePaper(arxiv_id="2611.00002", upvotes=3),
    ]


def test_paper_summarizer_summarizes_only_the_top_n_by_upvotes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("NOOK_MAX_ARTICLES_PER_TAB", "2")

    class Storage:
        def __init__(self, *, service_name: str, backend: object) -> None:
            self.saved_ids: str | None = None
            self.sections: list[str] = []

        def read_state(self, key: str) -> str | None:
            return None

        def write_state(self, key: str, content: str) -> None:
            self.saved_ids = content

        def write_daily_markdown(self, sections, **kwargs) -> bool:
            self.sections = list(sections)
            return True

    class Retriever:
        def retrieve_from_hugging_face(self):
            return [
                paper_service.HuggingFacePaper(arxiv_id=f"2611.0000{i}", upvotes=i)
                for i in range(1, 6)
            ]

    monkeypatch.setattr(paper_service, "create_client", lambda **kwargs: object())
    monkeypatch.setattr(paper_service, "CollectorStorage", Storage)
    monkeypatch.setattr(paper_service, "build_storage_backend", lambda env: object())
    monkeypatch.setattr(paper_service.arxiv, "Client", lambda: object())
    monkeypatch.setattr(paper_service, "PaperIdRetriever", Retriever)
    summarizer = paper_service.PaperSummarizer()
    processed: list[str] = []
    lock = threading.Lock()

    def process(arxiv_id: str) -> str | None:
        with lock:
            processed.append(arxiv_id)
        return None if arxiv_id == "2611.00004" else f"# {arxiv_id}"

    monkeypatch.setattr(summarizer, "_process_paper_safely", process)

    summarizer()

    assert sorted(processed) == ["2611.00003", "2611.00004", "2611.00005"]
    assert summarizer._storage.sections == ["# 2611.00005", "# 2611.00003"]
    assert summarizer._storage.saved_ids == "2611.00005\n2611.00003"


# --- Reddit ----------------------------------------------------------------


def test_reddit_time_filter_follows_the_window() -> None:
    assert reddit_service.reddit_time_filter(1) == "day"
    assert reddit_service.reddit_time_filter(7) == "week"
    assert reddit_service.reddit_time_filter(30) == "month"
    assert reddit_service.reddit_time_filter(90) == "year"


def test_reddit_asks_for_the_weekly_top_and_caps_before_comments(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("NOOK_MAX_ARTICLES_PER_TAB", "2")
    requested: dict = {}

    def submission(post_id: str, ups: int):
        return SimpleNamespace(
            id=post_id,
            title=post_id,
            url=f"https://example.com/{post_id}",
            ups=ups,
            selftext="",
            thumbnail="self",
            permalink=f"/r/python/{post_id}",
            author=SimpleNamespace(name="someone"),
            upvote_ratio=0.9,
            is_self=False,
        )

    class Subreddit:
        def top(self, *, time_filter: str, limit: int):
            requested["time_filter"] = time_filter
            return [submission(f"p{ups}", ups) for ups in (10, 50, 30)]

    reddit = SimpleNamespace(subreddit=lambda name: Subreddit())

    class Storage:
        def __init__(self, *, service_name: str, backend: object) -> None:
            self.sections: list[str] = []

        def write_source_text(self, url, text) -> None:
            pass

        def write_daily_markdown(self, sections, **kwargs) -> bool:
            self.sections = list(sections)
            return True

    monkeypatch.setattr(reddit_service, "create_client", lambda **kwargs: object())
    monkeypatch.setattr(reddit_service, "CollectorStorage", Storage)
    monkeypatch.setattr(reddit_service, "build_storage_backend", lambda env: object())
    monkeypatch.setattr(reddit_service, "require_runtime_secret", lambda key: "x")
    monkeypatch.setattr(reddit_service.praw, "Reddit", lambda **kwargs: reddit)
    monkeypatch.setattr(
        reddit_service.Config, "load_subreddits", classmethod(lambda cls: ["python"])
    )
    explorer = reddit_service.RedditExplorer()
    commented: list[str] = []
    monkeypatch.setattr(
        explorer,
        "_retrieve_top_comments_of_post",
        lambda post_id: commented.append(post_id) or [],
    )
    monkeypatch.setattr(
        explorer, "_summarize_and_stylize", lambda post: f"# {post.title}"
    )

    explorer()

    assert requested["time_filter"] == "week"
    assert commented == ["p50", "p30"]
    assert explorer._storage.sections == ["# p50", "# p30"]


# --- Product Hunt ------------------------------------------------------------


def test_product_hunt_caps_by_votes_before_summarizing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("NOOK_MAX_ARTICLES_PER_TAB", "2")
    retriever = product_hunt_service.ProductHuntRetriever.__new__(
        product_hunt_service.ProductHuntRetriever
    )
    votes = [25, 300, 5, 120, 80]

    async def fake_fetch():
        return {
            "posts": {
                "edges": [
                    {
                        "node": {
                            "id": str(v),
                            "name": f"p{v}",
                            "votesCount": v,
                            "tagline": "t",
                        }
                    }
                    for v in votes
                ]
            }
        }

    summarized: list[str] = []
    retriever._get_daily_top_products = fake_fetch  # type: ignore[method-assign]
    retriever._summarize_product = lambda name, text: summarized.append(name) or "要約"  # type: ignore[method-assign]
    stored: list[str] = []
    retriever._store_summaries = stored.extend  # type: ignore[method-assign]

    asyncio.run(retriever._fetch_and_process_products())

    assert sorted(summarized) == ["p120", "p300"]
    assert [section.strip().splitlines()[0] for section in stored] == [
        "# p300",
        "# p120",
    ]


def test_collect_date_defaults_to_today_and_accepts_recent_past_days() -> None:
    """手動の収集で保存する日付を指定できる(#96)。"""
    from datetime import date

    from nook.services.collect_window import collect_date

    today = date(2026, 12, 1)
    assert collect_date({}, today=today) == today
    assert collect_date({"NOOK_COLLECT_DATE": "2026-11-30"}, today=today) == date(
        2026, 11, 30
    )


@pytest.mark.parametrize("raw", ["2026-12-02", "2026-11-16", "yesterday", "2026/11/30"])
def test_collect_date_rejects_future_old_or_malformed_days(raw: str) -> None:
    from datetime import date

    from nook.services.collect_window import collect_date

    with pytest.raises(ValueError):
        collect_date({"NOOK_COLLECT_DATE": raw}, today=date(2026, 12, 1))


def test_collector_storage_writes_markdown_under_the_collect_date(monkeypatch) -> None:
    from datetime import date

    from nook.services.collector_storage import CollectorStorage

    written: list[date] = []

    class Backend:
        def write_markdown(self, *, service_name: str, day: date, content: str) -> None:
            written.append(day)

    monkeypatch.setenv("NOOK_COLLECT_DATE", "2026-11-30")
    CollectorStorage(
        service_name="paper_summarizer", backend=Backend()
    ).write_daily_markdown(["# a"])

    assert written == [date(2026, 11, 30)]


def test_max_articles_can_be_set_per_tab() -> None:
    """毎日の収集では、費用に合わせてタブごとに上限を変える(#87)。"""
    from nook.services.collect_window import max_articles_per_tab

    env = {"NOOK_MAX_ARTICLES_PER_TAB": "15", "NOOK_MAX_ARTICLES_JP_TECH_NEWS": "6"}

    assert max_articles_per_tab("jp_tech_news", env) == 6
    assert max_articles_per_tab("hacker_news", env) == 15
    assert max_articles_per_tab(env=env) == 15
    with pytest.raises(ValueError):
        max_articles_per_tab("jp_tech_news", {"NOOK_MAX_ARTICLES_JP_TECH_NEWS": "0"})


def test_every_collector_reads_its_own_limit() -> None:
    """各 collector が自分のタブ名で上限を読んでいること(名前の付け忘れを防ぐ)。"""
    import re
    from pathlib import Path

    root = Path(__file__).resolve().parents[2] / "nook" / "services"
    calls = {
        path.parent.name: re.findall(
            r"max_articles_per_tab\(([^)]*)\)", path.read_text()
        )
        for path in root.glob("*/service.py")
    }
    used = {name: args for name, args in calls.items() if args}

    assert used, "max_articles_per_tab is not used"
    for name, args in used.items():
        assert all(arg.strip() for arg in args), f"{name} reads the shared limit only"
