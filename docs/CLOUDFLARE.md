# Cloudflare 版の構成と導入手順

AWS を使わずに、GitHub Actions と Cloudflare の無料枠で nook を動かす構成です。

## 構成

```text
GitHub Actions(毎朝 06:17 JST の cron / 手動実行)
  └─ Python の collector を実行
       └─ Markdown と state を R2(S3 互換 API)へ保存

Cloudflare Worker「nook-viewer」(*.workers.dev、Cloudflare Access で保護)
  ├─ R2 を読んで画面を返す(app.js / app.css は nook/deploy/cloudflare/viewer/public/)
  ├─ /chat/{app}  : Gemini API を Google 検索付きで呼ぶ
  └─ /retry/{app} : GitHub Actions の workflow_dispatch で collector を 1 件だけ再実行
```

- collector は Python のまま動かします。保存先だけ環境変数で R2 に向けます。
- viewer は `nook/deploy/cloudflare/viewer/` の TypeScript です。API の形は Python 版と同じです。
- Cloudflare 版の viewer は天気を表示しません。
- R2 のキーの形式は S3 版と同じです(`<service>/<YYYY-MM-DD>.md`、`_state/<service>/<key>`)。日付は日本時間で決めます。

## 必要なもの

- Cloudflare アカウント(Workers Free で足ります。R2 の有効化には支払い方法の登録が必要ですが、無料枠内なら請求は発生しません)
- Zero Trust(Cloudflare Access)の組織。無料プランで使えます
- GitHub アカウントと `gh` CLI
- Node.js 22 以上と `uv`
- Gemini API キー、Reddit API の認証情報、Product Hunt の API Key と Developer Token

## 1. R2 のバケットと API トークンを作る

1. Cloudflare ダッシュボードの「R2 Object Storage」で R2 を有効にします。
2. バケットを作ります。

   ```bash
   cd nook/deploy/cloudflare/viewer
   npm ci
   npx wrangler r2 bucket create nook-data
   ```

3. R2 の S3 互換 API の鍵を用意します。方法は 2 通りあります。
   - ダッシュボードの「R2 > Manage API tokens」で、`nook-data` だけに「Object Read & Write」を許可したトークンを作り、表示された Access Key ID と Secret Access Key を使う。
   - 「Workers R2 Storage: Edit」を持つ Cloudflare API トークンから作る。Access Key ID はトークンの ID(`GET /user/tokens/verify` の `result.id`)、Secret Access Key はトークン文字列の SHA-256(16 進)になる。この構成の初回導入ではこちらを使った。

   エンドポイントは `https://<アカウントID>.r2.cloudflarestorage.com` です。

## 2. GitHub に Secrets と Variables を登録する

collector を動かすリポジトリで、次を登録します。

```bash
gh secret set GOOGLE_API_KEY
gh secret set REDDIT_CLIENT_ID
gh secret set REDDIT_CLIENT_SECRET
gh secret set REDDIT_USER_AGENT
gh secret set PRODUCT_HUNT_API_KEY
gh secret set PRODUCT_HUNT_DEVELOPER_TOKEN
gh secret set R2_ACCESS_KEY_ID
gh secret set R2_SECRET_ACCESS_KEY
gh secret set R2_ENDPOINT_URL

gh variable set R2_BUCKET --body nook-data
gh variable set LLM_MODEL --body google-gla:gemini-flash-lite-latest
gh variable set NOOK_ENABLED_COLLECTORS \
  --body hacker_news,paper_summarizer,arxiv_news,reddit_explorer,tech_feed,github_trending,tech_news,jp_tech_news
```

`NOOK_ENABLED_COLLECTORS` は毎朝の cron で実行する collector です。ここに入れた collector のうち、画面の設定画面で止めたものは予定実行で動きません。

- `product_hunt` は認証情報を登録してから追加します。
- `google_alerts` は `configs/google_alerts/google_alerts.toml` に自分の RSS URL を書いてから追加します。

## 3. viewer をデプロイする

1. `wrangler.jsonc` の `GITHUB_REPOSITORY` を `<GitHub ユーザー名>/<リポジトリ名>` に書き換えます。
2. secrets を登録します。`GITHUB_TOKEN` は、対象リポジトリだけに「Actions: Read and write」を許可した fine-grained personal access token です。

3. 学習データ(お気に入り・メモ・用語辞書)用の D1 を作り、表示された `database_id` を `wrangler.jsonc` の `d1_databases` に書きます。テーブルは `migrations/` の SQL で作ります。

   ```bash
   npx wrangler d1 create nook-study
   npx wrangler d1 migrations apply nook-study --remote
   ```

   ```bash
   npx wrangler secret put GOOGLE_API_KEY
   npx wrangler secret put GITHUB_TOKEN
   npm run deploy
   ```

この時点では `ACCESS_TEAM_DOMAIN` と `ACCESS_AUD` が空なので、Worker はすべてのリクエストを 403 で拒否します。手順 4 で設定します。

## 4. Cloudflare Access で保護する

1. ダッシュボードの「Workers & Pages > nook-viewer > Settings > Domains & Routes」で、`workers.dev` の行にある「Enable Cloudflare Access」を選びます。「Access: Apps and Policies: Edit」を持つ API トークンがあれば、`POST /accounts/<アカウントID>/access/apps` で `type: self_hosted`、`domain: nook-viewer.<サブドメイン>.workers.dev` のアプリを作っても同じです。
2. 作られた Access アプリケーションのポリシーで、許可するメールアドレスを自分だけにします。
3. Access アプリケーションの画面で、Application Audience(AUD)タグとチーム名(`<チーム名>.cloudflareaccess.com`)を確認します。
4. `wrangler.jsonc` の `ACCESS_TEAM_DOMAIN` にチーム名、`ACCESS_AUD` に AUD を書き、もう一度 `npm run deploy` します。

Worker は Access が付ける `Cf-Access-Jwt-Assertion` の署名・発行元・AUD を確かめます。Access を外したり設定を間違えたりした場合も、Worker 側で 403 になります。

## 5. 動作を確かめる

```bash
gh workflow run collect.yml -f collectors=jp_tech_news
# 予定実行で失敗したタブを、その週の分として作り直す(収集日は 14 日前まで、#96)
gh workflow run collect.yml -f collectors=paper_summarizer -f date=2026-11-30
gh run watch
```

終わったら viewer の URL を開き、「国内」タブに記事が出ることを確かめます。

## 6. 自動デプロイを有効にする

`.github/workflows/deploy-viewer.yml` は、viewer に関わる変更が main に入ったときに CI(ruff、pytest、tsc、vitest)を通してから `wrangler deploy` を実行します。Actions の画面か `gh workflow run deploy-viewer.yml` で手動でも動かせます。使う前に次の 2 つを登録します。

1. Cloudflare のダッシュボードで「プロファイル > API トークン > カスタムトークンを作成する」を選び、権限を「アカウント / Workers スクリプト / 編集」と「アカウント / アカウント設定 / 読み取り」にし、アカウントリソースを自分のアカウントに絞ってトークンを作ります。
2. GitHub に登録します。

   ```bash
   gh secret set CLOUDFLARE_API_TOKEN       # 1 で作ったトークンを貼り付ける
   gh variable set CLOUDFLARE_ACCOUNT_ID    # wrangler whoami で出るアカウント ID
   ```

`GOOGLE_API_KEY` と `GITHUB_TOKEN` は Cloudflare 側の secret なので、自動デプロイでは上書きしません。D1 のテーブルを変える(`migrations/` に SQL を足す)ときは、デプロイの前に手元で `npx wrangler d1 migrations apply nook-study --remote` を実行します。自動デプロイのトークンには D1 の権限を付けていません。トークンが未登録のままだと、デプロイのジョブは「CLOUDFLARE_API_TOKEN が必要」というエラーで止まります。

## 7. 収集の結果を Discord に通知する(任意)

予定実行の収集が終わると、タブごとの件数、注目の記事(各タブの先頭)、失敗した collector を Discord に送れます(#22)。画面の再取得のボタンなどの手動実行は、失敗したときだけ送ります。依存のインストールなど collector より前で落ちたときも、失敗したことだけを送ります。

1. Discord で通知を受けるチャンネルの「チャンネルの編集 > 連携サービス > ウェブフック」から新しいウェブフックを作り、URL をコピーします。
2. GitHub に登録します。URL はチャンネルに書き込める鍵なので、Secrets に入れます。

   ```bash
   gh secret set DISCORD_WEBHOOK_URL             # 1 の URL を貼り付ける
   gh variable set NOOK_VIEWER_URL --body "https://<viewer の URL>"   # 通知に載せる画面のリンク(任意)
   ```

登録しなければ通知は送りません。通知に失敗しても収集の結果は変わりません。GitHub は公開リポジトリに 60 日間コミットが無いと cron を止めるので、通知が来なくなったら Actions 画面で再び有効にしてください。

## ローカルでの確認

```bash
# collector のテスト
make post-change

# viewer のテスト(Workers のランタイム上で動く)
cd nook/deploy/cloudflare/viewer
npm test
npm run typecheck
```

`wrangler dev` で viewer を動かすときは、`.dev.vars` に `ACCESS_DISABLED=true` を書きます。この設定が効くのは localhost へのアクセスだけです。

## 費用と上限

- GitHub Actions: 公開リポジトリなら実行時間は無料で、上限もありません。
- R2: 保存 10 GB/月、書き込み 100 万回/月、読み取り 1000 万回/月まで無料です。
- D1: 保存 5 GB、読み取り 1 日 500 万行、書き込み 1 日 10 万行まで無料です。学習データは 1 人分の書き込みだけです。アーカイブの索引は 1 日あたり記事数(200 本ほど)の行を書き、アーカイブの検索は 1 回で最大 2 万行ほどを読むので、この範囲に収まります。
- Workers の cron(アーカイブの索引)は無料プランでも使えます。
- Workers Free: 1 日 10 万リクエストまで。チャット 1 回あたりの外部リクエストは、記事のリンク最大 5 件と Gemini 1 件です。
- GitHub は、公開リポジトリに 60 日間コミットが無いと cron の workflow を止めます。止まったら Actions 画面で再び有効にしてください。
- collector は `NOOK_LLM_RESPONSE_CACHE=enabled` で動き、同じ記事やリポジトリの要約を R2 から再利用する。Retry で同じ日を再実行しても、内容が変わっていない記事は LLM を呼ばない。
- 主な費用は Gemini API です。月 500 円程度に収めるよう、毎日の収集の本数を決めています(#87)。試算は下の「Gemini の費用の試算」のとおりです。

## Gemini の費用の試算(#87、2026-12-04)

毎日の収集に戻すにあたり、Gemini API の費用が月 500 円程度になるよう 1 回の収集の本数を決めました。

前提は次のとおりです。

- モデルは `gemini-flash-lite-latest`(2026-12 時点で gemini-3.5-flash-lite)。有料枠の単価は 100 万トークンあたり入力 0.30 ドル、出力 2.50 ドル。thinking は既定で使っていない(実測で thoughtsTokenCount なし)
- 1 ドル 155 円
- トークン数は実測の比率から見積もった。日英混じりの本文 9,249 字が入力 4,183 トークン、日本語の要約 約 900 字が出力 487 トークンだった。本文の長さは各タブの上限(国内・News 2.5 万字、HN・Feeds 2 万字、README 1.5 万字、論文 3 万字)と 11/30 の要約の長さから見積もった

| タブ | 1 日の本数 | 入力 / 本 | 出力 / 本 | 1 本の費用 | 1 日の費用 |
|---|---|---|---|---|---|
| 国内 | 6 | 約 5,300 | 約 700 | 0.0033 ドル | 0.020 ドル |
| News | 5 | 約 2,500 | 約 250 | 0.0014 ドル | 0.007 ドル |
| HN | 5 | 約 2,500 | 約 250 | 0.0014 ドル | 0.007 ドル |
| GitHub | 3 | 約 2,200 | 約 300 | 0.0014 ドル | 0.004 ドル |
| Papers | 3 | 約 8,000 | 約 950 | 0.0048 ドル | 0.014 ドル |
| Feeds | 2 | 約 2,500 | 約 250 | 0.0014 ドル | 0.003 ドル |
| arXiv | 2 | 約 6,500 | 約 450 | 0.0031 ドル | 0.006 ドル |
| 収集の合計 | 26 | | | | 約 0.061 ドル(約 9.5 円) |
| 画面のまとめ(5 本・一言要約・話題) | 1 回 | 約 17,000 | 約 3,300 | | 約 0.013 ドル(約 2 円) |

1 日 約 0.074 ドル、月(30.4 日)約 2.3 ドル、約 350 円です。チャットや学びのパネル(用語・理解度チェック・解説)は使った分だけかかり、1 回 0.003 ドル前後です。1 日 5 回使うと月 約 70 円増えます。チャットの Google 検索(grounding)は Gemini 3 以降で月 5,000 回まで無料です。

見積もりが外れても超えないよう、1 回の収集の上限 `NOOK_RUN_BUDGET_USD` を 0.08 ドルにしています(最大で月 約 370 円)。実際の使用量は、収集のログの `llm_usage` と Discord の通知の「費用の見込み」で確かめられます。最初の数日の実績を見て、本数を `NOOK_MAX_ARTICLES_<タブ>` で調整します。週 1 回の収集のころ(7 日分から各タブ 15 本、1 回 約 130 本)は、同じ見積もり方で 1 回 約 0.45 ドル、月 約 300 円です。

