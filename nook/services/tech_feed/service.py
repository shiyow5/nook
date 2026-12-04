import inspect
import os
import time
import traceback
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

import feedparser
import requests
from bs4 import BeautifulSoup

from nook.services.collect_window import (
    max_articles_per_tab,
    newest_first,
    round_robin,
    take_top,
    window_start,
)
from nook.services.collector_storage import CollectorStorage
from nook.services.concurrency import bounded_map
from nook.services.config import load_service_toml
from nook.services.llm_client import create_client
from nook.services.storage import build_storage_backend
from nook.services.thumbnail import (
    image_from_entry,
    image_from_soup,
    thumbnail_markdown,
)

_MARKDOWN_FORMAT = """
# {title}

[View on {feed_name}]({url})

{thumbnail}

{summary}
"""


class Config:
    # 1 フィードあたりの上限。タブ全体の上限は NOOK_MAX_ARTICLES_PER_TAB
    tech_feed_max_entries_per_day = 10
    summary_index_s3_key_format = "tech_feed/{date}.md"

    @classmethod
    def load_feeds(cls) -> dict[str, str]:
        """Load feed URLs from feed.toml file."""
        feed_data = load_service_toml("tech_feed", "feed.toml")

        # Create a dictionary mapping feed names to URLs
        feeds = {}
        for feed in feed_data.get("feeds", []):
            feeds[feed["name"]] = feed["url"]

        return feeds


@dataclass
class Article:
    feed_name: str
    title: str
    url: str
    text: str
    soup: BeautifulSoup
    category: str | None = field(default=None)
    # 一覧と本文の上に出すサムネイル(#42)
    image: str | None = field(default=None)
    summary: list[str] = field(init=False)


class TechFeed:
    def __init__(self) -> None:
        self._client = create_client()
        self._storage = CollectorStorage(
            service_name="tech_feed",
            backend=build_storage_backend(os.environ),
        )
        self._tech_feed_urls = Config.load_feeds()
        # 収集の期間(NOOK_COLLECT_WINDOW_DAYS、既定 1 日)の記事を対象にする(#85)
        self._threshold = window_start()

    def __call__(self) -> None:
        # 記事の取得と要約を上限つきで並行に行う(#84)
        feeds = list(self._tech_feed_urls.items())
        entries_per_feed = bounded_map(self._fetch_feed_entries, feeds)
        candidates_per_feed = [
            [
                (feed_index, position, entry, feed_name)
                for position, entry in enumerate(entries)
            ]
            for feed_index, ((feed_name, _), entries) in enumerate(
                zip(feeds, entries_per_feed, strict=True)
            )
        ]
        # フィードを順に回して新しい記事から 1 本ずつ選び、上限は要約の前に当てる(#85)
        ranked = round_robin(candidates_per_feed)
        selected = take_top(
            ranked,
            lambda candidate: self._process_entry((candidate[2], candidate[3])),
            max_articles_per_tab("tech_feed"),
        )
        # 表示はフィードの順・各フィードの新しい順にまとめる
        selected.sort(key=lambda pair: ranked[pair[0]][:2])
        self._store_summaries([markdown for _, markdown in selected])

    def _fetch_feed_entries(self, feed: tuple[str, str]) -> list[dict[str, Any]]:
        _, feed_url = feed
        feed_parser: feedparser.FeedParserDict = feedparser.parse(feed_url)
        entries = newest_first(self._filter_entries(feed_parser))
        return entries[: Config.tech_feed_max_entries_per_day]

    def _process_entry(self, candidate: tuple[dict[str, Any], str]) -> str | None:
        entry, feed_name = candidate
        try:
            article = self._retrieve_article(entry, feed_name=feed_name)
        except Exception as e:
            print(f"Error processing entry {entry.get('link', 'N/A')}: {e}")
            traceback.print_exc()
            return None
        self._storage.write_source_text(article.url, article.text)
        article.summary = self._summarize_article(article)
        return self._stylize_article(article)

    def _filter_entries(
        self, feed_parser: feedparser.FeedParserDict
    ) -> list[dict[str, Any]]:
        filtered_entries = []
        for entry in feed_parser["entries"]:
            date_ = entry.get("date_parsed") or entry.get("published_parsed")
            if not date_:
                print(f"date_ is None: {entry.link}")
                print(entry)
                continue
            try:
                published_dt = datetime.fromtimestamp(time.mktime(date_))
            except Exception as e:
                print(f"Error converting date: {e}")
                traceback.print_exc()
                print(f"entry: {entry.link}")
                print(entry)
                continue
            if published_dt > self._threshold:
                filtered_entries.append(entry)
        return filtered_entries

    def _retrieve_article(self, entry: dict[str, Any], feed_name: str) -> Article:
        try:
            response = requests.get(entry.link, timeout=15)
            soup = BeautifulSoup(response.text, "html.parser")
            text = "\n".join(
                [
                    p.get_text()
                    for p in soup.find_all(
                        ["p", "code", "ul", "h1", "h2", "h3", "h4", "h5", "h6"]
                    )
                ]
            )
            return Article(
                feed_name=feed_name,
                title=entry.title,
                url=entry.link,
                text=text,
                soup=soup,
                image=image_from_soup(soup, entry.link) or image_from_entry(entry),
            )
        except Exception as e:
            raise Exception(f"Error raised while retrieving article: {e}") from e

    def _store_summaries(self, summaries: list[str]) -> None:
        wrote = self._storage.write_daily_markdown(summaries, separator="\n---\n")
        if not wrote:
            print("No summaries to store.")

    def _stylize_article(self, article: Article) -> str:
        return _MARKDOWN_FORMAT.format(
            title=article.title,
            feed_name=article.feed_name,
            url=article.url,
            thumbnail=thumbnail_markdown(article.image),
            summary=article.summary,
        )

    def _summarize_article(self, article: Article) -> str:
        if not article.text or article.text.isspace():
            print(f"Skipping summarization for {article.url} due to empty content.")
            return "Content could not be retrieved or was empty."
        try:
            return self._client.generate_content(
                contents=self._contents_format.format(
                    title=article.title, text=article.text[:20000]
                ),
                system_instruction=self._system_instruction,
            )
        except Exception as e:
            print(f"Error during summarization for {article.url}: {e}")
            return f"Error summarizing content: {e}"

    @property
    def _system_instruction(self) -> str:
        return inspect.cleandoc(
            """
            ユーザーから記事のタイトルと文章が与えられるので、内容をよく読み、日本語でとても詳細な要約を作成してください。
            与えられる文章はHTMLから抽出された文章なので、一部情報が欠落していたり、数式、コード、不必要な文章などが含まれている場合があります。
            要約以外の出力は不要です。
            """
        )

    @property
    def _contents_format(self) -> str:
        return inspect.cleandoc(
            """
            {title}

            本文:
            {text}
            """
        )
