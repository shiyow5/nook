"""GitHub タブに、前の日までに載せたリポジトリを続けて載せない(#111)。"""

from datetime import date
from pathlib import Path

import pytest

import nook.services.github_trending.service as github_service
from nook.services.storage import FilesystemStorageBackend


class _FixedDate(date):
    @classmethod
    def today(cls) -> "_FixedDate":
        return cls(2026, 12, 7)


def _collector(
    monkeypatch: pytest.MonkeyPatch, backend: FilesystemStorageBackend
) -> github_service.GithubTrending:
    monkeypatch.setenv("NOOK_MAX_ARTICLES_PER_TAB", "2")
    monkeypatch.setattr(github_service, "date", _FixedDate)
    monkeypatch.setattr(github_service, "create_client", lambda **kwargs: object())
    monkeypatch.setattr(github_service, "build_storage_backend", lambda env: backend)
    monkeypatch.setattr(
        github_service.Config, "load_languages", classmethod(lambda cls: ["python"])
    )
    collector = github_service.GithubTrending()
    names = ["a/old", "b/new", "c/older", "d/next"]
    monkeypatch.setattr(
        collector,
        "_retrieve_repositories",
        lambda url: [
            github_service.Repository(
                name=name, description=None, link=f"https://github.com/{name}", stars=1
            )
            for name in names
        ],
    )

    def enrich(repo: github_service.Repository) -> github_service.Repository:
        repo.summary = "要約"
        return repo

    monkeypatch.setattr(collector, "_enrich_repository", enrich)
    return collector


def _titles(backend: FilesystemStorageBackend, day: str) -> list[str]:
    markdown = backend.read_markdown("github_trending", date.fromisoformat(day))
    return [
        line.removeprefix("# ")
        for line in (markdown or "").splitlines()
        if line.startswith("# ")
    ]


def test_repositories_shown_in_recent_days_are_skipped(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    backend = FilesystemStorageBackend(data_dir=tmp_path)
    backend.write_state("github_trending", "repos-2026-12-06.txt", "a/old\n")
    backend.write_state("github_trending", "repos-2026-11-30.txt", "c/older\n")
    # 8 日前は除外の範囲の外
    backend.write_state("github_trending", "repos-2026-11-29.txt", "b/new\n")

    _collector(monkeypatch, backend)()

    # 載せたものを飛ばし、ランキングの次で埋める
    assert _titles(backend, "2026-12-07") == ["b/new", "d/next"]
    assert backend.read_state("github_trending", "repos-2026-12-07.txt") == (
        "b/new\nd/next"
    )


def test_recollecting_the_same_day_does_not_skip_its_own_repositories(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    backend = FilesystemStorageBackend(data_dir=tmp_path)
    backend.write_state("github_trending", "repos-2026-12-07.txt", "a/old\nb/new")

    _collector(monkeypatch, backend)()

    assert _titles(backend, "2026-12-07") == ["a/old", "b/new"]


def test_collecting_continues_when_the_history_cannot_be_read(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    class _BrokenHistory(FilesystemStorageBackend):
        def read_state(self, service_name: str, key: str) -> str | None:
            raise OSError("R2 is down")

    backend = _BrokenHistory(data_dir=tmp_path)

    _collector(monkeypatch, backend)()

    assert _titles(backend, "2026-12-07") == ["a/old", "b/new"]
