"""collector の中で記事の取得と要約を並行に行うための道具(#84)。

GitHub Actions では collector どうしもスレッドで同時に動く(`run_collectors`)。
Gemini を同時に呼ぶ数は、プロセス全体で `llm_slot()` の上限までに抑える。
"""

import contextvars
import os
import threading
from collections.abc import Callable, Iterable, Iterator, Mapping
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from typing import TypeVar

ItemT = TypeVar("ItemT")
ResultT = TypeVar("ResultT")

# 1 つの collector の中で、記事の取得と要約を同時に進める本数
COLLECTOR_WORKERS_ENV = "NOOK_COLLECTOR_WORKERS"
DEFAULT_COLLECTOR_WORKERS = 4
# プロセス全体で同時に LLM を呼ぶ数
LLM_CONCURRENCY_ENV = "NOOK_LLM_CONCURRENCY"
DEFAULT_LLM_CONCURRENCY = 8


def _positive_int(env: Mapping[str, str | None], name: str, default: int) -> int:
    raw = (env.get(name) or "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError as error:
        raise ValueError(f"{name} must be a positive integer: {raw!r}") from error
    if value < 1:
        raise ValueError(f"{name} must be a positive integer: {raw!r}")
    return value


def collector_workers(env: Mapping[str, str | None] | None = None) -> int:
    return _positive_int(
        os.environ if env is None else env,
        COLLECTOR_WORKERS_ENV,
        DEFAULT_COLLECTOR_WORKERS,
    )


_llm_semaphore = threading.BoundedSemaphore(
    _positive_int(os.environ, LLM_CONCURRENCY_ENV, DEFAULT_LLM_CONCURRENCY)
)


@contextmanager
def llm_slot() -> Iterator[None]:
    """LLM を 1 回呼ぶ間だけ枠を 1 つ使う。再試行の待ちの間は枠を返す。"""
    with _llm_semaphore:
        yield


def bounded_map(
    fn: Callable[[ItemT], ResultT],
    items: Iterable[ItemT],
    *,
    max_workers: int | None = None,
) -> list[ResultT]:
    """`fn` を最大 `max_workers` 本ずつ同時に動かし、結果を `items` と同じ順で返す。

    `fn` の中の例外はそのまま呼び出し側に出る。呼び出し元のスレッドの contextvars
    (ログの接頭辞など)を各タスクに引き継ぐ。
    """
    materialized = list(items)
    workers = collector_workers() if max_workers is None else max_workers
    if workers < 1:
        raise ValueError("max_workers must be at least 1")
    if workers == 1 or len(materialized) <= 1:
        return [fn(item) for item in materialized]

    # copy_context は submit する側(このスレッド)で呼ぶ必要がある
    with ThreadPoolExecutor(max_workers=min(workers, len(materialized))) as executor:
        futures = [
            executor.submit(contextvars.copy_context().run, fn, item)
            for item in materialized
        ]
        return [future.result() for future in futures]
