// 設定画面(#7)。中身は /static/settings.js が #settings-state を元に組み立てる。
import { COLLECTOR_NAMES, displayLabel, TAB_GROUP_ORDER, tabMeta } from "./content";
import { serializeStateForScript } from "./page";
import { RSS_SERVICES } from "./settings";
import { ICON_URL, icon, iconButtonAttributes, iconSprite } from "./icons";


export function renderSettingsHtml(
  state: { defaults: unknown; settings: unknown },
  viewerServices: string[],
  assetVersion: string,
): string {
  const version = encodeURIComponent(assetVersion);
  const names = [...new Set([...viewerServices, ...COLLECTOR_NAMES])];
  const payload = {
    defaults: state.defaults,
    settings: state.settings,
    rss_services: RSS_SERVICES,
    tab_group_order: TAB_GROUP_ORDER,
    tab_meta: Object.fromEntries(names.map((name) => [name, { label: displayLabel(name), ...tabMeta(name) }])),
  };
  return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>設定 - nook</title>
  <link rel="icon" type="image/svg+xml" href="${ICON_URL}/svg?seed=nook">
  <link rel="stylesheet" href="/static/app.css?v=${version}">
  <script defer src="/static/settings.js?v=${version}"></script>
  <script defer src="/static/preferences.js?v=${version}"></script>
</head>
<body class="settings-page">
  ${iconSprite()}
  <header class="topbar">
    <a class="icon-button" href="/" ${iconButtonAttributes("ホームへ戻る")}>${icon("chevronLeft")}</a>
    <a class="brand" href="/">
      <img src="${ICON_URL}/svg?seed=nook" alt="" width="26" height="26">
      <span class="brand-name">nook</span>
      <span class="brand-sep" aria-hidden="true">/</span>
      <span class="brand-tab">設定</span>
    </a>
  </header>
  <main class="settings-main">
    <nav class="settings-toc" aria-label="設定の目次">
      <a href="#collectors-title">収集対象</a>
      <a href="#feeds-title">フィードとキーワード</a>
      <a href="#preferences-title">興味のある話題</a>
    </nav>
    <section class="settings-card" aria-labelledby="collectors-title">
      <h2 id="collectors-title">収集対象</h2>
      <p class="settings-note">毎週月曜 6:17 の収集で動かすタブを選びます。止めたタブも、記事一覧の再取得のボタンからは動かせます。</p>
      <div id="collector-list" class="collector-list"></div>
    </section>
    <section class="settings-card" aria-labelledby="feeds-title">
      <div>
        <h2 id="feeds-title">フィードとキーワード</h2>
        <p class="settings-note">フィードを押すと編集できます。キーワードを入れたフィードは、題名か本文に一致した記事だけを要約します。キーワードが無ければすべての記事が対象です。</p>
      </div>
      <div id="rss-service" class="segment" role="tablist" aria-label="タブを選ぶ"></div>
      <div class="feed-toolbar">
        <label class="feed-filter">
          ${icon("search", 16)}
          <span class="visually-hidden">フィードを絞り込む</span>
          <input id="feed-filter" type="search" placeholder="フィード名・URL・キーワードで絞り込む" autocomplete="off">
        </label>
        <label class="feed-limit">1 フィードあたり最大
          <input id="rss-limit" type="number" min="1" max="50" step="1" inputmode="numeric">
          本
        </label>
      </div>
      <ul id="feed-list" class="feed-list"></ul>
      <p id="feed-filter-empty" class="settings-note" hidden>当てはまるフィードはありません。</p>
      <div class="feed-footer">
        <button id="feed-add-open" class="text-button" type="button" aria-expanded="false" aria-controls="feed-add">＋ フィードを追加</button>
        <button id="rss-reset" class="text-button is-quiet" type="button">このタブを初期値に戻す</button>
      </div>
      <form id="feed-add" class="feed-add" hidden>
        <label class="settings-field">表示名
          <input id="feed-add-name" type="text" maxlength="80" placeholder="例: Zenn 強化学習" required>
        </label>
        <label class="settings-field settings-field-wide">RSS の URL
          <input id="feed-add-url" type="url" maxlength="500" placeholder="https://zenn.dev/topics/.../feed" required>
        </label>
        <div class="feed-add-actions">
          <button id="feed-add-cancel" class="text-button" type="button">やめる</button>
          <button class="primary-button" type="submit">追加する</button>
        </div>
      </form>
    </section>
    <section id="preferences" class="settings-card" aria-labelledby="preferences-title">
      <h2 id="preferences-title">興味のある話題</h2>
      <p class="settings-note">ここに入れた語を題名・一言要約・タグに含む記事を、ホームのタブの中で先に出します。「隠す話題」に入れた語の記事はホームで畳みます。ホームのカードの目のボタンからも隠せます。変更はすぐ保存されます。</p>
      <div class="preference-group">
        <h3>興味のある語</h3>
        <ul id="interest-list" class="chip-list" aria-live="polite"></ul>
        <form id="interest-add" class="chip-add" data-kind="interest">
          <label class="visually-hidden" for="interest-word">興味のある語</label>
          <input id="interest-word" type="text" maxlength="40" placeholder="例: Rust、強化学習" required>
          <button class="text-button" type="submit">追加</button>
        </form>
      </div>
      <div class="preference-group">
        <h3>隠す話題</h3>
        <ul id="mute-list" class="chip-list" aria-live="polite"></ul>
        <form id="mute-add" class="chip-add" data-kind="mute">
          <label class="visually-hidden" for="mute-word">隠す話題</label>
          <input id="mute-word" type="text" maxlength="40" placeholder="例: 暗号資産" required>
          <button class="text-button" type="submit">追加</button>
        </form>
      </div>
      <p id="preferences-error" class="settings-note is-error" role="alert" hidden></p>
    </section>
    <p id="settings-empty" class="empty-state" hidden>まだ設定の初期値がありません。次の収集(毎週月曜 6:17、または手動の収集)が終わると編集できるようになります。</p>
  </main>
  <div id="save-bar" class="save-bar" hidden>
    <span id="save-message" role="status" aria-live="polite"></span>
    <div class="save-actions">
      <button id="save-cancel" class="text-button" type="button">取り消す</button>
      <button id="save-submit" class="accent-solid-button" type="button">保存する</button>
    </div>
  </div>
  <script id="settings-state" type="application/json">${serializeStateForScript(payload)}</script>
</body>
</html>
`;
}
