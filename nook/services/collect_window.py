"""収集する期間と、1 タブあたりの上限を 1 か所で決める(#85)。

収集は週 1 回なので、既定では直近 7 日の記事からタブごとに上位 15 本を選ぶ。
上限は LLM で要約する前に当て、費用が上限を超えないようにする。
値は環境変数で変えられ、GitHub Actions では `collect.yml` で明示している。
"""

import os
import time
from collections.abc import Callable, Iterable, Mapping, Sequence
from datetime import datetime, timedelta
from email.utils import parsedate_to_datetime
from typing import Any, TypeVar

from nook.services.concurrency import bounded_map

ItemT = TypeVar("ItemT")
ResultT = TypeVar("ResultT")
EntryT = TypeVar("EntryT", bound=Mapping[str, Any])

WINDOW_DAYS_ENV = "NOOK_COLLECT_WINDOW_DAYS"
DEFAULT_WINDOW_DAYS = 7
MAX_ARTICLES_ENV = "NOOK_MAX_ARTICLES_PER_TAB"
DEFAULT_MAX_ARTICLES = 15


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


def collect_window_days(env: Mapping[str, str | None] | None = None) -> int:
    """何日前までの記事を対象にするか(既定 7)。"""
    return _positive_int(
        os.environ if env is None else env, WINDOW_DAYS_ENV, DEFAULT_WINDOW_DAYS
    )


def max_articles_per_tab(env: Mapping[str, str | None] | None = None) -> int:
    """1 タブ(1 collector)で要約する記事の上限(既定 15)。"""
    return _positive_int(
        os.environ if env is None else env, MAX_ARTICLES_ENV, DEFAULT_MAX_ARTICLES
    )


def window_start(
    now: datetime | None = None, env: Mapping[str, str | None] | None = None
) -> datetime:
    """この時刻より後に公開された記事を対象にする。"""
    return (now or datetime.now()) - timedelta(days=collect_window_days(env))


def round_robin(groups: Sequence[Sequence[ItemT]]) -> list[ItemT]:
    """各グループの 1 番目、2 番目…の順に交互に並べる(1 つのグループで埋まらないように)。"""
    ordered: list[ItemT] = []
    depth = max((len(group) for group in groups), default=0)
    for index in range(depth):
        ordered.extend(group[index] for group in groups if index < len(group))
    return ordered


def take_top(
    ranked: Iterable[ItemT],
    process: Callable[[ItemT], ResultT | None],
    limit: int,
) -> list[tuple[int, ResultT]]:
    """上位から `limit` 本を処理する。処理できなかった(None)分は次の候補で埋める。

    LLM を呼ぶのは処理した候補の分だけなので、本数は上限 + 失敗した数を超えない。
    戻り値は (`ranked` での順位, 結果) を順位の順に並べたもの。
    """
    candidates = list(ranked)
    done: list[tuple[int, ResultT]] = []
    position = 0
    while len(done) < limit and position < len(candidates):
        batch_size = limit - len(done)
        batch = list(enumerate(candidates[position : position + batch_size], position))
        position += len(batch)
        results = bounded_map(lambda pair: process(pair[1]), batch)
        done.extend(
            (rank, result)
            for (rank, _), result in zip(batch, results, strict=True)
            if result is not None
        )
    return done


def entry_timestamp(entry: Mapping[str, Any]) -> float | None:
    """RSS の記事の公開日時(UNIX 時刻)。分からなければ None。"""
    for key in ("published_parsed", "date_parsed", "updated_parsed"):
        parsed = entry.get(key)
        if parsed:
            try:
                return time.mktime(parsed)
            except (OverflowError, TypeError, ValueError):
                return None
    published = entry.get("published")
    if published:
        try:
            return parsedate_to_datetime(published).timestamp()
        except (TypeError, ValueError):
            return None
    return None


def newest_first(entries: Sequence[EntryT]) -> list[EntryT]:
    """RSS の記事を公開日時の新しい順にする。日時の分からない記事は元の順で後ろに置く。"""
    dated = [entry for entry in entries if entry_timestamp(entry) is not None]
    undated = [entry for entry in entries if entry_timestamp(entry) is None]
    dated.sort(key=lambda entry: entry_timestamp(entry) or 0.0, reverse=True)
    return dated + undated
