# Design Doc

## アーキテクチャ概要

Nook は collector 群と viewer を `nook/services/` 配下のマイクロサービス package として持ち、実行面だけを adapter で切り替える構成になった。AWS では CDK + Lambda + EventBridge + S3、local では Ubuntu `systemd --user` または macOS `launchd` + filesystem storage を使う。viewer はどちらの runtime でも FastAPI を使うが、storage と job trigger は runtime ごとに差し替える。

## 実行モード

- Cloudflare(詳細は `docs/CLOUDFLARE.md`):
  - 通知(#22): `nook/deploy/github/notify.py` が、収集の最後に R2 のその日の Markdown から記事数と先頭の記事を数え、Discord の Webhook(Secrets の `DISCORD_WEBHOOK_URL`)に送る。予定実行(`NOOK_COLLECTOR_SETTINGS=apply`)では毎回、手動実行では失敗したときだけ。Webhook が未登録なら何もせず、通知の失敗は収集の終了コードに影響させない(ログに URL を出さない)。collector より前で落ちたときは `collect.yml` の `Notify failure` が curl で知らせ、Python が通知済みのとき(`$RUNNER_TEMP/nook-notified`)は重ねて送らない。
  - collector は `.github/workflows/collect.yml` が毎朝 06:17 JST と workflow_dispatch で実行する(一時は費用のため週 1 回にしていた、#79。#87 で毎日に戻した)。日付を指定しない `/` と `/read` は、今日の記事がなければ直近 14 日で記事のある最後の日へ 302 で送る(`content.ts` の `latestArticleDay`、R2 を `{tab}/` で list する)。`nook/deploy/github/run_collectors.py` がカンマ区切りの collector をスレッドで同時に実行し(#84)、失敗があっても残りを実行してから非 0 で終了する。arxiv_news は paper_summarizer がその日に保存した `arxiv_ids-<date>.txt` を読んで重複を除くので、同じ実行に両方あれば paper_summarizer が終わる(失敗も含む)まで待つ(`COLLECTOR_DEPENDENCIES`)。collector の print や traceback は `prefixed_output.py` が行ごとに `[<collector>] ` を付けて書き、行の途中で別の collector の出力が混ざらないようにする。collector の中では記事の取得と要約を `nook/services/concurrency.py` の `bounded_map` で最大 `NOOK_COLLECTOR_WORKERS`(既定 4)本ずつ並行に行い、結果は入力と同じ順で返すので Markdown の並びは順に処理したときと変わらない。以前は記事ごとに `time.sleep(2)` などで待っていたが、やめた。Gemini を同時に呼ぶ数は `llm_client.py` がプロセス全体のセマフォ(`NOOK_LLM_CONCURRENCY`、既定 8)で抑え、429 / 5xx / 通信の失敗は tenacity で指数的に間隔を広げ(15〜120 秒、ゆらぎ 0〜5 秒)最大 7 回試す。boto3 の既定セッションからの client 作成はスレッドセーフでないので `S3StorageBackend` はロックの中で作る。PRAW もスレッドセーフでないため、Reddit への問い合わせは順に行い、要約だけを並行にする。
  - 収集の期間と上限(#85、#87): 各 collector は `collect_window()` の範囲、つまり収集日の 6:00(JST)までで、その `NOOK_COLLECT_WINDOW_DAYS`(既定 1)日前の 6:00 より後に公開された記事から上位の記事だけを要約する(#109)。範囲は実行した時刻によらないので、予定実行が遅れても、収集日を指定して作り直しても同じになり、日と日の間に抜けも重なりもない。RSS の `*_parsed` は UTC なので `utc_struct_to_local`(`calendar.timegm`)でローカル時刻にする(以前の `time.mktime` は 9 時間ずれていた)。HN の検索 API には `created_at_i` の上限と下限を、Product Hunt には範囲を UTC にした `postedAfter` / `postedBefore` を渡す。本数は `NOOK_MAX_ARTICLES_<タブ名を大文字>`(例: `NOOK_MAX_ARTICLES_JP_TECH_NEWS`)、無ければ `NOOK_MAX_ARTICLES_PER_TAB`(既定 15)。どれも `nook/services/collect_window.py` で読み、`collect.yml` に値を明示している(毎日の収集では国内 6、News 5、HN 5、GitHub 3、Papers 3、Feeds 2、arXiv 2)。上限は LLM で要約する前に当て、`take_top` は上位から順に処理して、本文が取れないなどで落ちた分だけ次の候補で埋める(要約の回数は上限 + 落ちた本数を超えない)。上位の決め方は、HN がスコア順(Algolia の HN 検索 API `hn.algolia.com/api/v1/search` を `created_at_i` と `points>=20` で絞る。失敗したら Firebase の topstories)、Product Hunt が投票数順、GitHub がランキング(期間が 1 日なら `?since=daily`、7 日なら weekly)の順位で言語を順に回す、Papers が期間内の各日の Hugging Face papers API をまとめた upvotes 順、Reddit が `top(time_filter="day")`(7 日なら week)のスコア順。スコアのない RSS(tech_news / jp_tech_news / arxiv_news / tech_feed / google_alerts)は各フィードの中を新しい順にし、フィードを順に回して 1 本ずつ選ぶ(`round_robin`)ので、1 つのフィードでタブが埋まらない。表示はフィードの順・各フィードの新しい順にまとめ直す。arXiv の RSS は最新の公開日の分しか載せないので、arxiv_news は期間を広げても直近 1 日分が対象になる。出力は今までどおり 1 回の実行で 1 ファイル(`<tab>/<実行した日>.md`)。
  - 保存先は `S3StorageBackend` を `NOOK_S3_ENDPOINT_URL` / `NOOK_S3_REGION` で R2 に向けたもの。runner は `TZ=Asia/Tokyo` で動かし、日付を JST に揃える。
  - viewer は `nook/deploy/cloudflare/viewer/` の TypeScript Worker。R2 binding から Markdown と state を読み書きし、画面の `public/app.js` / `public/app.css` は Workers static assets として `/static/*` で配信する(Python 版の `viewer.js` / `viewer.css` とは別のファイル)。API の形は Python 版と同じで、天気 API は持たない。
  - 画面は 2 つに分けている(#56)。`/` はホーム(`home.ts` と `public/home.js`)で、Markdown の最終更新時刻、続きから読む(詳細画面が localStorage の `nook.lastRead` に書く最後の記事)、週のまとめ、タブごとのカード(国内・海外・論文の順、記事のないタブは後ろ、`<details>` の「もっと見る」に畳む)を出す。総本数は出さない。週のまとめ(#86)は `digest.ts` が作り、R2 の `_state/digest/<date>.json` に保存する。中身は、今日の 5 本(`picks`、AI に 10 本まで順位をつけさせ、国内・海外・論文から少なくとも 1 本ずつ入れたうえで 1 タブ 2 本までに絞る(#98、`selectPicks`。AI の順位に無い分類は、その分類で先頭の記事を理由なしで足し、画面は一言要約の「なぜ大事か」を出す)。順位は記事の重要さ・人気・読者に合うかで決めさせる。人気は本文の Score / Stars / Votes と、人気の順に並ぶタブ(HN・GitHub・Papers・Product Hunt・Reddit)でのタブ内の順位。読者の手がかりは `loadReaderContext` が D1 から作る、興味のある語、直近 60 日に開いた記事のタブごとの本数と題名 20 本、ブックマーク 10 本。5 本のうち 2 本以上は興味の外の重要な記事にさせ、隠す話題に当たる記事は候補から外す。手がかりはまとめを作った時点のもので、後から設定を変えても作り直さない)、今日の深掘り(`deepDive`)、話題のまとめ(`stories`、一言要約とタグがそろってから専用の呼び出しで 4〜6 個作る。kind は同じ発表・出来事の event と、いくつもの記事が扱った流れの trend。1 話題 2〜8 本で、1 本の記事は 1 つの話題にだけ入れる。最初は 5 本選びと同じ呼び出しで「同じ発表・出来事」だけを頼んでいたが、133 本から 1〜2 個しか出なかった)、記事ごとの一言要約・なぜ大事か・タグ(`notes`)と、作ったときの記事の一覧(`keys`)。Gemini の呼び出しは、全記事の題名と冒頭を渡して 5 本と深掘りを選ばせる 1 回、タブごとに一言要約を書かせる 1 回ずつ、話題のまとめの 1 回。タグは「AI」「人工知能」のような広すぎる語を避けさせる。記事の id は `a1` のような短い番号にして渡し、知らない番号は捨てる。全体を見る呼び出しが失敗したら保存しない。作るのは Worker の cron(`homeContext.ts` の `runScheduledDigest`、記事のある直近の日)と、まとめの無い日のホームを開いたとき(`deps.background`)。作っている間は `_state/digest/<date>.lock`(token・開始時刻・失敗時刻の JSON)を置く。印は R2 の条件つき書き込み(`onlyIf: { etagDoesNotMatch: "*" }`、期限切れの印の置き換えは `etagMatches`)で取るので、同時に開いた複数のタブや cron が重ねて作ることはない。作っている最中の印は 3 分、失敗したときは印を消さずに失敗時刻を書き、15 分は作り直さない(開くたびに Gemini を呼び続けないため)。Gemini の 1 回の呼び出しは 25 秒で打ち切る。記事が増えたら(タブの再取得など)、全体の選び直しと、一言要約の無い記事のあるタブだけを作り直す。ホームは `#home-state` の `digest_status` が pending なら `GET /api/digest` を 6 秒ごとに確かめ、できたら読み直す。`GET /api/digest` は読むだけで、作り始めはしない。既読は D1 の reading_history(その日に開いた記事)から出し、カードを薄くして「5 本中 n 本」を数える。興味のある語と隠す話題は D1 の reader_preferences(migrations/0005、kind = interest / mute、大文字小文字を区別しない)に置き、`GET/POST/DELETE /api/preferences` で読み書きする。語はタグと完全一致するか、題名・一言要約に含まれれば当たりとする(英数字だけの語は単語として一致するときだけ。「AI」で「Maintain」に当たらないように。`preferences.ts` と `home.js` の `matchesWord` は同じ決まり)。既読や興味の読み込みに失敗しても、ホームは空として出す。隠す話題に当たる5 本と深掘りは出さず、進み具合も出ている記事だけで数える。興味のある記事はタブの中で先に、隠す話題の記事は `is-muted` で畳む。カードの目のボタンは先頭のタグを隠す話題に足す(取り消せる)。深掘りの「演習に進む」は `/read?...&panel=practice` で、詳細画面は演習パネルを開いて始める。取り組んだかどうかは ai_sessions の review / case_review の件数で出し、学習カレンダーにも同じカードを出す。まとめの呼び名は `DIGEST_PERIOD_LABEL`(今日。週 1 回の収集のころは今週)。Gemini の鍵が無いときは、従来どおり国内・海外・論文のそれぞれで記事のある最初のタブの先頭の記事を「まず読む」に出す。ホームの検索欄は、その日の全記事の題名・出典・タブ名をブラウザ内で絞り込む。`/read?tab=&date=&article=` は詳細画面で、`article` があればその記事を開く(スマホでは本文の表示から始める)。ホームを作る前の `/?tab=…` は `/read` へ 302 で送る。ハンバーガーメニューは `menu.ts` と `public/menu.js` を両画面で共有し、メイン、ブックマーク、履歴、ジャンル(`›` で開閉し、開閉は localStorage の `nook.genreOpen` に覚える)、用語辞書、設定を並べる。メニューの項目はすべて画面につながっている(最後に残っていた履歴は #73 で作った)。詳細画面でジャンルを押すと、読み直さずにタブを切り替える。ジャンルの先頭の「すべて」(#102)は `/read?tab=all` で、その日の全タブの記事を国内・海外・論文の順に 1 つの一覧にする(`content.ts` の `ALL_TAB` と `groupedAppNames`)。一覧の各行にはタブ名を付け、お気に入り・履歴・学び・チャット・演習・用語の登録は、記事ごとに持たせた `app_name`(`app.js` の `appOf`)のタブに対して行う。再取得のボタンはタブごとの操作なので「すべて」では出さない。記事を選ぶと URL の `article` も書き換え、読み直しても同じ記事が開く。
  - 読み込み中の表示(#55): ホームと詳細画面は `shell.ts` の `streamPage` で、`<head>` と「今日の記事を集めています」の表示(アイコンと動く帯)を先に送り、R2 の読み込みと記事の変換が済んでから本体を続けて送る。本体の先頭の `<style>` で表示を消すので JavaScript に頼らない。ReadableStream は highWaterMark 0 にし、外枠を送り出してから(setTimeout 0 で一度ランタイムに戻してから)本体を組み立てる。先に組み立てると記事の変換が CPU を占め、外枠も本体と同時にしか届かない。表示は 300ms 後にフェードインさせ、速いときはちらつかせない。本体の組み立てに失敗したら、200 を返した後なので、本体の代わりに理由と「もう一度読み込む」リンクを送る。日付の移動やリンクで別の画面へ移るときは、`body.is-leaving` で上端に細い帯を出す。学びパネルの用語と問題は、生成を待つ間できあがりと同じ形の灰色の枠(スケルトン、`aria-busy="true"`)を出し、チャットの回答待ちは点の動きで示す。`prefers-reduced-motion` のときは動きを止める。
  - 学習データ(#13)は D1 の `nook-study`(binding `DB`)に置く。R2 はファイル置き場で一覧・絞り込み・集計に向かないため、利用者が書き込むものだけを分けた。テーブルは `migrations/` の SQL で管理し、`favorites`(お気に入り、本文の写しを残す)、`notes`(メモ)、`terms`(用語辞書、語は大文字と小文字を区別しない)、`ai_sessions`(添削やケーススタディの記録)。記事は `(app, day, article_id)` で指す。vitest は `readD1Migrations` と `applyD1Migrations` で同じテーブルを作ってから動く。本番への適用は `wrangler d1 migrations apply nook-study --remote` を手元で実行する(自動デプロイのトークンに D1 の権限はない)。
  - お気に入り(#14): 詳細画面の星のボタンで `PUT /api/favorites/:app`(本文 `{date, article_id}`)、もう一度押すと `DELETE`。Worker は記事を R2 から読み直し、題名・出典・リンク・サムネイルと Markdown の写しを D1 の `favorites` に入れる(本文をクライアントから受け取らない)。PUT / DELETE も POST と同じく同一オリジンだけを受け付ける。詳細画面はその日の保存済み ID を `favorites` として state に入れ、ボタンは押した直後に表示を切り替え、失敗したら戻す。`/bookmarks` は保存した新しい順に最大 200 件を並べ、`/bookmarks/view` は D1 の写しから本文を描画するので、R2 の記事が 90 日で消えた後も読める。メニューの「ブックマーク」はこの画面へのリンクになった。
  - 用語辞書(#17、`/glossary`): `terms` に読み(索引用)・メモ・重要・理解状態(learning / understood)を足した(`migrations/0002`)。画面は全 N 語中 M 語を理解の進み具合、重要な用語をまとめた畳める枠、頭文字の索引(英字か数字で始まる語は「英数」、ほかは読みの 1 文字目で「あ」〜「わ」、漢字だけで読みのない語は「他」)、検索、並べ替え(新しい順・名前順・重要度順・未理解を先に)、リストと単語カード(押すと裏返って説明を出す)の切り替え。API は `POST /api/terms`(同じ語は大文字と小文字を区別せず 1 つにまとめ、説明と出典は最初のものを残す)、`PATCH` / `DELETE /api/terms/:id`、`POST /api/terms/draft`(Gemini に読みと説明を下書きさせ、R2 の `_state/glossary_drafts/` に残して同じ語では呼ばない)。学びパネルの用語カードの「＋ 辞書に追加」は、記事を出典として登録する。
  - 記事中の語の登録(#16、`public/selection.js`): 詳細画面の本文で 80 字以内の文字を選ぶと、「辞書に登録」「⭐ 重要」「メモ」の小さなボタンが出る(PC は選択の上、スマホは標準の選択メニューと重ならないよう画面の下)。押すと登録の画面(`<dialog>`)が開き、説明は `/api/terms/draft` の AI の下書きで埋まる。「⭐ 重要」は重要の印を付けた状態で、「メモ」はメモ欄から入力を始める。登録すると、今の記事(app.js の `window.nookReader.currentArticle()`)を出典として `POST /api/terms` に送る。
  - 演習パネル(#19): 学びとチャットの上にもう 1 つの丸いボタン(鉛筆)を置き、3 つのパネルは同時に 1 つだけ開く。中身は `public/practice.js` が受け持ち、app.js の `window.nookReader.currentArticle()` と `nook:panels-render` の合図で記事の切り替えを知る。「自分の言葉でまとめる」は 20〜3000 字の要約を `POST /api/practice/:app`(kind = review)に送る。Worker は記事を R2 から読み、Gemini の JSON 出力で「正しく理解できている点」「ずれている点」「さらに深める補足」を返させ、入力と出力を D1 の `ai_sessions` に残す。`GET /api/practice/:app?date=&article_id=` はその記事のこれまでのやり取り。実務ケーススタディ(#20)は同じ API の kind = case_question で、記事から状況・問い・ヒント 2〜3 個を作らせ、R2 の `_state/study/<app>/<date>/<article_id>-case.json` に残す(同じ記事では同じ問題、「別の問題にする」で `fresh: true` のときだけ作り直す)。kind = case_review は保存した問題に対して回答をレビューし(問題文はクライアントから受け取らない)、良い判断・見落としやすいリスク・模範解答例を返して `ai_sessions` に kind = case で残す。
  - 学習カレンダー(#21、`/calendar?month=YYYY-MM&day=YYYY-MM-DD`): `ai_sessions` の添削(review)とケーススタディ(case)を、`created_at` を日本時間に直した日付で数える(SQL の別名は記事の日付の列 `day` と取り違えないよう `jst_day`)。連続日数は今日か昨日から途切れずに続いている日数で、今日まだ相談していなくても切らない。日付を押すと、その日のやり取りを記事の題名つきで出す。題名は R2 の記事から引くので、保存期間を過ぎた記事は「表示できません」とし、学習画面へのリンクも出さない。メニューの用語辞書の上に「学習カレンダー」を置いた。
  - ボタンの見た目(#75): ボタンは基本的にアイコンだけにし、`aria-label` と `title` に操作名を入れる(`icons.ts` の `iconButtonAttributes`)。画面の JavaScript が作るボタンのアイコンは、シェルの先頭に 1 度だけ埋め込んだ `<symbol id="icon-…">`(`iconSprite`)を `<use>` で参照するので、図柄の定義は `icons.ts` だけにある。行き先や結果がアイコンでは伝わりにくいもの(「この記事で学ぶ」「今日」「単語カード」「すべて消す」、フォームの保存や送信など)は文字のまま残す。
  - 閲覧履歴(#73、`/history`): 詳細画面で表示する記事が変わるたびに、`public/app.js` が `POST /api/history/{tab}` に `{article_id, date}` を送る(保存ボタンなどで描き直しただけでは送らない)。Worker は題名・出典・サムネイルを R2 の記事から読み、D1 の `reading_history`(`migrations/0004`)に 1 記事 1 行で残す。開き直すと `last_viewed_at` と `view_count` だけを更新する。記録のたびに、開いてから 90 日を過ぎた行を消す。画面は最後に開いた新しい順の 300 件を、開いた日(日本時間)ごとに「今日」「昨日」「日付」の見出しで分ける。消すのは `DELETE /api/history/{tab}`(1 件)と `DELETE /api/history`(すべて)。「続きから読む」は今までどおり localStorage の `nook.lastRead` を使う。
  - アーカイブ(#15、`/archive`): 90 日分の Markdown を毎回 R2 から読むと重いため、D1 の `archive_articles` に題名・出典・要約の冒頭・本文の文字・タグを写して検索する(`migrations/0003`)。タグは題名と要約から、英字の語(小文字は 3 文字以上、大文字の略語は 2 文字から)、3 文字以上のカタカナ、2 文字以上の漢字の並びを数え、止め語を除いた上位 8 語。索引は Worker の cron(07:40 と 10:40 JST、`wrangler.jsonc` の triggers)と、アーカイブを開いたときの裏の処理(`ctx.waitUntil`)で入れる。毎回、今日と昨日を確かめ、まだ入れていない過去の日を 6 日ずつ埋める。`archive_days` に Markdown の保存時刻を残し、変わっていないタブは入れ直さない。絞り込みは語(題名・要約・本文の LIKE、`%` と `_` はエスケープ)、タブ、年月、タグ、新しい順と古い順で、20 件ずつページを送る。タグの一覧は絞り込んだ結果の新しい方から 1500 件で数える。カードとリストの切り替えは `public/archive.js` が localStorage に覚える。
  - サムネイル(#42): collector は記事ごとに画像を 1 つ選び、Markdown の「View」リンクの次の行に `![thumbnail](URL)` と書く(`nook/services/thumbnail.py`)。選び方は、国内・News・Feeds が記事ページの og:image / twitter:image、なければ RSS の media:thumbnail・media:content・enclosure・説明文の最初の画像。HN はリンク先の og:image(本文を取るときに同じページから読むので、リクエストは増えない)。GitHub は `opengraph.githubassets.com` の紹介画像、Reddit は画像の投稿ならその画像、ほかは投稿のサムネイル。Papers と arXiv は HTML 版の最初の図。Worker はこの行を本文から外し(`extractThumbnail`)、記事一覧の行、本文の上、ホームのカードに出す。画像は元サイトから直接読み込み、R2 には保存しない。`<img>` は http / https だけを許し、`loading="lazy"`・`referrerpolicy="no-referrer"`・固定の大きさにする。読み込めなかった画像は `menu.js` が枠ごと隠す。
  - チャットの材料(#34): collector は要約のために読んだ元記事の本文(Reddit は投稿と上位コメント、GitHub は README、論文はアブストラクトと HTML 版の本文)を、R2 の `_state/_sources/<URL の SHA-256 の先頭 32 桁>.txt` に最大 2 万字残す(`CollectorStorage.write_source_text`)。チャットは記事と質問のリンク(最大 5 件)について、まずこの本文を読み、なければ Worker から取りに行く。Reddit や TechCrunch のように Workers からは 403 になるサイトでも、Actions で読めた本文を使える。記事そのもの(「View」リンクの先)は 6000 字、ほかのリンクは 1000 字まで渡す。どちらでも読めなかったリンクはプロンプトに並べ、本文を読めていないことを回答の冒頭で断らせる。
  - 詳細画面は Design キャンバスの A+B 案(#6)。ヘッダーにハンバーガーメニュー、日付(`type="date"`、今日より先は選べない)、その日の記事の絞り込み。下は閉じられる記事一覧(1 記事 1 行、出典名と題名)と、1 本ずつ表示する本文。右下の丸いボタンで「今日の学び」パネルを開く。パネルは上から、記事に出てきた言葉(用語 3〜5 個と解説)、理解度チェック(4 択 3 問)、入門の解説の順(#40)。AI チャットはその上の別の丸いボタンで開く専用のパネルで、2 つのパネルは同時には開かない(#45)。チャットの回答は Worker が Markdown を HTML にし、記事本文と同じサニタイザを通して `html` として返す。解説(#18)は「入門」と「深掘り」の切り替えで、押したモードだけを `POST /api/study/:app`(kind = intro / deep)で作る。入門は 3 行まとめ・身近な例え・前提になる用語・なぜ大切か、深掘りは技術的な仕組み・実務での良い例と悪い例(コード)・注意点の見出しで、Gemini に Markdown で書かせ、Worker がチャットと同じサニタイザで HTML にして保存する。以前の「入門の解説を読む」(チャットに質問を送る形)はこれに置き換えた。用語と問題は `POST /api/study/:app`(kind = terms / quiz)が Gemini の JSON 出力(responseSchema)で作り、`study.ts` で形を検証してから R2 の `_state/study/<app>/<date>/<article_id>-<kind>.json` に保存する。問題は、AI に「正しい選択肢」と「誤りの選択肢 3 つ」を分けて書かせ、正解の位置は Worker が問題文から決めて並べる(#82)。位置まで AI に答えさせていたころは、解説と正解の番号が食い違うことがあった。この変更で問題の保存先は `<article_id>-quiz-v2.json` に変え、古い問題は使わない。幅 760px 以下では一覧と本文を `body[data-view]` で切り替え、学びパネルとチャットは下から出すシートにする(#28)。スマホのヘッダーは 2 段(メニュー・ロゴとタブ名・日付・設定 / 絞り込み)で上に固定し、日付は前後の矢印を出さずカレンダーから選ぶ。AI チャットのシートは、やり取りが無いあいだは中身の高さで開き、質問を送ると 62% の高さに広がる(#100、`.chat-panel.is-empty`)。送信ボタンは入力欄の右に並べる。シートはつまみで上下に動かせるほか、中身をスクロールしきってからさらに引いた分だけ動く。上に引くと全画面、下に引いて元の高さの 4 割を切ると閉じ、開いている間は裏の画面をスクロールさせない。記事一覧と学びパネルの開閉は localStorage に覚え、開いているタブ・日付・記事は URL の `tab` / `date` / `article` に入れる。
  - 設定画面(`/settings`、#7)は収集のオンとオフ、TechNews 系(tech_news / jp_tech_news / arxiv_news)のフィード・キーワード・1 フィードあたりの上限を編集する。画面(#92)は、上に各セクションへの目次(スクロールしても上に残る)、収集対象は国内・海外・論文ごとに分けて「n 中 m を収集」を出す。フィードは `<ul id="feed-list">` に 1 行ずつ、表示名・ホスト名・キーワードの先頭 3 つ(残りは +n)を出し、押した 1 行だけを開いて表示名・URL・キーワード・削除を編集する(`settings.js` の `openFeed`)。タブの切り替えはフィード数つきのセグメント、絞り込み欄は表示名・URL・キーワードの部分一致で、開いている行は絞り込みで消さない。フィードの追加フォームは「＋ フィードを追加」で開き、足したフィードは開いた状態で出す。保存先は R2 の `_state/_settings/settings.json` で、初期値と違う部分だけを書く。`POST /api/settings` は同一オリジンだけを受け付け、`settings.ts` の `validateSettings` で URL(http / https)、文字数、件数、重複を検証する。
  - collector 側は `nook/services/collector_settings.py` が同じ JSON を読む。`run_collectors` は起動時に TOML から作った初期値を `_state/_settings/defaults.json` に書き、設定画面はそれを表示の元にする。予定実行(`NOOK_COLLECTOR_SETTINGS=apply`)では止めた collector を外し、collector を指定した手動実行(`publish`)ではそのまま動かす。R2 の 90 日の自動削除で消えないよう、収集のたびに settings.json を書き直す。設定が壊れていたら警告を出して TOML の値で収集を続ける。
  - 出典名と元記事の URL は、collector が記事に入れる `[View on <フィード名>](URL)` などのリンクから `render.ts` の `extractSourceLink` が取り出す。
  - chat は Gemini generateContent を `google_search` tool 付きで呼ぶ。retry は GitHub の workflow_dispatch を `collectors=<service>` で呼ぶ。
  - Worker は全リクエストで Cloudflare Access の JWT(`Cf-Access-Jwt-Assertion`)を検証し、`ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` が未設定なら拒否する。

- AWS:
  - `nook/deploy/aws/stack.py` が Lambda 群、viewer Function URL、日次 EventBridge を定義する。
  - `nook/deploy/aws/cli.py` は repo root の `.env` と process env を merge し、その env で Secrets Manager secret bootstrap と CDK 実行を行う。
  - collector handler は `nook/deploy/aws/handlers/` の薄い wrapper で、core logic は `nook/services/` に置く。
  - Lambda environment には `BUCKET_NAME`、`LLM_MODEL`、`NOOK_RUNTIME_MODE`、`NOOK_STORAGE_BACKEND`、`NOOK_AWS_SECRET_ID` を渡す。runtime credential は Secrets Manager から読む。
  - Markdown と補助 state は S3 に保存する。
- Local:
  - `nook/deploy/local/cli.py` が service 登録、削除、viewer 起動、collector 単発起動を担当する。
  - Ubuntu は `~/.config/systemd/user/`、macOS は `~/Library/LaunchAgents/` に manifest を生成し、manifest には absolute `uv` path を埋め込む。
  - systemd collector unit は `TimeoutStartSec=15min` を持つ。
  - Markdown は `NOOK_DATA_DIR` 配下、未指定なら `~/.local/share/my-nook/data` に保存する。

## モジュール構成

- `app.py`
  - CDK 用の最小 entrypoint。`nook.deploy.aws.app` を呼ぶ。
- `nook/services/catalog.py`
  - 全サービス名、種別、日次スケジュールを定義する。
- `nook/services/storage.py`
  - `S3StorageBackend` と `FilesystemStorageBackend` を持ち、viewer retry 用に Markdown の更新時刻も返す。
- `nook/services/collector_storage.py`
  - collector から daily markdown / state を service 名付きで扱う thin helper。
- `nook/services/config.py`
  - repo root から `configs/<service>/...` を解決し、TOML を読む helper。
- `nook/services/runtime.py`
  - runtime mode、repo root、viewer listen address、job invoker を解決する。
- `nook/services/runtime_secrets.py`
  - local env と AWS Secrets Manager から runtime credential を解決する。fixed app secret に加えて `*_API_KEY` を runtime secret として扱い、AWS runtime では process env へ注入する。
- `nook/services/llm_client.py`
  - PydanticAI client の thin wrapper。必須 env `LLM_MODEL` を既定モデルとして解決し、transient な network timeout / connection error と retryable HTTP status を retry する。
  - `google-gla` / `google-vertex` では thread / Lambda runtime での event loop conflict を避けるため、呼び出しごとに dedicated `httpx.AsyncClient` と concrete Google model を組み立て、実行後に close する。
  - 既に running event loop がある call site では `Agent.run_sync()` を直接叩かず、worker thread へ退避して同期 API を維持する。
  - text output、structured output、viewer chat 用 prompt を共通化する。viewer chat search は provider が対応している場合のみ built-in `WebSearchTool` を使う。
- `nook/services/llm_response_cache.py`
  - `NOOK_LLM_RESPONSE_CACHE=enabled` のとき、`generate_content` / `generate_structured_content` の応答を「モデル名・種別・入力・指示・生成設定」の SHA-256 をキーに `_state/llm_cache/<hash>.json` へ保存し、同じ入力の 2 回目以降は LLM を呼ばずに返す。LLM が返した結果だけを保存し、例外は保存しない。viewer のチャット(`chat_with_search`)は対象外。
- `nook/services/viewer/app.py`
  - storage / job invoker 注入型の FastAPI app factory を提供し、初期表示用の server-render context も template へ渡す。chat request では `app_name + date + article_id` から対象 article instance を再解決する。
- `nook/services/viewer/content.py`
  - viewer の対象 service 一覧、初期表示用 tab / article list / TOC の組み立て、Markdown 読み出し、article 解決、retry 実行を担当する。Markdown API payload に `articles` と `updated_at` を含め、`previous_updated_at` が一致する stale record は 404 にする。retry payload には `started_at` を含める。
- `nook/services/viewer/chat.py`
  - link 抽出、追加コンテキスト収集、chat prompt 構築を担当する。
- `nook/services/viewer/fetch.py`
  - 外部 URL の本文抽出を担当する。
- `nook/services/viewer/weather.py`
  - viewer の天気表示用データを取得する。
- `nook/services/viewer/static/`
  - viewer の CSS / JavaScript asset を置く。
- `nook/services/<collector>/service.py`
  - collector の core logic を持つ package。Lambda handler は置かず、設定は `configs/` から読む。
  - `paper_summarizer` は論文本文が大きいため、他 collector より長い LLM request timeout を使う。
  - `paper_summarizer` は Hugging Face papers API を収集の期間の各日分(毎日の収集では昨日 1 日)読み、`upvotes` で降順に並べ、既読 ID(期間の 2 倍、最低 7 日さかのぼる)を除いた上位 `NOOK_MAX_ARTICLES_PER_TAB` 本を処理する。
  - Gemini の費用(#87): `nook/services/llm_budget.py` が、要約 1 回ごとの入力と出力のトークン数(pydantic-ai の `result.usage()`。Gemini の出力には thinking のトークンも含まれる)を collector ごとに足し、単価(`NOOK_LLM_PRICE_INPUT_PER_M` / `NOOK_LLM_PRICE_OUTPUT_PER_M`)から費用を見積もる。`LlmClient` は要約を呼ぶ前(キャッシュに無いときだけ)に `ensure_within_budget` で 1 回の収集の上限(`NOOK_RUN_BUDGET_USD`、collect.yml で 0.08 ドル)を確かめ、使い切っていたら `LlmBudgetExceeded` を出してその記事を飛ばす。collector ごとの範囲は `run_collectors` が `collector_scope` で付ける(contextvars なので `bounded_map` のスレッドにも引き継がれる)。実行の最後に `llm_usage` のログ(collector ごとの回数・トークン・ドル・円)を出し、Discord の通知に「要約 n 回・費用の見込み 約 m 円(上限 x 円)」と、上限で要約しなかった記事があればその旨を添える。論文の本文は先頭 3 万字までにした(以前は全文を渡していた。論文の全文は長いと 10 万字を超える)。
  - 収集日(#96): 手動実行(collect.yml の workflow_dispatch)では `date`(YYYY-MM-DD)を指定でき、環境変数 `NOOK_COLLECT_DATE` で collector に渡す。`collect_window.collect_date` がこの日を「今日」として返し、保存する Markdown の日付、論文の既読 ID の日付、期間の起点(その日の同じ時刻から 7 日)、通知の日付に使う。予定のタブが 1 つだけ失敗したとき、同じ週の分として作り直すためのもの。未来と 14 日より前は受け付けない。Markdown が増えると viewer の週のまとめは、足りないタブの一言要約と 5 本・話題を作り直す。
  - 既定でオフの collector(#94): `collector_settings.py` の `DISABLED_BY_DEFAULT`(いまは reddit_explorer)は、設定画面で明示的にオン(`enabled: true`)にしない限り予定実行(apply)で動かさない。設定が保存されていないときも同じ。`defaults.json` の `disabled_by_default` で設定画面にも伝え、画面は既定と違うものだけを保存する。手動実行(publish)と再取得は指定どおり動かす。Reddit は API がネットワーク単位で止められ(#77)、RSS も 2026-11-13 で終わったため。
  - `github_trending` は載せたリポジトリを `repos-<収集日>.txt` に記録し、次の日からは期間の 2 倍(最低 7 日)さかのぼった記録にあるものを飛ばして、ランキングの次のもので埋める(#111)。Trending に数日残るリポジトリが毎日載らないようにするため。同じ収集日の記録は除外に使わないので、その日を作り直しても同じものが選べる。記録が読めなくても収集は続ける。
  - `reddit_explorer` は設定された subreddit 群から期間内の top の post を集約し、`upvotes` 降順の上位 `NOOK_MAX_ARTICLES_PER_TAB` 本を markdown 化する。
  - `tech_news` 系(tech_news / jp_tech_news)は記事ページの本文と RSS の本文(content か summary)を比べ、長い方を要約に使う。記事ページが Bot 確認のページを返すサイト(36Kr など、#9)でも、RSS に全文があれば要約できる。
- `nook/services/jp_tech_news/service.py`
  - `TechNews` の `SERVICE_NAME` だけを `jp_tech_news` に変えた subclass。設定は `configs/jp_tech_news/feed.toml` から読み、viewer の「国内」タブに出る。
- `nook/services/arxiv_news/service.py`
  - `TechNews` の subclass。`configs/arxiv_news/feed.toml` の arXiv RSS(cs.CL / cs.LG / cs.AI)をキーワードで絞り、`arxiv_announce_type` が `new` / `cross` の論文だけを要約する。abs ページのアブストラクトは `<blockquote>` にあり汎用の本文抽出では拾えないため、RSS の `Abstract:` 以降と、HTML 版(`https://arxiv.org/html/<id>`)の本文をこの順につないで LLM に渡す(上限 25,000 字)。HTML 版が無い論文はアブストラクトだけで要約する。本文の抽出は `nook/services/arxiv_html.py` にあり、paper_summarizer と共通。`paper_summarizer` が直近 7 日に保存した `arxiv_ids-<date>.txt` の論文は処理済みとして扱い、Papers タブと重複させない。
- `nook/services/paper_summarizer/summary_schema.py`
  - structured output の `title_ja`(論文タイトルの日本語訳)を見出しの次の段落に「（訳）」として併記する。空か原題と同じなら出さない。
- `nook/services/registry.py`
  - service 名から collector runner / class を解決する。
- `nook/deploy/aws/handlers/`
  - Lambda handler 群。EventBridge / Lambda invoke を受けて core service を呼ぶ唯一の entrypoint。
- `nook/deploy/aws/runtime_config.py`
  - AWS stack config、runtime environment、requirements path、bundle に含める source dir を定義する。
  - `paper_summarizer` は 2048 MB、それ以外の LLM-heavy collector (`product_hunt`, `hacker_news`, `github_trending`, `reddit_explorer`, `tech_feed`, `google_alerts`, `tech_news`) と `viewer` は 512 MB を使う。
- `nook/deploy/aws/secret_bootstrap.py`
  - deploy 前の Secrets Manager upsert を担当する。
- `nook/deploy/aws/requirements/`
  - Lambda runtime dependency manifest 群を置く。
- `nook/deploy/local/manifests.py`
  - systemd unit / timer と launchd plist を生成する。`NOOK_UV_EXECUTABLE` と collector timeout を manifest に反映する。
- `Makefile`
  - AWS 系ターゲットの前に `cdk.out` を掃除し、stale asset が残らないようにする。

## データフロー

### AWS

1. `make cdk-deploy` は repo root の `.env` と process env を merge した credential を Secrets Manager secret へ upsert してから CDK deploy を実行する。
2. EventBridge が collector Lambda を日次で起動する。
3. collector handler が `nook/services/registry.py` 経由で core service を実行する。
4. collector / viewer は runtime で Secrets Manager から credential を取得し、`StorageBackend` 越しに S3 へ Markdown / state を読み書きしながら外部 API / RSS / LLM を使う。
   collector config の TOML は bundle された `configs/` から読む。
5. viewer Lambda は S3 から Markdown を読み、Function URL 経由で UI と chat API を提供する。
6. viewer の retry API は collector Lambda を非同期 invoke する。

### Local

1. `local-register` が viewer 常駐 service と collector scheduled service を user 領域に登録する。
2. collector service は `uv run python -m nook.deploy.local.cli run-job <service>` を実行する。手動発火は `make local-trigger SERVICE=<service>` を使う。
3. local CLI は filesystem backend を選び、collector / viewer は同じ `StorageBackend` abstraction で local filesystem を直接読み書きする。viewer からの retry は manifest が埋め込んだ `NOOK_UV_EXECUTABLE` か repo `.venv/bin/uv` を使って collector command を組み立てる。
   collector config の TOML は repo root の `configs/` から読む。
4. viewer service は filesystem backend から Markdown を読み、retry API では local subprocess で collector を再起動する。

## Viewer 構成

- template は `nook/services/viewer/templates/index.html` で nav / 初期本文 / TOC まで server-side render する。これにより `viewer.js` が走らないブラウザでも最低限の閲覧は成立する。
- active service を開くと、その service の article section を `---` 区切りで分解して縦積み表示する。各 article section には独立した chat log / form を持つ。`---` だけの行は区切りとしか読めないので、collector は保存の前に各記事の本文から `---` だけの行を除く(`collector_storage.py` の `drop_horizontal_rules`、#107)。LLM が要約の節の間に水平線を入れても、1 本の記事が分かれない。
- 画面 state は server から JSON でも渡し、`nook/services/viewer/static/viewer.js` が hydrate 後の tab 切り替え、retry polling、article 単位 chat、weather refresh を担当する。
- article 本文と TOC 用 heading は backend で HTML / anchor まで確定させ、browser 側はその server-render 済み payload をそのまま使う。TOC は active service 内の全 article heading をフラットに列挙する。retry polling は Markdown の存在ではなく `updated_at` の変化を見て完了判定し、backend は `previous_updated_at` と一致する stale record を返さない。
- article chat は client が `article_id` と `date` を送り、backend が storage から該当 article markdown を再抽出して prompt を組む。`article_id` は article content fingerprint を種にした per-instance ID で、service/date ごとの state へ `canonical_markdown` とともに保存し、reload / retry 後も既存 article instance の ID を可能な限り維持する。
- backend は app, content, chat, fetch, weather に責務分割し、unit test で個別検証できる構造にしている。

## 設定 / データモデル

- runtime env:
  - `LLM_MODEL`: 必須の provider/model string
  - `NOOK_RUNTIME_MODE`: `aws` または `local`
  - `NOOK_REPO_ROOT`: config path と local runtime path 解決の基準 repo root
  - `NOOK_STORAGE_BACKEND`: `s3` または `filesystem`
  - `NOOK_DATA_DIR`: local storage root
  - `NOOK_LOCAL_HOST`, `NOOK_LOCAL_PORT`: local viewer bind 設定
  - `NOOK_UV_EXECUTABLE`: local viewer が retry 用 collector command を組み立てるときの absolute `uv` path
- `NOOK_AWS_SECRET_ID`: AWS runtime が参照する Secrets Manager secret name / ARN
- local / deploy bootstrap 用 env:
  - `LLM_MODEL` (required)
  - `*_API_KEY` (`OPENAI_API_KEY`, `GOOGLE_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY` など)
  - `REDDIT_CLIENT_ID`
  - `REDDIT_CLIENT_SECRET`
  - `REDDIT_USER_AGENT`
  - `PRODUCT_HUNT_API_KEY`
  - `PRODUCT_HUNT_DEVELOPER_TOKEN`
- AWS secret JSON keys:
  - `*_API_KEY`
  - `REDDIT_CLIENT_ID`
  - `REDDIT_CLIENT_SECRET`
  - `REDDIT_USER_AGENT`
  - `PRODUCT_HUNT_API_KEY`
  - `PRODUCT_HUNT_DEVELOPER_TOKEN`
- local storage layout:
  - Markdown: `<data_dir>/<service>/<YYYY-MM-DD>.md`
  - 補助 state: `<data_dir>/_state/<service>/<key>`
- collector config layout:
  - `configs/tech_feed/feed.toml`
  - `configs/tech_news/feed.toml`
  - `configs/google_alerts/google_alerts.toml`
  - `configs/github_trending/languages.toml`
  - `configs/reddit_explorer/subreddits.toml`
- viewer markdown payload:
  - `markdown`
  - `articles[]`
  - `articles[].article_id`
  - `articles[].title`
  - `articles[].html`
  - `articles[].headings[]`
  - `articles[].headings[].text`
  - `articles[].headings[].anchor`
  - `articles[].headings[].level`
  - `updated_at`
- viewer chat payload:
  - `article_id`
  - `date`
  - `chat_history`
  - `message`
- viewer retry payload:
  - `message`
  - `started_at`
- paper_summarizer state key:
  - `arxiv_ids-<YYYY-MM-DD>.txt`
- github_trending state key:
  - `repos-<YYYY-MM-DD>.txt`(載せたリポジトリ名を 1 行ずつ)

## 開発フロー設計

1. `uv sync --dev` でルート環境を構築する。
2. 中規模以上の変更では `specs/TEMPLATE.md` をコピーして技術仕様書を作る。
3. `tests/unit/` に失敗テストを先に追加し、最小実装で通す。
4. `make post-change` で `ruff format` / `ruff check` / `pytest` を実行する。
5. AWS 変更は `make cdk-synth`, `make cdk-diff`, `make cdk-deploy` で検証する。これらのターゲットは実行前に `cdk.out` を削除する。
6. local service 変更は `make local-register`, `make local-unregister`, `make local-viewer`, `make local-trigger SERVICE=<service>` で確認する。
