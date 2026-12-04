import json
import os
import sys
import threading
import time
import traceback
from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from nook.deploy.github.notify import notify_collection
from nook.deploy.github.prefixed_output import log_label, prefixed_std_streams
from nook.services.catalog import get_service_definition
from nook.services.collect_window import collect_date
from nook.services.collector_settings import SettingsMode, apply_collector_settings
from nook.services.llm_budget import collector_scope, usage_summary
from nook.services.registry import run_collector
from nook.services.storage import StorageBackend, build_storage_backend

CollectorRunnerFn = Callable[[str], None]


def parse_collector_names(raw_names: str) -> list[str]:
    names = [name.strip() for name in raw_names.split(",") if name.strip()]
    if not names:
        raise ValueError("at least one collector name is required")

    for name in names:
        try:
            definition = get_service_definition(name)
        except KeyError as error:
            raise ValueError(f"unknown collector service: {name}") from error
        if definition.kind != "collector":
            raise ValueError(f"{name} is not a collector service")
    return names


# 先に終わっていてほしい collector。arxiv_news は paper_summarizer がその日に保存した
# arxiv_ids を読んで Papers タブとの重複を除くので、同じ実行に両方あれば後から始める(#84)
COLLECTOR_DEPENDENCIES: dict[str, frozenset[str]] = {
    "arxiv_news": frozenset({"paper_summarizer"}),
}
# collector を同時に動かす数。未設定なら指定された collector をすべて同時に動かす
COLLECTOR_PARALLELISM_ENV = "NOOK_COLLECTOR_PARALLELISM"


def run_collectors(
    names: Sequence[str],
    runner: CollectorRunnerFn | None = None,
    *,
    parallelism: int | None = None,
) -> list[str]:
    """collector をスレッドで同時に動かし、失敗した collector の名前を `names` の順で返す。

    1 つが例外で落ちても残りは最後まで動かす。ログの各行には collector 名を付ける。
    """
    resolved_runner = runner or run_collector
    ordered = _dependency_order(names)
    workers = parallelism or _parallelism_from_env(len(ordered))
    finished = {name: threading.Event() for name in ordered}
    statuses: dict[str, str] = {}

    def run_one(name: str) -> None:
        for dependency in COLLECTOR_DEPENDENCIES.get(name, frozenset()):
            if dependency in finished:
                finished[dependency].wait()
        started = time.monotonic()
        try:
            with log_label(name), collector_scope(name):
                try:
                    resolved_runner(name)
                finally:
                    sys.stdout.flush()
                    sys.stderr.flush()
        except Exception:
            with log_label(name):
                print(traceback.format_exc(), file=sys.stderr, flush=True)
            statuses[name] = "failed"
        else:
            statuses[name] = "succeeded"
        finally:
            finished[name].set()
        _log(
            collector=name,
            status=statuses[name],
            seconds=round(time.monotonic() - started, 1),
        )

    # 依存先を先に submit するので、待っている collector が枠を占めても
    # 依存先はすでに動いている(枠が足りずに止まることはない)
    with (
        prefixed_std_streams(),
        ThreadPoolExecutor(max_workers=max(1, workers)) as executor,
    ):
        futures = [executor.submit(run_one, name) for name in ordered]
        for future in futures:
            future.result()
    return [name for name in names if statuses.get(name) == "failed"]


def _dependency_order(names: Sequence[str]) -> list[str]:
    """依存先が前に来るように並べる。それ以外は指定された順のまま。"""
    ordered: list[str] = []
    remaining = list(dict.fromkeys(names))
    while remaining:
        for name in remaining:
            dependencies = COLLECTOR_DEPENDENCIES.get(name, frozenset())
            if all(dep in ordered or dep not in remaining for dep in dependencies):
                ordered.append(name)
                remaining.remove(name)
                break
        else:  # 循環していたら残りを指定順で並べる
            ordered.extend(remaining)
            break
    return ordered


def _parallelism_from_env(default: int) -> int:
    raw = os.environ.get(COLLECTOR_PARALLELISM_ENV, "").strip()
    if not raw:
        return default
    value = int(raw)
    if value < 1:
        raise ValueError(f"{COLLECTOR_PARALLELISM_ENV} must be a positive integer")
    return value


def resolve_collector_names(
    names: Sequence[str],
    env: dict[str, str],
    backend_factory: Callable[[dict[str, str]], StorageBackend] = build_storage_backend,
) -> list[str]:
    """NOOK_COLLECTOR_SETTINGS が apply / publish のとき、画面の設定(#7)を反映する。

    apply は予定実行用で、設定画面で止めた collector を外す。publish は手動実行用で、
    指定された collector はそのまま動かし、設定画面用の既定値だけ書き出す。
    """
    mode = env.get("NOOK_COLLECTOR_SETTINGS", "").strip()
    if not mode:
        return list(names)
    if mode not in ("apply", "publish"):
        raise ValueError("NOOK_COLLECTOR_SETTINGS must be apply or publish")
    scheduled_raw = env.get("NOOK_SCHEDULED_COLLECTORS", "").strip()
    scheduled = parse_collector_names(scheduled_raw) if scheduled_raw else list(names)
    settings_mode: SettingsMode = "apply" if mode == "apply" else "publish"
    return apply_collector_settings(
        names, backend_factory(env), mode=settings_mode, scheduled=scheduled
    )


def main(argv: Sequence[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) != 1:
        print(
            "usage: python -m nook.deploy.github.run_collectors <name,name,...>",
            file=sys.stderr,
        )
        return 2

    env = dict(os.environ)
    names = resolve_collector_names(parse_collector_names(args[0]), env)
    failed = run_collectors(names)
    # Gemini の使用量と費用の見込み(#87)。ログに残し、通知にも 1 行添える
    usage = usage_summary(env)
    _log(event="llm_usage", **usage)
    sent = notify_collection(
        names=names,
        failed=failed,
        env=env,
        backend_factory=build_storage_backend,
        day=collect_date(),
        usage=usage,
    )
    if sent and env.get("RUNNER_TEMP"):
        # ワークフローの失敗時の通知(collect.yml)が同じ内容を重ねて送らないための印
        Path(env["RUNNER_TEMP"], "nook-notified").touch()
    if failed:
        _log(event="collectors_failed", collectors=failed)
        return 1
    return 0


def _log(**fields: object) -> None:
    print(json.dumps(fields, ensure_ascii=False, default=str), flush=True)


if __name__ == "__main__":
    raise SystemExit(main())
