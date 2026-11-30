"""collector の並行実行(#84)のテスト。"""

import io
import random
import threading
import time
from pathlib import Path

import pytest

import nook.services.concurrency as concurrency
import nook.services.tech_news.service as tech_news_service
from nook.deploy.github.prefixed_output import PrefixedStream, log_label
from nook.deploy.github.run_collectors import _dependency_order, run_collectors
from nook.services.storage import FilesystemStorageBackend


class _Peak:
    """同時に動いている数の最大値を数える。"""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.current = 0
        self.peak = 0

    def __enter__(self) -> None:
        with self._lock:
            self.current += 1
            self.peak = max(self.peak, self.current)

    def __exit__(self, *args: object) -> None:
        with self._lock:
            self.current -= 1


def test_bounded_map_keeps_input_order_and_caps_workers() -> None:
    peak = _Peak()

    def work(item: int) -> int:
        with peak:
            time.sleep(random.uniform(0, 0.02))
        return item * 10

    results = concurrency.bounded_map(work, range(20), max_workers=3)

    assert results == [item * 10 for item in range(20)]
    assert 1 < peak.peak <= 3


def test_bounded_map_runs_serially_with_one_worker() -> None:
    seen: list[str] = []

    def work(item: int) -> int:
        seen.append(threading.current_thread().name)
        return item

    assert concurrency.bounded_map(work, [1, 2, 3], max_workers=1) == [1, 2, 3]
    assert set(seen) == {threading.current_thread().name}


def test_bounded_map_passes_log_label_to_worker_threads() -> None:
    from nook.deploy.github.prefixed_output import _current_label

    with log_label("tech_news"):
        labels = concurrency.bounded_map(
            lambda _: _current_label.get(), range(4), max_workers=2
        )

    assert labels == ["tech_news"] * 4


def test_bounded_map_raises_the_task_error() -> None:
    def work(item: int) -> int:
        if item == 2:
            raise RuntimeError("boom")
        return item

    with pytest.raises(RuntimeError, match="boom"):
        concurrency.bounded_map(work, range(4), max_workers=2)


def test_collector_workers_reads_env_and_rejects_bad_values() -> None:
    assert concurrency.collector_workers({}) == concurrency.DEFAULT_COLLECTOR_WORKERS
    assert concurrency.collector_workers({"NOOK_COLLECTOR_WORKERS": "2"}) == 2
    with pytest.raises(ValueError, match="NOOK_COLLECTOR_WORKERS"):
        concurrency.collector_workers({"NOOK_COLLECTOR_WORKERS": "0"})
    with pytest.raises(ValueError, match="NOOK_COLLECTOR_WORKERS"):
        concurrency.collector_workers({"NOOK_COLLECTOR_WORKERS": "many"})


def test_llm_slot_caps_simultaneous_llm_calls(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(concurrency, "_llm_semaphore", threading.BoundedSemaphore(2))
    peak = _Peak()

    def call(_: int) -> None:
        with concurrency.llm_slot(), peak:
            time.sleep(0.01)

    concurrency.bounded_map(call, range(12), max_workers=6)

    assert peak.peak == 2


def test_llm_client_takes_a_slot_for_each_model_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import nook.services.llm_client as llm_client

    monkeypatch.setattr(concurrency, "_llm_semaphore", threading.BoundedSemaphore(1))
    peak = _Peak()

    def fake_unbounded(self, **kwargs) -> str:
        with peak:
            time.sleep(0.01)
        return "summary"

    monkeypatch.setattr(
        llm_client.LlmClient, "_execute_agent_unbounded", fake_unbounded
    )
    client = llm_client.LlmClient(
        llm_client.LlmClientConfig(model="test"), env={}, response_cache=None
    )

    results = concurrency.bounded_map(
        lambda _: client.generate_content("text"), range(5), max_workers=5
    )

    assert results == ["summary"] * 5
    assert peak.peak == 1


def test_llm_retry_policy_retries_rate_limits_with_backoff() -> None:
    from pydantic_ai.exceptions import ModelHTTPError

    import nook.services.llm_client as llm_client

    assert llm_client._is_retryable_error(ModelHTTPError(429, "gemini"))
    assert llm_client._is_retryable_error(ModelHTTPError(503, "gemini"))
    assert not llm_client._is_retryable_error(ModelHTTPError(400, "gemini"))
    retrying = llm_client.LlmClient.generate_content.retry
    assert retrying.stop.max_attempt_number == 7


def test_run_collectors_runs_collectors_at_the_same_time() -> None:
    barrier = threading.Barrier(3, timeout=5)

    def runner(name: str) -> None:
        # 3 つが同時に動いていないと、ここで BrokenBarrierError になる
        barrier.wait()

    failed = run_collectors(["tech_news", "jp_tech_news", "hacker_news"], runner)

    assert failed == []


def test_run_collectors_reports_failures_in_the_given_order() -> None:
    def runner(name: str) -> None:
        time.sleep(0.02 if name == "tech_feed" else 0)
        if name in ("tech_feed", "hacker_news"):
            raise RuntimeError(f"{name} down")

    failed = run_collectors(["tech_feed", "tech_news", "hacker_news"], runner)

    assert failed == ["tech_feed", "hacker_news"]


def test_run_collectors_starts_arxiv_news_after_paper_summarizer() -> None:
    events: list[str] = []
    lock = threading.Lock()

    def runner(name: str) -> None:
        with lock:
            events.append(f"start:{name}")
        if name == "paper_summarizer":
            time.sleep(0.05)
        with lock:
            events.append(f"end:{name}")

    failed = run_collectors(["arxiv_news", "tech_news", "paper_summarizer"], runner)

    assert failed == []
    assert events.index("end:paper_summarizer") < events.index("start:arxiv_news")


def test_run_collectors_starts_arxiv_news_even_if_paper_summarizer_fails() -> None:
    calls: list[str] = []

    def runner(name: str) -> None:
        calls.append(name)
        if name == "paper_summarizer":
            raise RuntimeError("hugging face down")

    failed = run_collectors(["paper_summarizer", "arxiv_news"], runner, parallelism=1)

    assert calls == ["paper_summarizer", "arxiv_news"]
    assert failed == ["paper_summarizer"]


def test_dependency_order_puts_dependencies_first() -> None:
    assert _dependency_order(["arxiv_news", "tech_news", "paper_summarizer"]) == [
        "tech_news",
        "paper_summarizer",
        "arxiv_news",
    ]
    assert _dependency_order(["arxiv_news", "tech_news"]) == [
        "arxiv_news",
        "tech_news",
    ]


def test_run_collectors_prefixes_collector_output(
    capsys: pytest.CaptureFixture[str],
) -> None:
    def runner(name: str) -> None:
        print(f"hello from {name}")
        if name == "tech_feed":
            raise RuntimeError("feed down")

    run_collectors(["tech_news", "tech_feed"], runner)

    captured = capsys.readouterr()
    assert "[tech_news] hello from tech_news" in captured.out
    assert "[tech_feed] hello from tech_feed" in captured.out
    assert "[tech_feed] RuntimeError: feed down" in captured.err
    assert '"collector": "tech_feed", "status": "failed"' in captured.out


def test_prefixed_stream_keeps_lines_from_threads_whole() -> None:
    target = io.StringIO()
    stream = PrefixedStream(target)

    def write_lines(label: str) -> None:
        with log_label(label):
            for index in range(50):
                stream.write(f"{label} line ")
                stream.write(f"{index}\n")

    threads = [
        threading.Thread(target=write_lines, args=(label,)) for label in ("a", "b")
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    lines = target.getvalue().splitlines()
    assert len(lines) == 100
    for line in lines:
        label = line[1]
        assert line.startswith(f"[{label}] {label} line ")


def test_prefixed_stream_passes_unlabelled_text_through() -> None:
    target = io.StringIO()
    stream = PrefixedStream(target)

    stream.write("plain\n")

    assert target.getvalue() == "plain\n"


def _feed(name: str) -> tech_news_service.FeedConfig:
    return tech_news_service.FeedConfig(
        name=name, url=f"https://{name}.example/rss", feed_name_display=name
    )


def test_tech_news_keeps_the_serial_order_and_skips_duplicates(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(tech_news_service, "create_client", lambda **kwargs: object())
    monkeypatch.setattr(
        tech_news_service,
        "build_storage_backend",
        lambda env: FilesystemStorageBackend(data_dir=tmp_path),
    )
    collector = tech_news_service.TechNews()
    collector._feeds = [_feed("a"), _feed("b")]
    entries = {
        "a": [{"link": f"https://x.example/a{i}", "title": f"a{i}"} for i in range(4)],
        "b": [
            {"link": "https://x.example/a1?utm=1", "title": "dup"},
            *({"link": f"https://x.example/b{i}", "title": f"b{i}"} for i in range(4)),
        ],
    }
    monkeypatch.setattr(
        collector, "_fetch_feed_entries", lambda feed: entries[feed.name]
    )

    def retrieve(entry: dict, feed_name: str) -> tech_news_service.Article:
        time.sleep(random.uniform(0, 0.02))
        return tech_news_service.Article(
            feed_name=feed_name,
            title=entry["title"],
            url=entry["link"].split("?")[0],
            text="body",
            soup=None,  # type: ignore[arg-type]
        )

    monkeypatch.setattr(collector, "_retrieve_article", retrieve)
    monkeypatch.setattr(collector, "_summarize_article", lambda article: "要約")
    stored: list[str] = []
    monkeypatch.setattr(collector, "_store_summaries", stored.extend)

    collector()

    titles = [section.strip().splitlines()[0] for section in stored]
    assert titles == [f"# a{i}" for i in range(4)] + [f"# b{i}" for i in range(4)]
