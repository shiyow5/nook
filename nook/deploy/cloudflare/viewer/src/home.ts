// メイン画面(ホーム、#56)。その日の全タブを見渡し、詳細画面(/read)へ移る入り口にする。
// レイアウトは Design キャンバスの「メイン画面(ホーム)」に合わせている。
import { displayLabel, TAB_GROUP_ORDER, type TabGroup, tabMeta, type ViewerPage } from "./content";
import {
  articleKey,
  DIGEST_PERIOD_LABEL,
  DIGEST_PICKS,
  type Digest,
  type DigestNote,
  type DigestStatus,
  readingMinutes,
} from "./digest";
import { ICON_URL, icon, iconButtonAttributes } from "./icons";
import { matchesWord, type Preferences } from "./preferences";
import { homePath, readPath, renderMenu } from "./menu";
import { formatDayLabel, formatShortDayLabel, serializeStateForScript } from "./page";
import { decodeEntities, escapeHtml, type RenderedArticle, thumbnailHtml } from "./render";

/** タブのカードに並べる記事の数。 */
const TAB_CARD_ITEMS = 3;
/** 同じ話題のカードに最初から並べる記事の数。残りは「ほか n 本」に畳む。 */
const STORY_ITEMS = 4;
const LEAD_MAX_CHARS = 120;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

export type HomeArticle = {
  appName: string;
  label: string;
  articleId: string;
  title: string;
  source: string | null;
  image: string | null;
  href: string;
};

/** カードに出す 1 本(#86)。一言要約・読む時間・既読・興味・隠す話題の印つき。 */
export type HomeCard = HomeArticle & {
  group: TabGroup;
  lead: string;
  note: DigestNote | null;
  minutes: number;
  read: boolean;
  interest: boolean;
  muted: boolean;
};

export type HomePick = HomeCard & { reason: string | null };

export type HomeStory = { title: string; summary: string; kind: "event" | "trend"; items: HomeCard[] };

export type HomeDeepDive = HomeCard & { reason: string; practiceHref: string; practiced: boolean };

export type HomeTab = {
  appName: string;
  label: string;
  group: TabGroup;
  description: string;
  articleCount: number;
  /** カードに出す記事(興味のある記事を先に、隠す話題を除いて先頭から)。 */
  items: HomeCard[];
  /** 隠した記事(「隠した記事を表示」で出す)。 */
  mutedItems: HomeCard[];
  href: string;
};

export type HomeData = {
  date: string;
  today: string;
  totalArticles: number;
  activeTabCount: number;
  /** その日の Markdown のうち、いちばん新しい保存時刻(日本時間の HH:MM)。なければ null。 */
  updatedAt: string | null;
  digestStatus: DigestStatus;
  /** まとめがあれば AI が選んだ今週の 5 本、なければ従来の「まず読む 3 本」。 */
  picks: HomePick[];
  picksFromDigest: boolean;
  deepDive: HomeDeepDive | null;
  stories: HomeStory[];
  tabs: HomeTab[];
  mutedCount: number;
  /** ホームの検索窓で絞り込む、その日の全記事。 */
  articles: HomeArticle[];
};

/** 記事の HTML から、見出しと「View」のリンクを除いた本文の冒頭を取り出す。 */
export function leadText(html: string, maxChars = LEAD_MAX_CHARS): string {
  const text = decodeEntities(
    html
      .replace(/<h[1-6]\b[\s\S]*?<\/h[1-6]\s*>/gi, " ")
      .replace(/<p>\s*<a\b[^>]*>\s*View\b[\s\S]*?<\/p>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
  return text.length > maxChars ? `${text.slice(0, maxChars).trimEnd()}…` : text;
}

function toHomeArticle(appName: string, article: RenderedArticle, day: string, today: string): HomeArticle {
  return {
    appName,
    label: displayLabel(appName),
    articleId: article.articleId,
    title: article.title,
    source: article.source,
    image: article.image,
    href: readPath(appName, day, today, article.articleId),
  };
}

function latestUpdate(values: (string | null)[]): string | null {
  const times = values.filter((value): value is string => value !== null).map((value) => Date.parse(value));
  if (times.length === 0) {
    return null;
  }
  return new Date(Math.max(...times) + JST_OFFSET_MS).toISOString().slice(11, 16);
}

export type HomeContext = {
  digest: Digest | null;
  digestStatus: DigestStatus;
  viewed: Set<string>;
  preferences: Preferences;
  /** 今週の深掘りの記事で演習に取り組んだ回数。 */
  deepDivePractice: number;
};

const EMPTY_CONTEXT: HomeContext = {
  digest: null,
  digestStatus: "unavailable",
  viewed: new Set(),
  preferences: { interest: [], mute: [] },
  deepDivePractice: 0,
};

export function practicePath(href: string): string {
  return `${href}&panel=practice`;
}

/**
 * ホームのデータを組み立てる。まとめ(#86)があれば今週の 5 本・深掘り・同じ話題を出す。
 * まとめが無いときの「まず読む」は国内・海外・論文から 1 本ずつ、各分類で記事のある最初のタブの先頭の記事を使う。
 */
export function buildHomeData(page: ViewerPage, today: string, context: HomeContext = EMPTY_CONTEXT): HomeData {
  const day = page.date;
  const { digest, preferences } = context;
  const cards = new Map<string, HomeCard>();
  for (const appName of page.appNames) {
    for (const article of page.articles[appName] ?? []) {
      const key = articleKey(appName, article.articleId);
      const note = digest?.notes[key] ?? null;
      const probe = { title: article.title, gist: note?.gist, tags: note?.tags };
      cards.set(key, {
        ...toHomeArticle(appName, article, day, today),
        group: tabMeta(appName).group,
        lead: leadText(article.html),
        note,
        minutes: readingMinutes(article.html),
        read: context.viewed.has(key),
        interest: preferences.interest.some((word) => matchesWord(probe, word)),
        muted: preferences.mute.some((word) => matchesWord(probe, word)),
      });
    }
  }
  const cardsOf = (keys: string[]) => keys.map((key) => cards.get(key)).filter((card): card is HomeCard => !!card);

  const tabs = page.appNames.map((appName): HomeTab => {
    const all = cardsOf((page.articles[appName] ?? []).map((article) => articleKey(appName, article.articleId)));
    const visible = [...all.filter((card) => !card.muted && card.interest), ...all.filter((card) => !card.muted && !card.interest)];
    return {
      appName,
      label: displayLabel(appName),
      ...tabMeta(appName),
      articleCount: all.length,
      items: visible.slice(0, TAB_CARD_ITEMS),
      mutedItems: all.filter((card) => card.muted).slice(0, TAB_CARD_ITEMS),
      href: readPath(appName, day, today),
    };
  });

  const digestPicks = digest
    ? digest.picks.flatMap((pick): HomePick[] => {
        const card = cards.get(pick.key);
        return card ? [{ ...card, reason: pick.reason }] : [];
      })
    : [];
  const picks = digestPicks.length > 0 ? digestPicks.slice(0, DIGEST_PICKS) : fallbackPicks(page, cards);
  const deepCard = digest?.deepDive ? cards.get(digest.deepDive.key) : undefined;
  const deepDive =
    deepCard && digest?.deepDive && !deepCard.muted
      ? {
          ...deepCard,
          reason: digest.deepDive.reason,
          practiceHref: practicePath(deepCard.href),
          practiced: context.deepDivePractice > 0,
        }
      : null;
  const stories = (digest?.stories ?? [])
    .map((story) => ({ title: story.title, summary: story.summary, kind: story.kind ?? "event", items: cardsOf(story.keys) }))
    .filter((story) => story.items.length >= 2);

  return {
    date: day,
    today,
    totalArticles: tabs.reduce((sum, tab) => sum + tab.articleCount, 0),
    activeTabCount: tabs.filter((tab) => tab.articleCount > 0).length,
    updatedAt: latestUpdate(page.appNames.map((name) => page.markdownUpdatedAt[name] ?? null)),
    digestStatus: context.digestStatus,
    picks,
    picksFromDigest: digestPicks.length > 0,
    deepDive,
    stories,
    tabs: orderTabCards(tabs),
    mutedCount: [...cards.values()].filter((card) => card.muted).length,
    articles: page.appNames.flatMap((appName) =>
      (page.articles[appName] ?? []).map((article) => toHomeArticle(appName, article, day, today)),
    ),
  };
}

/** まとめが無いときの「まず読む」。LLM を使わず、国内・海外・論文から 1 本ずつ選ぶ。 */
function fallbackPicks(page: ViewerPage, cards: Map<string, HomeCard>): HomePick[] {
  return TAB_GROUP_ORDER.flatMap((group): HomePick[] => {
    const appName = page.appNames.find(
      (name) => tabMeta(name).group === group && (page.articles[name]?.length ?? 0) > 0,
    );
    const article = appName ? page.articles[appName][0] : undefined;
    const card = appName && article ? cards.get(articleKey(appName, article.articleId)) : undefined;
    return card ? [{ ...card, reason: null }] : [];
  });
}

/** タブのカードは 国内・海外・論文 の順に並べ、記事のないタブは後ろに回す。 */
function orderTabCards(tabs: HomeTab[]): HomeTab[] {
  const rank = (tab: HomeTab) => (tab.articleCount === 0 ? TAB_GROUP_ORDER.length : 0) + TAB_GROUP_ORDER.indexOf(tab.group);
  return tabs
    .map((tab, index) => ({ tab, index }))
    .sort((a, b) => rank(a.tab) - rank(b.tab) || a.index - b.index)
    .map(({ tab }) => tab);
}

export function homeToState(data: HomeData) {
  return {
    date: data.date,
    today: data.today,
    digest_status: data.digestStatus,
    period_label: DIGEST_PERIOD_LABEL,
    articles: data.articles.map((article) => ({
      app_name: article.appName,
      label: article.label,
      article_id: article.articleId,
      title: article.title,
      source: article.source,
      href: article.href,
    })),
  };
}

export const HOME_SHELL = { scripts: ["menu.js", "home.js"], bodyAttributes: 'class="home-page"' };

/** ホームの本体(<body> の中身から </html> まで)。外枠は shell.ts が先に送る。 */
export function renderHomeBody(data: HomeData): string {
  const { date, today } = data;
  const tabInfos = data.tabs.map((tab) => ({ ...tab, isActive: false }));
  return `  <header class="topbar">
    <button id="menu-button" class="icon-button" type="button" aria-label="メニューを開く" aria-expanded="false" aria-controls="tab-drawer">${icon("menu")}</button>
    <a class="brand" href="${escapeHtml(homePath(date, today))}">
      <img src="${ICON_URL}/svg?seed=nook" alt="" width="26" height="26">
      <span class="brand-name">nook</span>
      <span class="brand-sep" aria-hidden="true">/</span>
      <span class="brand-tab">ホーム</span>
    </a>
    <a id="settings-link" class="icon-button" href="/settings" aria-label="設定" title="設定">${icon("settings")}</a>
    <div class="topbar-tools">
    <form id="date-form" class="date-nav" action="/" method="get">
      <button id="prev-day" class="icon-button" type="button" aria-label="前の日">‹</button>
      <label class="date-field">
        ${icon("calendar", 18)}
        <span class="date-label" aria-hidden="true"><span class="date-label-full">${escapeHtml(formatDayLabel(date))}</span><span class="date-label-short">${escapeHtml(formatShortDayLabel(date))}</span></span>
        <span class="visually-hidden">日付を選ぶ</span>
        <input id="date" name="date" type="date" value="${escapeHtml(date)}" max="${escapeHtml(today)}">
      </label>
      <button id="next-day" class="icon-button" type="button" aria-label="次の日"${date >= today ? " disabled" : ""}>›</button>
      <button id="today-button" class="text-button" type="button"${date === today ? " hidden" : ""}>今日</button>
      <noscript><button class="text-button" type="submit">表示</button></noscript>
    </form>
    <label class="filter-field">
      ${icon("search", 16)}
      <span class="visually-hidden">この日の記事を検索</span>
      <input id="home-search" type="search" placeholder="この日の記事を検索" autocomplete="off">
    </label>
    </div>
  </header>

  <main class="home-main">
    <section class="home-summary" aria-labelledby="day-title">
      <div class="home-summary-text">
        <h1 id="day-title">${escapeHtml(formatShortDayLabel(date))}のまとめ</h1>
        <p class="home-summary-meta">${renderSummaryMeta(data)}</p>
      </div>
      <a id="resume-card" class="resume-card" href="/read" hidden>
        <span class="resume-icon">${icon("book")}</span>
        <span class="resume-text">
          <span id="resume-meta" class="resume-meta">続きから読む</span>
          <span id="resume-title" class="resume-title"></span>
        </span>
      </a>
    </section>

    <section id="search-results" class="home-section" aria-labelledby="search-title" hidden>
      <div class="home-section-head">
        <h2 id="search-title">検索の結果</h2>
        <span id="search-count" class="home-section-note"></span>
      </div>
      <ol id="search-list" class="home-list"></ol>
    </section>

    <div id="home-sections" data-digest-status="${escapeHtml(data.digestStatus)}">
${renderDigestNotice(data)}
${renderPicks(data)}
${renderDeepDive(data.deepDive)}
${renderStories(data.stories)}
    <section class="home-section" aria-labelledby="tabs-title">
      <details id="more-tabs" class="more-tabs"${data.picksFromDigest ? "" : " open"}>
        <summary class="more-tabs-summary">
          <span id="tabs-title" class="more-tabs-title">もっと見る</span>
          <span class="home-section-note">タブごとの記事。興味のある語を含む記事を先に出します</span>
          ${icon("chevronRight", 18)}
        </summary>
        <div class="tab-cards">
${data.tabs.map(renderTabCard).join("\n")}
        </div>
      </details>
${renderMutedToggle(data.mutedCount)}
    </section>
    </div>
  </main>

${renderMenu({ tabs: tabInfos, page: "home", day: date, today })}

  <script id="home-state" type="application/json">${serializeStateForScript(homeToState(data))}</script>
</body>
</html>
`;
}

/** 総本数は大きく出さない(#86)。量の多さが読む気をそぐため、更新時刻だけを出す。 */
function renderSummaryMeta(data: HomeData): string {
  if (data.totalArticles === 0) {
    return "この日の記事はまだありません。";
  }
  return data.updatedAt ? escapeHtml(`最終更新 ${data.updatedAt}`) : "";
}

function renderDigestNotice(data: HomeData): string {
  if (data.digestStatus !== "pending") {
    return "";
  }
  return `    <p id="digest-pending" class="digest-pending" role="status">${DIGEST_PERIOD_LABEL}のまとめを作っています。できたら自動で表示します。</p>`;
}

function minutesLabel(card: HomeCard): string {
  return `約 ${card.minutes} 分`;
}

function cardAttributes(card: HomeCard, className: string): string {
  const classes = [className, card.read ? "is-read" : "", card.muted ? "is-muted" : "", card.interest ? "is-interest" : ""]
    .filter(Boolean)
    .join(" ");
  const tags = card.note?.tags ?? [];
  // data-text は home.js が「興味なし」を押したあと、同じ決まり(matchesWord)で隠す記事を探すのに使う
  const text = `${card.title} ${card.note?.gist ?? ""}`;
  return `class="${classes}" data-key="${escapeHtml(articleKey(card.appName, card.articleId))}" data-tags="${escapeHtml(JSON.stringify(tags))}" data-text="${escapeHtml(text)}"`;
}

/** 「興味なし」のボタン。話題(先頭のタグ)ごと隠す。タグが無い記事には出さない。 */
function muteButton(card: HomeCard): string {
  const tag = card.note?.tags[0];
  if (!tag) {
    return "";
  }
  return `<button class="icon-button is-small mute-button" type="button" data-tag="${escapeHtml(tag)}" ${iconButtonAttributes(`興味なし(「${tag}」の話題を隠す)`)}>${icon("eyeOff", 16)}</button>`;
}

function readBadge(card: HomeCard): string {
  return card.read ? `<span class="read-badge">${icon("check", 14)}読んだ</span>` : "";
}

function interestBadge(card: HomeCard): string {
  return card.interest ? '<span class="interest-badge">興味</span>' : "";
}

function renderPicks(data: HomeData): string {
  const { picks } = data;
  if (picks.length === 0) {
    return "";
  }
  const title = data.picksFromDigest ? `${DIGEST_PERIOD_LABEL}の ${picks.length} 本` : `まず読む ${picks.length} 本`;
  const note = data.picksFromDigest ? "AI が全タブから選んだ、読み切れる量の記事です" : "国内・海外・論文から 1 本ずつ";
  const cards = picks
    .map((pick) => {
      // 一言要約があれば結論(一言)を先に大きく、題名を小さく出す。無ければ従来どおり題名と本文の冒頭
      const headline = pick.note?.gist
        ? `            <span class="pick-gist">${escapeHtml(pick.note.gist)}</span>
            <span class="pick-title">${escapeHtml(pick.title)}</span>`
        : `            <span class="pick-title">${escapeHtml(pick.title)}</span>
            <span class="pick-lead">${escapeHtml(pick.lead)}</span>`;
      // AI の順位に無く、分類を埋めるために足した記事(#98)は理由が空なので、一言要約の「なぜ大事か」を出す
      const why = pick.reason || pick.note?.why || null;
      return `        <article ${cardAttributes(pick, "pick-card")}>
          <a class="pick-link" href="${escapeHtml(pick.href)}">
${pick.image ? `            <span class="pick-image">${thumbnailHtml(pick.image, "pick-thumb")}</span>\n` : ""}            <span class="pick-meta"><span class="pick-tab">${escapeHtml(pick.label)}</span><span class="pick-source">${escapeHtml(pick.source ?? "")}</span><span class="pick-minutes">${minutesLabel(pick)}</span></span>
${headline}
${why ? `            <span class="pick-why"><span class="why-label">なぜ読む</span>${escapeHtml(why)}</span>\n` : ""}          </a>
          <div class="pick-foot">${readBadge(pick)}${interestBadge(pick)}<span class="pick-spacer"></span>${muteButton(pick)}</div>
        </article>`;
    })
    .join("\n");
  // 進み具合は、隠す話題に当たらない(画面に出ている)記事だけで数える。home.js の updatePicksProgress と同じ
  const shown = picks.filter((pick) => !pick.muted);
  const readCount = shown.filter((pick) => pick.read).length;
  const progress = data.picksFromDigest && shown.length > 0
    ? `
      <div id="picks-progress" class="picks-progress" data-done="${readCount === shown.length ? "true" : "false"}">
        <span id="picks-progress-text">${progressText(readCount, shown.length)}</span>
        <span class="progress-track" aria-hidden="true"><span id="picks-progress-bar" class="progress-bar" style="width: ${Math.round((readCount / shown.length) * 100)}%"></span></span>
      </div>`
    : "";
  return `    <section class="home-section" aria-labelledby="picks-title">
      <div class="home-section-head">
        <h2 id="picks-title">${escapeHtml(title)}</h2>
        <span class="home-section-note">${escapeHtml(note)}</span>
      </div>${progress}
      <div class="pick-cards">
${cards}
      </div>
    </section>`;
}

export function progressText(read: number, total: number): string {
  return read >= total ? `${total} 本とも読みました。${DIGEST_PERIOD_LABEL}はここまでで十分です` : `${total} 本中 ${read} 本を読みました`;
}

function renderDeepDive(deep: HomeDeepDive | null): string {
  if (!deep) {
    return "";
  }
  const status = deep.practiced
    ? `<span class="deep-status is-done">${icon("check", 14)}演習に取り組みました</span>`
    : '<span class="deep-status">まだ取り組んでいません</span>';
  return `    <section class="home-section" aria-labelledby="deep-title">
      <div class="home-section-head">
        <h2 id="deep-title">${DIGEST_PERIOD_LABEL}の深掘り</h2>
        <span class="home-section-note">1 本を、演習とケーススタディで自分の言葉にします</span>
      </div>
      <article ${cardAttributes(deep, "deep-card")}>
        <span class="deep-icon">${icon("target", 22)}</span>
        <div class="deep-body">
          <span class="pick-meta"><span class="pick-tab">${escapeHtml(deep.label)}</span><span class="pick-source">${escapeHtml(deep.source ?? "")}</span><span class="pick-minutes">${minutesLabel(deep)}</span></span>
          <a class="deep-title" href="${escapeHtml(deep.href)}">${escapeHtml(deep.title)}</a>
          <p class="deep-reason">${escapeHtml(deep.reason)}</p>
          <div class="deep-actions">
            <a class="text-button" href="${escapeHtml(deep.href)}">記事を読む</a>
            <a class="accent-solid-button" href="${escapeHtml(deep.practiceHref)}">${icon("pencil", 16)}演習に進む</a>
            ${status}
          </div>
        </div>
      </article>
    </section>`;
}

function storyItem(item: HomeCard): string {
  const meta = escapeHtml([item.label, item.source].filter(Boolean).join(" · "));
  return `<li ${cardAttributes(item, "story-item")}><a href="${escapeHtml(item.href)}"><span class="row-source">${meta}</span><span class="row-title">${escapeHtml(item.title)}</span></a></li>`;
}

function renderStories(stories: HomeStory[]): string {
  if (stories.length === 0) {
    return "";
  }
  const cards = stories
    .map(
      (story) => `        <article class="story-card">
          <div class="story-head">${icon("layers", 18)}<h3>${escapeHtml(story.title)}</h3><span class="story-count">${story.items.length} 本</span></div>
          <span class="story-kind is-${story.kind}">${story.kind === "event" ? "同じ出来事" : "今週の流れ"}</span>
          <p class="story-summary">${escapeHtml(story.summary)}</p>
          <ol class="story-list">
${story.items
  .slice(0, STORY_ITEMS)
  .map((item) => `            ${storyItem(item)}`)
  .join("\n")}
          </ol>
${story.items.length > STORY_ITEMS ? `          <details class="story-more"><summary>ほか ${story.items.length - STORY_ITEMS} 本</summary><ol class="story-list">${story.items.slice(STORY_ITEMS).map(storyItem).join("")}</ol></details>\n` : ""}        </article>`,
    )
    .join("\n");
  return `    <section class="home-section" aria-labelledby="stories-title">
      <div class="home-section-head">
        <h2 id="stories-title">話題のまとめ</h2>
        <span class="home-section-note">${DIGEST_PERIOD_LABEL}多くの記事が取り上げた出来事と流れです</span>
      </div>
      <div class="story-cards">
${cards}
      </div>
    </section>`;
}

function renderMutedToggle(count: number): string {
  return `      <p id="muted-note" class="muted-note"${count ? "" : " hidden"}>
        <span id="muted-text">興味なしにした話題の ${count} 本を隠しています。</span>
        <button id="muted-toggle" class="text-button" type="button" aria-pressed="false">表示する</button>
        <a class="text-button" href="/settings#preferences">設定で戻す</a>
      </p>`;
}

function renderTabRow(item: HomeCard): string {
  const gist = item.note?.gist ? `<span class="row-gist">${escapeHtml(item.note.gist)}</span>` : "";
  return `            <li ${cardAttributes(item, "tab-row")}><a href="${escapeHtml(item.href)}"><span class="row-text"><span class="row-source">${escapeHtml(item.source ?? "")}<span class="row-minutes">${minutesLabel(item)}</span>${interestBadge(item)}</span><span class="row-title">${escapeHtml(item.title)}</span>${gist}</span>${thumbnailHtml(item.image, "row-thumb")}</a>${muteButton(item)}</li>`;
}

function renderTabCard(tab: HomeTab): string {
  const body =
    tab.articleCount === 0
      ? '          <p class="tab-card-empty">この日は新しい記事がありません。</p>'
      : `          <ol class="tab-card-list">
${[...tab.items, ...tab.mutedItems].map(renderTabRow).join("\n")}
          </ol>
          <a class="tab-card-more" href="${escapeHtml(tab.href)}">${escapeHtml(tab.label)}をすべて見る</a>`;
  return `        <article class="tab-card" data-app-name="${escapeHtml(tab.appName)}">
          <div class="tab-card-head">
            <div class="tab-card-name">
              <span class="tab-card-group">${escapeHtml(tab.group)}</span>
              <h3><a href="${escapeHtml(tab.href)}">${escapeHtml(tab.label)}</a></h3>
              <span class="tab-card-desc">${escapeHtml(tab.description)}</span>
            </div>
          </div>
${body}
        </article>`;
}
