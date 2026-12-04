from datetime import date
from pathlib import Path

from nook.services.collector_storage import CollectorStorage
from nook.services.storage import FilesystemStorageBackend
from nook.services.viewer.content import _split_markdown_sections


def test_collector_storage_writes_daily_markdown_with_default_separator(
    tmp_path: Path,
) -> None:
    storage = CollectorStorage(
        service_name="tech_news",
        backend=FilesystemStorageBackend(data_dir=tmp_path),
    )

    wrote = storage.write_daily_markdown(
        ["first summary", "second summary"],
        day=date(2026, 4, 8),
    )

    assert wrote is True
    assert (tmp_path / "tech_news" / "2026-04-08.md").read_text(
        encoding="utf-8"
    ) == "first summary\n\n---\n\nsecond summary"


def test_collector_storage_skips_empty_daily_markdown(tmp_path: Path) -> None:
    storage = CollectorStorage(
        service_name="tech_news",
        backend=FilesystemStorageBackend(data_dir=tmp_path),
    )

    wrote = storage.write_daily_markdown([], day=date(2026, 4, 8))

    assert wrote is False
    assert not (tmp_path / "tech_news" / "2026-04-08.md").exists()


def test_collector_storage_round_trips_state(tmp_path: Path) -> None:
    storage = CollectorStorage(
        service_name="paper_summarizer",
        backend=FilesystemStorageBackend(data_dir=tmp_path),
    )

    storage.write_state("arxiv_ids-2026-04-08.txt", "1234.56789\n")

    assert storage.read_state("arxiv_ids-2026-04-08.txt") == "1234.56789\n"


def test_collector_storage_drops_horizontal_rules_inside_a_summary(
    tmp_path: Path,
) -> None:
    """要約の中の `---` は記事の区切りと見分けられないので、保存前に除く(#107)。"""
    storage = CollectorStorage(
        service_name="tech_feed",
        backend=FilesystemStorageBackend(data_dir=tmp_path),
    )
    qwen = "# Welcome Qwen 4\n\n### 1. 概要\n本文1\n\n---\n\n### 2. 推論\n本文2\n  ---  \n### まとめ\n本文3"

    storage.write_daily_markdown(
        [qwen, "# MedGemma 2\n\n本文"], day=date(2026, 12, 4), separator="\n---\n"
    )

    written = (tmp_path / "tech_feed" / "2026-12-04.md").read_text(encoding="utf-8")
    sections = _split_markdown_sections(written)
    assert [section.splitlines()[0] for section in sections] == [
        "# Welcome Qwen 4",
        "# MedGemma 2",
    ]
    assert "本文1" in sections[0] and "本文3" in sections[0]
