// ハンバーガーメニュー(#56)。ホームと詳細画面で同じものを出す。開閉は /static/menu.js が受け持つ。
import { ALL_TAB, ALL_TAB_LABEL, type TabInfo, TAB_GROUP_ORDER } from "./content";
import { icon } from "./icons";
import { escapeHtml } from "./render";

export type MenuPage = "home" | "read" | "bookmarks" | "history" | "glossary" | "calendar" | "archive";

/** 詳細画面の URL。今日の日付は省き、ブックマークしやすい短い形にする。 */
export function readPath(appName: string, day: string, today: string, articleId?: string): string {
  const params = new URLSearchParams({ tab: appName });
  if (day !== today) {
    params.set("date", day);
  }
  if (articleId) {
    params.set("article", articleId);
  }
  return `/read?${params.toString()}`;
}

export function homePath(day: string, today: string): string {
  return day === today ? "/" : `/?date=${encodeURIComponent(day)}`;
}

type MenuArgs = {
  tabs: TabInfo[];
  page: MenuPage;
  day: string;
  today: string;
  /** 詳細画面で「すべて」を開いているか(#102)。 */
  allActive?: boolean;
};

export function renderMenu(args: MenuArgs): string {
  const current = (page: MenuPage) => (args.page === page ? ' aria-current="page"' : "");
  return `  <div id="drawer-backdrop" class="drawer-backdrop" hidden></div>
  <nav id="tab-drawer" class="tab-drawer" aria-label="メニュー" hidden>
    <div class="drawer-head">
      <span class="drawer-title">メニュー</span>
      <button id="drawer-close" class="icon-button" type="button" aria-label="メニューを閉じる">×</button>
    </div>
    <a class="menu-item" href="${escapeHtml(homePath(args.day, args.today))}"${current("home")}>${icon("home")}<span>メイン</span></a>
    <a class="menu-item" href="/bookmarks"${current("bookmarks")}>${icon("bookmark")}<span>ブックマーク</span></a>
    <a class="menu-item" href="/archive"${current("archive")}>${icon("archive")}<span>アーカイブ</span></a>
    <a class="menu-item" href="/history"${current("history")}>${icon("history")}<span>履歴</span></a>
    <button id="genre-toggle" class="menu-item genre-toggle" type="button" aria-expanded="true" aria-controls="tab-groups">${icon("genre")}<span class="menu-label">ジャンル</span><span class="menu-chevron" aria-hidden="true">›</span></button>
    <div id="tab-groups" class="tab-groups">
${renderTabGroups(args)}
    </div>
    <div class="menu-footer">
      <a class="menu-item" href="/calendar"${current("calendar")}>${icon("calendar")}<span>学習カレンダー</span></a>
      <a class="menu-item" href="/glossary"${current("glossary")}>${icon("glossary")}<span>用語辞書</span></a>
      <a class="menu-item" href="/settings">${icon("settings")}<span>設定</span></a>
    </div>
  </nav>`;
}

/** ジャンルの先頭の「すべて」(#102)。全タブの記事を 1 つの一覧で読む。 */
function renderAllTab(args: MenuArgs): string {
  if (args.tabs.length === 0) {
    return "";
  }
  const counted = args.tabs.every((tab) => tab.articleCount >= 0);
  const total = args.tabs.reduce((sum, tab) => sum + Math.max(tab.articleCount, 0), 0);
  return `      <div class="tab-group">
        <a class="tab-item" href="${escapeHtml(readPath(ALL_TAB, args.day, args.today))}" data-app-name="${ALL_TAB}"${args.page === "read" && args.allActive ? ' aria-current="page"' : ""}>
          <span class="tab-name">${ALL_TAB_LABEL}</span>
${counted ? `          <span class="tab-count">${total} 件</span>` : ""}
        </a>
      </div>`;
}

function renderTabGroups(args: MenuArgs): string {
  const groups = TAB_GROUP_ORDER.map((group) => {
    const members = args.tabs.filter((tab) => tab.group === group);
    if (members.length === 0) {
      return "";
    }
    const items = members
      .map(
        (tab) =>
          `        <a class="tab-item" href="${escapeHtml(readPath(tab.appName, args.day, args.today))}" data-app-name="${escapeHtml(tab.appName)}"${args.page === "read" && tab.isActive ? ' aria-current="page"' : ""}>
          <span class="tab-name">${escapeHtml(tab.label)}</span>
${tab.articleCount >= 0 ? `          <span class="tab-count">${tab.articleCount} 件</span>` : ""}
        </a>`,
      )
      .join("\n");
    return `      <div class="tab-group">
        <span class="tab-group-name">${group}</span>
${items}
      </div>`;
  }).filter(Boolean);
  return [renderAllTab(args), ...groups].filter(Boolean).join("\n");
}
