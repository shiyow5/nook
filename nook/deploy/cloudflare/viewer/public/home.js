// ホーム(src/home.ts が描画)の動き。日付の移動、その日の全記事の検索、「続きから読む」を受け持つ。
"use strict";

const LAST_READ_KEY = "nook.lastRead";
const SEARCH_LIMIT = 50;
// まとめ(#86)ができたかを確かめる間隔と、待つ上限
const DIGEST_POLL_MS = 6000;
const DIGEST_POLL_LIMIT_MS = 4 * 60 * 1000;

/** 語に当たるか。src/preferences.ts の matchesWord と同じ決まり(タグは完全一致、英数字の語は単語単位)。 */
function matchesWord(article, word) {
  const needle = word.trim().toLowerCase();
  if (!needle) {
    return false;
  }
  if ((article.tags || []).some((tag) => String(tag).toLowerCase() === needle)) {
    return true;
  }
  const text = (article.text || "").toLowerCase();
  if (/^[a-z0-9][a-z0-9 .+#-]*$/.test(needle)) {
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const tail = /[a-z0-9]$/.test(needle) ? "(?![a-z0-9])" : "";
    return new RegExp(`(^|[^a-z0-9])${escaped}${tail}`).test(text);
  }
  return text.includes(needle);
}

function cardMatches(card, word) {
  let tags = [];
  try {
    tags = JSON.parse(card.dataset.tags || "[]");
  } catch {
    tags = [];
  }
  return matchesWord({ tags, text: card.dataset.text || "" }, word);
}

// まとめの呼び名(今週 / 今日)。サーバーの DIGEST_PERIOD_LABEL を #home-state から受け取る
let periodLabel = "今週";

function progressText(read, total) {
  return read >= total ? `${total} 本とも読みました。${periodLabel}はここまでで十分です` : `${total} 本中 ${read} 本を読みました`;
}

function shiftHomeDay(day, delta) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

function searchHomeArticles(articles, query) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return [];
  }
  return articles.filter((article) => {
    const text = `${article.title} ${article.source || ""} ${article.label}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

function readLastRead() {
  try {
    const value = JSON.parse(window.localStorage.getItem(LAST_READ_KEY) || "null");
    return value && typeof value.app_name === "string" && typeof value.title === "string" ? value : null;
  } catch {
    return null;
  }
}

function lastReadHref(lastRead, today) {
  const params = new URLSearchParams({ tab: lastRead.app_name });
  if (lastRead.date && lastRead.date !== today) {
    params.set("date", lastRead.date);
  }
  if (lastRead.article_id) {
    params.set("article", lastRead.article_id);
  }
  return `/read?${params.toString()}`;
}

async function sendPreference(method, kind, word) {
  const response = await fetch("/api/preferences", {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind, word }),
  });
  if (!response.ok) {
    throw new Error(`preferences ${response.status}`);
  }
}

/** 今週の 5 本の「何本読んだか」を、隠した記事を除いて数え直す。 */
function updatePicksProgress() {
  const text = document.getElementById("picks-progress-text");
  const bar = document.getElementById("picks-progress-bar");
  if (!text || !bar) {
    return;
  }
  const cards = [...document.querySelectorAll(".pick-card")].filter(
    (card) => !card.classList.contains("is-muted") || document.body.classList.contains("show-muted"),
  );
  const read = cards.filter((card) => card.classList.contains("is-read")).length;
  document.getElementById("picks-progress").hidden = cards.length === 0;
  text.textContent = progressText(read, cards.length);
  bar.style.width = `${cards.length ? Math.round((read / cards.length) * 100) : 0}%`;
  document.getElementById("picks-progress").dataset.done = String(cards.length > 0 && read >= cards.length);
}

function updateMutedNote() {
  const keys = new Set([...document.querySelectorAll("#home-sections .is-muted[data-key]")].map((node) => node.dataset.key));
  const note = document.getElementById("muted-note");
  note.hidden = keys.size === 0;
  document.getElementById("muted-text").textContent = `興味なしにした話題の ${keys.size} 本を隠しています。`;
}

function showToast(message, actionLabel, action) {
  const old = document.getElementById("home-toast");
  if (old) {
    old.remove();
  }
  const toast = document.createElement("div");
  toast.id = "home-toast";
  toast.className = "home-toast";
  toast.setAttribute("role", "status");
  const text = document.createElement("span");
  text.textContent = message;
  toast.append(text);
  if (actionLabel) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "text-button";
    button.textContent = actionLabel;
    button.addEventListener("click", () => {
      toast.remove();
      action();
    });
    toast.append(button);
  }
  document.body.append(toast);
  window.setTimeout(() => toast.remove(), 8000);
}

function setTagMuted(tag, muted) {
  document.querySelectorAll("#home-sections [data-tags]").forEach((card) => {
    if (cardMatches(card, tag)) {
      card.classList.toggle("is-muted", muted);
    }
  });
  updateMutedNote();
  updatePicksProgress();
}

function startMuting() {
  document.getElementById("home-sections").addEventListener("click", async (event) => {
    const button = event.target.closest(".mute-button");
    if (!button) {
      return;
    }
    event.preventDefault();
    const tag = button.dataset.tag;
    button.disabled = true;
    try {
      await sendPreference("POST", "mute", tag);
      setTagMuted(tag, true);
      showToast(`「${tag}」の話題を隠しました。`, "取り消す", async () => {
        try {
          await sendPreference("DELETE", "mute", tag);
          setTagMuted(tag, false);
        } catch {
          showToast("戻せませんでした。設定画面から戻してください。");
        }
      });
    } catch {
      showToast("隠せませんでした。時間をおいてもう一度押してください。");
    } finally {
      button.disabled = false;
    }
  });
  const toggle = document.getElementById("muted-toggle");
  toggle.addEventListener("click", () => {
    const showing = document.body.classList.toggle("show-muted");
    toggle.setAttribute("aria-pressed", String(showing));
    toggle.textContent = showing ? "隠す" : "表示する";
    if (showing) {
      document.getElementById("more-tabs").open = true;
    }
    updatePicksProgress();
  });
}

/** まとめを作っている最中なら、できるまで確かめて、できたら読み直す。 */
function watchDigest(state) {
  if (state.digest_status !== "pending") {
    return;
  }
  const started = Date.now();
  const check = async () => {
    try {
      const response = await fetch(`/api/digest?date=${encodeURIComponent(state.date)}`, { cache: "no-store" });
      const body = response.ok ? await response.json() : null;
      if (body && body.status === "ready") {
        window.location.reload();
        return;
      }
    } catch {
      // 通信が切れていても、次の回にもう一度確かめる
    }
    if (Date.now() - started < DIGEST_POLL_LIMIT_MS) {
      window.setTimeout(check, DIGEST_POLL_MS);
    } else {
      const notice = document.getElementById("digest-pending");
      if (notice) {
        notice.textContent = "まとめをまだ作れていません。しばらくしてから開き直してください。";
      }
    }
  };
  window.setTimeout(check, DIGEST_POLL_MS);
}

function startHome() {
  const stateNode = document.getElementById("home-state");
  if (!stateNode) {
    return;
  }
  const state = JSON.parse(stateNode.textContent);
  const $ = (id) => document.getElementById(id);
  const dateInput = $("date");

  function goToDay(day) {
    document.body.classList.add("is-leaving");
    window.location.href = !day || day === state.today ? "/" : `/?date=${encodeURIComponent(day)}`;
  }

  dateInput.addEventListener("click", () => {
    try {
      dateInput.showPicker();
    } catch {
      // showPicker が無いブラウザでは、入力欄そのものの動きに任せる
    }
  });
  dateInput.addEventListener("change", () => dateInput.value && goToDay(dateInput.value));
  $("date-form").addEventListener("submit", (event) => {
    event.preventDefault();
    goToDay(dateInput.value);
  });
  $("prev-day").addEventListener("click", () => goToDay(shiftHomeDay(state.date, -1)));
  $("next-day").addEventListener("click", () => goToDay(shiftHomeDay(state.date, 1)));
  $("today-button").addEventListener("click", () => goToDay(state.today));

  const lastRead = readLastRead();
  if (lastRead) {
    const card = $("resume-card");
    card.href = lastReadHref(lastRead, state.today);
    const position = lastRead.position && lastRead.total ? ` ${lastRead.position} / ${lastRead.total}` : "";
    $("resume-meta").textContent = `続きから読む · ${lastRead.label || lastRead.app_name}${position}`;
    $("resume-title").textContent = lastRead.title;
    card.hidden = false;
  }

  periodLabel = state.period_label || periodLabel;
  startMuting();
  watchDigest(state);

  const searchInput = $("home-search");
  const results = $("search-results");
  const sections = $("home-sections");
  searchInput.addEventListener("input", () => {
    const query = searchInput.value;
    const matches = searchHomeArticles(state.articles, query);
    const searching = query.trim() !== "";
    results.hidden = !searching;
    sections.hidden = searching;
    if (!searching) {
      return;
    }
    $("search-count").textContent = matches.length
      ? `${matches.length} 本${matches.length > SEARCH_LIMIT ? `(先頭の ${SEARCH_LIMIT} 本を表示)` : ""}`
      : "見つかりませんでした";
    $("search-list").replaceChildren(
      ...matches.slice(0, SEARCH_LIMIT).map((article) => {
        const item = document.createElement("li");
        const link = document.createElement("a");
        link.href = article.href;
        const meta = document.createElement("span");
        meta.className = "row-source";
        meta.textContent = article.source ? `${article.label} · ${article.source}` : article.label;
        const title = document.createElement("span");
        title.className = "row-title";
        title.textContent = article.title;
        link.append(meta, title);
        item.append(link);
        return item;
      }),
    );
  });
}

if (typeof window !== "undefined") {
  window.__nookHomeTestHooks = { shiftHomeDay, searchHomeArticles, lastReadHref, progressText, matchesWord };
  document.addEventListener("DOMContentLoaded", startHome);
}
