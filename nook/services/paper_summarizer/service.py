import inspect
import logging
import os
import re
from dataclasses import dataclass, field
from datetime import date, timedelta

import arxiv
import requests
from pydantic import BaseModel

from nook.services.arxiv_html import ARXIV_HTML_URL, extract_body_text
from nook.services.collect_window import (
    collect_date,
    collect_window_days,
    max_articles_per_tab,
    take_top,
)
from nook.services.collector_storage import CollectorStorage
from nook.services.llm_client import create_client
from nook.services.paper_summarizer.summary_schema import (
    PaperSummarySections,
    render_paper_summary_markdown,
)
from nook.services.storage import build_storage_backend
from nook.services.thumbnail import first_figure_image, thumbnail_markdown

logger = logging.getLogger(__name__)


class Config:
    hugging_face_api_url_format = "https://huggingface.co/api/papers?date={date}"
    hugging_face_request_timeout_seconds = 30
    arxiv_id_regex = r"\d{4}\.\d{5}"
    arxiv_ids_s3_key_format = "arxiv_ids-{date}.txt"
    summary_index_s3_key_format = "paper_summarizer/{date}.md"
    # 要約に渡す本文の上限(字)。論文の全文は 10 万字を超えることもあり、費用の大半を占めていた。
    # 冒頭(アブストラクト・導入・手法・結果)で要約に足りるので切る(#87)
    max_body_chars = 30000
    llm_timeout_ms = 180000


class HuggingFacePaper(BaseModel):
    arxiv_id: str
    upvotes: int


@dataclass
class PaperInfo:
    title: str
    abstract: str
    url: str
    contents: str
    # 論文の最初の図(#42)
    image: str | None = None
    summary: PaperSummarySections = field(init=False)


class PaperIdRetriever:
    def retrieve_from_hugging_face(
        self, window_days: int | None = None
    ) -> list[HuggingFacePaper]:
        """
        Retrieve the papers curated by Hugging Face over the collection window.

        昨日から `window_days` 日前まで(毎日の収集では昨日 1 日)の各日の Daily Papers を
        まとめる(#85)。同じ論文が複数の日に出たら upvotes の多い方を使う。
        一部の日が取れなくても続け、すべての日で失敗したときだけ例外を出す。

        Returns
        -------
        list[HuggingFacePaper]
            The list of arXiv papers and their upvotes.
        """
        days = collect_window_days() if window_days is None else window_days
        merged: dict[str, HuggingFacePaper] = {}
        errors: list[Exception] = []
        for days_ago in range(1, days + 1):
            try:
                papers = self._retrieve_day(
                    collect_date(today=date.today()) - timedelta(days=days_ago)
                )
            except requests.RequestException as error:
                logger.warning("failed to fetch hugging face papers: %s", error)
                errors.append(error)
                continue
            for paper in papers:
                known = merged.get(paper.arxiv_id)
                if known is None or paper.upvotes > known.upvotes:
                    merged[paper.arxiv_id] = paper
        if errors and len(errors) == days:
            raise errors[-1]
        return list(merged.values())

    def _retrieve_day(self, day: date) -> list[HuggingFacePaper]:
        response = requests.get(
            url=Config.hugging_face_api_url_format.format(
                date=day.strftime("%Y-%m-%d")
            ),
            timeout=Config.hugging_face_request_timeout_seconds,
        )
        response.raise_for_status()

        papers: list[HuggingFacePaper] = []
        for item in response.json():
            if not isinstance(item, dict):
                logger.warning("skipping hugging face paper with invalid payload item")
                continue

            paper_id = item.get("id")
            if not isinstance(paper_id, str):
                logger.warning("skipping hugging face paper with invalid id")
                continue
            if not re.fullmatch(Config.arxiv_id_regex, paper_id):
                logger.warning(
                    "skipping hugging face paper with invalid id format",
                    extra={"paper_id": paper_id},
                )
                continue

            upvotes = item.get("upvotes")
            if not isinstance(upvotes, int):
                logger.warning(
                    "skipping hugging face paper with invalid upvote count",
                    extra={"paper_id": paper_id},
                )
                continue

            papers.append(HuggingFacePaper(arxiv_id=paper_id, upvotes=upvotes))

        return papers


class PaperSummarizer:
    def __init__(self):
        self._client = create_client(timeout=Config.llm_timeout_ms)
        self._arxiv = arxiv.Client()
        self._storage = CollectorStorage(
            service_name="paper_summarizer",
            backend=build_storage_backend(os.environ),
        )
        self._paper_id_retriever = PaperIdRetriever()

        self._old_arxiv_ids = self._load_old_arxiv_ids()

    def __call__(self) -> None:
        papers = self._paper_id_retriever.retrieve_from_hugging_face()
        new_arxiv_ids = self._select_new_arxiv_ids(papers)

        print(f"The number of new arXiv IDs: {len(new_arxiv_ids)}")

        # upvotes の多い順に上位 N 本だけを要約する。要約できなかった分は次の論文で
        # 埋める(#85)。取得と要約は並行に行い、並びは upvotes の順のまま(#84)
        selected = take_top(
            new_arxiv_ids,
            self._process_paper_safely,
            max_articles_per_tab("paper_summarizer"),
        )

        # 要約できなかった論文は処理済みに入れず、次回また試す(#78)
        done = [(new_arxiv_ids[rank], md) for rank, md in selected if md]
        self._save_arxiv_ids([arxiv_id for arxiv_id, _ in done])
        self._store_summaries([md for _, md in done])

    def _process_paper_safely(self, arxiv_id: str) -> str | None:
        """1 本の失敗で全体を止めない。理由はログに残す。"""
        try:
            return self._process_paper(arxiv_id)
        except Exception:
            logger.exception("Failed to process paper %s", arxiv_id)
            return None

    def _process_paper(self, arxiv_id: str) -> str:
        paper_info = self._retrieve_paper_info(arxiv_id)
        self._storage.write_source_text(
            paper_info.url,
            f"Abstract: {paper_info.abstract}\n\n本文:\n{paper_info.contents}",
        )
        paper_info.summary = self._summarize_paper_info(paper_info)
        return self._stylize_paper_info(paper_info)

    def _retrieve_paper_info(self, id_or_url: str) -> PaperInfo:
        """
        Retrive arxiv paper info given its ID and information.

        Parameters
        ----------
        id_or_url : str
            The arXiv paper ID or URL.

        Returns
        -------
        PaperInfo
            The title, abstract, content, and URL of the paper.
        """

        if id_or_url.startswith("https://arxiv.org/"):
            arxiv_id = id_or_url.split("/")[-1]
        else:
            arxiv_id = id_or_url

        search = arxiv.Search(id_list=[arxiv_id])
        info = next(self._arxiv.results(search), None)
        if info is None:
            raise LookupError(f"arXiv に論文が見つかりません: {arxiv_id}")
        html, html_url = self._fetch_paper_html(arxiv_id)
        return PaperInfo(
            title=info.title,
            abstract=info.summary,
            url=info.entry_id,
            contents=extract_body_text(html)[: Config.max_body_chars],
            image=first_figure_image(html, html_url),
        )

    def _summarize_paper_info(self, paper_info: PaperInfo) -> PaperSummarySections:
        system_instruction = self._system_instruction_format.format(
            title=paper_info.title,
            url=paper_info.url,
            abstract=paper_info.abstract,
            contents=paper_info.contents,
        )

        return self._client.generate_structured_content(
            contents=self._contents,
            system_instruction=system_instruction,
            response_schema=PaperSummarySections,
        )

    def _stylize_paper_info(self, paper_info: PaperInfo) -> str:
        return render_paper_summary_markdown(
            title=paper_info.title,
            url=paper_info.url,
            summary=paper_info.summary,
            thumbnail=thumbnail_markdown(paper_info.image),
        )

    def _select_new_arxiv_ids(self, papers: list[HuggingFacePaper]) -> list[str]:
        selected_arxiv_ids: list[str] = []
        seen_arxiv_ids = set(self._old_arxiv_ids)

        for paper in sorted(papers, key=lambda paper: paper.upvotes, reverse=True):
            if paper.arxiv_id in seen_arxiv_ids:
                continue
            seen_arxiv_ids.add(paper.arxiv_id)
            selected_arxiv_ids.append(paper.arxiv_id)

        return selected_arxiv_ids

    def _store_summaries(self, summaries: list[str]) -> None:
        wrote = self._storage.write_daily_markdown(summaries)
        if not wrote:
            print("No paper summaries to store.")

    def _load_old_arxiv_ids(self) -> list[str]:
        arxiv_ids = []
        # これまでの実行で要約した論文と重ならないよう、期間の 2 倍
        # (最低 7 日)さかのぼる
        for i in range(1, max(7, 2 * collect_window_days()) + 1):
            state_key = Config.arxiv_ids_s3_key_format.format(
                date=(collect_date(today=date.today()) - timedelta(days=i)).strftime(
                    "%Y-%m-%d"
                )
            )
            content = self._storage.read_state(state_key)
            if content is None:
                continue
            arxiv_ids.extend(content.splitlines())

        return arxiv_ids

    def _save_arxiv_ids(self, new_arxiv_ids: list[str]) -> None:
        state_key = Config.arxiv_ids_s3_key_format.format(
            date=collect_date(today=date.today()).strftime("%Y-%m-%d")
        )
        self._storage.write_state(state_key, "\n".join(new_arxiv_ids))

    def _fetch_paper_html(self, arxiv_id: str) -> tuple[str, str]:
        """HTML 版の本文と、図の相対パスを解決する基準の URL を返す。"""
        html_url = ARXIV_HTML_URL.format(arxiv_id=arxiv_id)
        response = requests.get(html_url, timeout=60)
        response.encoding = response.apparent_encoding
        return response.text, getattr(response, "url", None) or html_url

    @property
    def _system_instruction_format(self) -> str:
        return inspect.cleandoc(
            """
            以下のテキストは、ある論文のタイトルとURL、abstract、および本文のコンテンツです。
            本文はhtmlから抽出されたもので、ノイズや不要な部分が含まれている可能性があります。
            よく読んで、ユーザーの質問に答えてください。

            title
            '''
            {title}
            '''

            url
            '''
            {url}
            '''

            abstract
            '''
            {abstract}
            '''

            contents
            '''
            {contents}
            '''
            """
        )

    @property
    def _contents(self) -> str:
        return inspect.cleandoc(
            """
            以下の structured output schema に従って、各 field を日本語で埋めてください。

            - `title_ja`: 論文タイトルの自然な日本語訳。固有の手法名やモデル名は原語のまま残す
            - `approach`: どのようなアプローチで課題を解決しようとしたか
            - `results`: 結果として何が達成できたのか
            - `limitations`: limitation や問題点。本文で言及されたものに加えて、本文から自然に推測できるものも含めてよい
            - `references`: 特に参照すべき参考文献。`title`、`url`、`rationale` を埋める

            なお、数式は説明に直接使わず、必要なら Python 風の疑似コードで言い換えてください。
            """
        )
