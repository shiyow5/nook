# nook(Cloudflare 版)

技術ニュース、国内の技術記事、論文、OSS の動向を毎朝集めて日本語で要約し、ブラウザで読む個人用アプリです。記事ごとに AI へ質問したり、自分の言葉でまとめて添削してもらったりできます。

[discus0434/nook](https://github.com/discus0434/nook) をもとに、AWS を使わず GitHub Actions と Cloudflare で動くように作り替えました。

![ホーム](assets/screenshots/home.webp)

<table>
<tr>
<td width="68%"><img src="assets/screenshots/read.webp" alt="詳細画面と演習のパネル"></td>
<td><img src="assets/screenshots/mobile.webp" alt="スマホのホーム"></td>
</tr>
<tr>
<td align="center">詳細画面と演習のパネル</td>
<td align="center">スマホ</td>
</tr>
</table>

## できること

| 機能 | 中身 |
|---|---|
| 今日の 5 本 | AI が全タブから、読み切れる量だけ選ぶ。興味のある語や読んだ記事の傾向も使う |
| 一言でいうと | 題名より先に結論と「なぜ読む」、読む時間の目安を出す |
| 話題のまとめ | 多くの記事が取り上げた出来事を 4〜6 個にまとめる |
| 学びのパネル | 用語の解説、4 択の理解度チェック、AI チャット、自分の言葉での要約の添削 |
| 整理 | ブックマーク、用語辞書、履歴、アーカイブ、学習カレンダー |
| 設定 | 収集するタブ、フィード、キーワードを画面から変える |

画面ごとの詳しい説明は [docs/FEATURES.md](docs/FEATURES.md) にあります。

## 仕組み

```mermaid
flowchart LR
  subgraph GH["GitHub Actions(毎朝 6:17)"]
    C["collector<br>タブごとに同時に実行"]
  end
  G["Gemini API<br>要約"]
  R2[("Cloudflare R2<br>記事と要約")]
  subgraph CF["Cloudflare Worker"]
    V["viewer"]
    D[("D1<br>履歴・演習")]
  end
  A["Cloudflare Access<br>本人だけ"]
  U(["ブラウザ"])

  C -- 記事を要約 --> G
  C -- 保存 --> R2
  V -- 読む --> R2
  V --- D
  V -- チャット・まとめ --> G
  U --> A --> V
```

一度要約した記事は R2 に保存して使い回し、90 日たつと消します。設計の詳細は [docs/DESIGN.md](docs/DESIGN.md) を見てください。

## タブと情報源

各タブは、前の日の 6 時から収集日の 6 時までに出た記事から、上位の数本だけを要約します。いつ実行しても、作り直しても同じ範囲です(#109)。

| タブ | 本数 | 情報源と選び方 |
|---|---:|---|
| 国内 | 6 | Zenn、Qiita、note、はてなブックマーク IT、DevelopersIO |
| News | 5 | 海外の AI・テック系メディア、OpenAI / AWS のブログ、日経系、ITmedia AI+ |
| HN | 5 | Hacker News のスコア上位 |
| GitHub | 3 | GitHub Trending(Python)の上位。過去 7 日に載せたものは飛ばす |
| Papers | 3 | Hugging Face Daily Papers の upvotes 上位。本文を読んで要約する |
| Feeds | 2 | Hugging Face、Google Research、DeepMind のブログ |
| arXiv | 2 | cs.CL / cs.LG / cs.AI の新着から、指定した語に一致した論文 |
| ProductHunt | – | 投票数の上位。API の鍵を登録すると有効([#8](https://github.com/shiyow5/nook/issues/8)) |
| Reddit | – | r/LocalLLaMA。API と RSS が使えないため既定でオフ(#94) |

フィードを順に回すタブ(国内、News、Feeds)は、各フィードの新しい記事から 1 本ずつ選びます。

## 費用

Gemini の費用を月 500 円程度に収めるよう、本数を上の表のとおりに絞っています(#87)。

| 項目 | 値 |
|---|---|
| 1 日の要約 | 約 24 回(12/4 の実測) |
| 1 日の費用 | 収集で約 7 円(0.047 ドル)、画面のまとめで約 2 円 |
| 1 か月の見込み | 約 280〜350 円 |
| 1 回の上限 | 0.08 ドル。超えたらそれ以降は要約しない |

Cloudflare と GitHub Actions は無料枠の中で動きます。Discord に通知を送ると、その回の費用の見込みも出ます。試算の内訳は [docs/CLOUDFLARE.md](docs/CLOUDFLARE.md) に載せました。本数は `collect.yml` の `NOOK_MAX_ARTICLES_<タブ>` で変えられます。

## 導入

R2、Worker、Access の作り方と、GitHub に登録する Secrets と Variables は [docs/CLOUDFLARE.md](docs/CLOUDFLARE.md) にまとめています。必要なものは Cloudflare アカウント(R2 の有効化に支払い方法の登録が必要)と Gemini API キーです。

## 開発

```bash
uv sync --dev
make post-change        # ruff format、ruff check、pytest

cd nook/deploy/cloudflare/viewer
npm ci
npm test                # Workers のランタイム上で vitest
npm run typecheck
```

viewer は main にマージされると `deploy-viewer` が自動でデプロイします。

収集を手で動かすときは collector 名を指定します。失敗したタブだけを作り直すときは、収集日も付けます(14 日前まで、#96)。

```bash
gh workflow run collect.yml -f collectors=jp_tech_news
gh workflow run collect.yml -f collectors=paper_summarizer -f date=2026-11-30
```

AI エージェントに作業させるときの決まりは [AGENTS.md](AGENTS.md) です。

## 進め方

Issue 駆動で進めています。不具合と要望は [Issues](https://github.com/shiyow5/nook/issues) に登録し、Issue ごとにブランチと Pull Request を作ります。学習支援の今後の計画は [#23](https://github.com/shiyow5/nook/issues/23) です。

## ライセンス

[discus0434/nook](https://github.com/discus0434/nook) の派生物で、同じ GNU Affero General Public License v3.0 で公開しています。詳細は [LICENSE](LICENSE) を見てください。
