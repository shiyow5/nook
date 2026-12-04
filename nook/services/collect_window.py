"""収集する期間と、1 タブあたりの上限を 1 か所で決める(#85)。

収集は毎朝で、既定では直近 1 日の記事からタブごとに上位の記事を選ぶ。本数はタブごとに変えられる(#87)。
上限は LLM で要約する前に当て、費用が上限を超えないようにする。
値は環境変数で変えられ、GitHub Actions では `collect.yml` で明示している。
"""

import calendar
import os
import time
from collections.abc import Callable, Iterable, Mapping, Sequence
from datetime import date, datetime, timedelta
from datetime import time as clock
from email.utils import parsedate_to_datetime
from typing import Any, TypeVar

from nook.services.concurrency import bounded_map

ItemT = TypeVar("ItemT")
ResultT = TypeVar("ResultT")
EntryT = TypeVar("EntryT", bound=Mapping[str, Any])

WINDOW_DAYS_ENV = "NOOK_COLLECT_WINDOW_DAYS"
DEFAULT_WINDOW_DAYS = 1
MAX_ARTICLES_ENV = "NOOK_MAX_ARTICLES_PER_TAB"
DEFAULT_MAX_ARTICLES = 15
# 手動の収集で、保存する日付(収集日)を指定する(#96)。予定実行では空
COLLECT_DATE_ENV = "NOOK_COLLECT_DATE"
# 収集の範囲の区切り(収集日のこの時刻まで、#109)。予定実行は 6:17 に始まる
COLLECT_CUTOFF = clock(6, 0)
# 収集日として指定できる過去の日数(R2 の記事や既読の記録と食い違わない範囲)
MAX_COLLECT_DATE_AGE_DAYS = 14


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
    """何日前までの記事を対象にするか(既定 1。週 1 回の収集のころは 7、#85)。"""
    return _positive_int(
        os.environ if env is None else env, WINDOW_DAYS_ENV, DEFAULT_WINDOW_DAYS
    )


def max_articles_per_tab(
    service: str | None = None, env: Mapping[str, str | None] | None = None
) -> int:
    """1 タブ(1 collector)で要約する記事の上限(既定 15)。

    `NOOK_MAX_ARTICLES_<タブ名を大文字>`(例: NOOK_MAX_ARTICLES_JP_TECH_NEWS)があれば
    そのタブだけその値にする。毎日の収集で費用を月 500 円程度に収めるため、
    タブごとに本数を変えている(#87、collect.yml)。
    """
    resolved = os.environ if env is None else env
    if service:
        own = f"{MAX_ARTICLES_ENV.removesuffix('_PER_TAB')}_{service.upper()}"
        if (resolved.get(own) or "").strip():
            return _positive_int(resolved, own, DEFAULT_MAX_ARTICLES)
    return _positive_int(resolved, MAX_ARTICLES_ENV, DEFAULT_MAX_ARTICLES)


def collect_date(
    env: Mapping[str, str | None] | None = None, *, today: date | None = None
) -> date:
    """収集日。保存する Markdown の日付と、期間の起点に使う(#96)。

    `NOOK_COLLECT_DATE`(YYYY-MM-DD)があればその日、無ければ今日。
    失敗したタブを後から同じ週の分として作り直すためのもので、未来と 14 日より前は受け付けない。
    """
    current = today or date.today()
    raw = ((os.environ if env is None else env).get(COLLECT_DATE_ENV) or "").strip()
    if not raw:
        return current
    try:
        target = datetime.strptime(raw, "%Y-%m-%d").date()
    except ValueError as error:
        raise ValueError(f"{COLLECT_DATE_ENV} must be YYYY-MM-DD: {raw!r}") from error
    if target > current or (current - target).days > MAX_COLLECT_DATE_AGE_DAYS:
        raise ValueError(
            f"{COLLECT_DATE_ENV} must be within {MAX_COLLECT_DATE_AGE_DAYS} days before today: {raw!r}"
        )
    return target


def collect_window(
    env: Mapping[str, str | None] | None = None, *, today: date | None = None
) -> tuple[datetime, datetime]:
    """収集の範囲(始まり, 終わり)。始まりより後、終わりまでに公開された記事を対象にする(#109)。

    終わりは収集日の 6:00(runner は TZ=Asia/Tokyo)、始まりはその
    `NOOK_COLLECT_WINDOW_DAYS` 日前。実行した時刻によらないので、GitHub の予定実行が
    遅れても、収集日を指定して後から作り直しても同じ範囲になり、日と日の間に抜けも重なりもない。
    """
    end = datetime.combine(collect_date(env, today=today), COLLECT_CUTOFF)
    return end - timedelta(days=collect_window_days(env)), end


def in_window(published: datetime, window: tuple[datetime, datetime]) -> bool:
    """`published`(ローカル時刻、タイムゾーンなし)が範囲に入るか。"""
    start, end = window
    return start < published <= end


def utc_struct_to_local(parsed: time.struct_time) -> datetime:
    """feedparser の `*_parsed`(UTC)をローカル時刻(タイムゾーンなし)にする。

    `time.mktime` はローカル時刻として解釈するので使わない(日本時間では 9 時間ずれる、#109)。
    """
    return datetime.fromtimestamp(calendar.timegm(parsed))


def to_local(published: datetime) -> datetime:
    """タイムゾーン付きの日時をローカル時刻(タイムゾーンなし)にする。無ければそのまま。"""
    if published.tzinfo is None:
        return published
    return published.astimezone().replace(tzinfo=None)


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
                return float(calendar.timegm(parsed))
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
