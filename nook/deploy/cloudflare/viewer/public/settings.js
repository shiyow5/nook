// 設定画面(#7)。#settings-state の defaults(TOML から作った初期値)と settings(保存済みの上書き)を編集する。
"use strict";

// アイコンだけのボタンにする。図柄はシェルに埋め込んだ <symbol id="icon-…">(src/icons.ts)を使う
function makeIconButton(element, name, label) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "18");
  svg.setAttribute("height", "18");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#icon-${name}`);
  svg.append(use);
  element.classList.add("icon-button");
  element.setAttribute("aria-label", label);
  element.title = label;
  element.replaceChildren(svg);
  return element;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeFeeds(rss) {
  return {
    max_entries_per_feed: rss.max_entries_per_feed,
    feeds: rss.feeds.map((feed) => ({
      name: feed.name,
      feed_name_display: feed.feed_name_display,
      url: feed.url,
      keywords: feed.keywords && feed.keywords.length ? [...feed.keywords] : null,
    })),
  };
}

/** 初期値と同じものは送らず、変えた部分だけを保存する(TOML を直したときに反映されるように)。 */
function buildSettingsPayload(working, defaults, rssServices) {
  // 既定(既定でオフの一覧 #94 以外はオン)と違うものだけを保存する
  const offByDefault = new Set(defaults.disabled_by_default || []);
  const collectors = {};
  for (const [name, enabled] of Object.entries(working.collectors)) {
    if (enabled === offByDefault.has(name)) {
      collectors[name] = { enabled };
    }
  }
  const rss = {};
  for (const service of rssServices) {
    const current = working.rss[service];
    const initial = defaults.rss?.[service];
    if (current && (!initial || JSON.stringify(normalizeFeeds(current)) !== JSON.stringify(normalizeFeeds(initial)))) {
      rss[service] = normalizeFeeds(current);
    }
  }
  return { version: 1, collectors, rss };
}

function feedIdFrom(url, existing) {
  let base = "feed";
  try {
    const parsed = new URL(url);
    base = `${parsed.hostname}${parsed.pathname}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "feed";
  } catch {
    // URL として読めないときは feed のままにし、保存時の検証で知らせる
  }
  let candidate = base;
  for (let suffix = 2; existing.has(candidate); suffix += 1) {
    candidate = `${base}-${suffix}`;
  }
  return candidate;
}

function startSettings() {
  const node = document.getElementById("settings-state");
  if (!node) {
    return;
  }
  const state = JSON.parse(node.textContent);
  const $ = (id) => document.getElementById(id);
  const el = {
    collectorList: $("collector-list"),
    service: $("rss-service"),
    limit: $("rss-limit"),
    reset: $("rss-reset"),
    feedList: $("feed-list"),
    addForm: $("feed-add"),
    addName: $("feed-add-name"),
    addUrl: $("feed-add-url"),
    addOpen: $("feed-add-open"),
    addCancel: $("feed-add-cancel"),
    filter: $("feed-filter"),
    filterEmpty: $("feed-filter-empty"),
    empty: $("settings-empty"),
    saveBar: $("save-bar"),
    saveMessage: $("save-message"),
    cancel: $("save-cancel"),
    submit: $("save-submit"),
  };
  const defaults = state.defaults;
  if (!defaults || !Array.isArray(defaults.collectors)) {
    document.querySelectorAll(".settings-card:not(#preferences)").forEach((card) => {
      card.hidden = true;
    });
    el.empty.hidden = false;
    return;
  }
  const saved = state.settings || {};
  // タブの並びは国内・海外・論文の順(ホームやメニューと同じ)
  const groupRank = (service) => {
    const rank = (state.tab_group_order || []).indexOf(state.tab_meta[service]?.group);
    return rank < 0 ? 99 : rank;
  };
  const rssServices = state.rss_services
    .filter((service) => defaults.rss?.[service])
    .sort((a, b) => groupRank(a) - groupRank(b));
  const label = (name) => state.tab_meta[name]?.label || name;

  let working = {
    collectors: Object.fromEntries(
      defaults.collectors.map((name) => [
        name,
        saved.collectors?.[name]?.enabled ?? !(defaults.disabled_by_default || []).includes(name),
      ]),
    ),
    rss: Object.fromEntries(rssServices.map((service) => [service, clone(saved.rss?.[service] || defaults.rss[service])])),
  };
  let baseline = JSON.stringify(working);
  let currentService = rssServices.includes("jp_tech_news") ? "jp_tech_news" : rssServices[0];
  // 開いているフィード(feed.name)。1 つだけ開く(#92)
  let openFeed = null;
  let filterText = "";

  function isDirty() {
    return JSON.stringify(working) !== baseline;
  }

  function updateSaveBar(message) {
    const dirty = isDirty();
    el.saveBar.hidden = !dirty && !message;
    el.saveMessage.textContent = message || (dirty ? "未保存の変更があります。保存すると次回の収集から使われます。" : "");
    el.submit.disabled = !dirty;
    el.cancel.disabled = !dirty;
  }

  function collectorRow(name) {
    const row = document.createElement("div");
    row.className = "collector-row";
    const info = document.createElement("div");
    info.className = "collector-info";
    const title = document.createElement("span");
    title.className = "collector-name";
    title.textContent = label(name);
    const desc = document.createElement("span");
    desc.className = "collector-desc";
    desc.textContent = state.tab_meta[name]?.description || name;
    info.append(title, desc);
    if ((defaults.disabled_by_default || []).includes(name)) {
      const note = document.createElement("span");
      note.className = "collector-note";
      note.textContent = "いまは収集する方法が無いため、既定でオフにしています";
      info.append(note);
    }
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "switch";
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-checked", String(working.collectors[name]));
    toggle.setAttribute("aria-label", `${label(name)} を収集する`);
    toggle.addEventListener("click", () => {
      working.collectors[name] = !working.collectors[name];
      renderCollectors();
      updateSaveBar();
    });
    row.append(info, toggle);
    return row;
  }

  /** 国内・海外・論文に分けて並べる(#92)。分類の無いタブは最後にまとめる。 */
  function renderCollectors() {
    const order = state.tab_group_order || ["国内", "海外", "論文"];
    const groups = [...order, "その他"].map((group) => ({
      group,
      names: defaults.collectors.filter((name) => (order.includes(state.tab_meta[name]?.group) ? state.tab_meta[name].group : "その他") === group),
    }));
    el.collectorList.replaceChildren(
      ...groups
        .filter(({ names }) => names.length > 0)
        .map(({ group, names }) => {
          const section = document.createElement("div");
          section.className = "collector-group";
          const heading = document.createElement("h3");
          heading.className = "collector-group-title";
          const on = names.filter((name) => working.collectors[name]).length;
          heading.textContent = `${group}`;
          const count = document.createElement("span");
          count.className = "collector-group-count";
          count.textContent = `${names.length} 中 ${on} を収集`;
          heading.append(count);
          section.append(heading, ...names.map(collectorRow));
          return section;
        }),
    );
  }

  function renderServiceSelect() {
    el.service.replaceChildren(
      ...rssServices.map((service) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "segment-item";
        button.setAttribute("role", "tab");
        button.setAttribute("aria-selected", String(service === currentService));
        const name = document.createElement("span");
        name.textContent = label(service);
        const count = document.createElement("span");
        count.className = "segment-count";
        count.textContent = String(working.rss[service].feeds.length);
        button.append(name, count);
        button.addEventListener("click", () => {
          currentService = service;
          openFeed = null;
          renderServiceSelect();
          renderFeeds();
        });
        return button;
      }),
    );
  }

  function keywordChip(feed, keyword) {
    const chip = document.createElement("span");
    chip.className = "keyword-chip";
    chip.append(keyword);
    const remove = document.createElement("button");
    remove.type = "button";
    makeIconButton(remove, "close", `${keyword} を削除`);
    remove.classList.add("is-small");
    remove.addEventListener("click", () => {
      feed.keywords = (feed.keywords || []).filter((word) => word !== keyword);
      renderFeeds();
      updateSaveBar();
    });
    chip.append(remove);
    return chip;
  }

  function textInput(labelText, value, type, onChange) {
    const wrapper = document.createElement("label");
    wrapper.className = "settings-field";
    wrapper.append(labelText);
    const input = document.createElement("input");
    input.type = type;
    input.value = value;
    input.maxLength = type === "url" ? 500 : 80;
    input.addEventListener("input", () => {
      onChange(input.value);
      updateSaveBar();
    });
    wrapper.append(input);
    return wrapper;
  }

  function hostOf(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, "");
    } catch {
      return url;
    }
  }

  function matchesFilter(feed) {
    const words = filterText.toLowerCase().split(/\s+/).filter(Boolean);
    const text = `${feed.feed_name_display} ${feed.url} ${(feed.keywords || []).join(" ")}`.toLowerCase();
    return words.every((word) => text.includes(word));
  }

  /** 閉じているときの 1 行。表示名・サイト・キーワードの要約(先頭 3 つ + 残りの数)。 */
  function feedSummary(feed, isOpen) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "feed-summary";
    button.setAttribute("aria-expanded", String(isOpen));
    const text = document.createElement("span");
    text.className = "feed-summary-text";
    const name = document.createElement("span");
    name.className = "feed-name";
    name.textContent = feed.feed_name_display || "(名前なし)";
    const host = document.createElement("span");
    host.className = "feed-host";
    host.textContent = hostOf(feed.url);
    text.append(name, host);
    const keywords = document.createElement("span");
    keywords.className = "feed-keywords-preview";
    const list = feed.keywords || [];
    if (list.length === 0) {
      keywords.classList.add("is-all");
      keywords.textContent = "すべての記事";
    } else {
      keywords.append(
        ...list.slice(0, 3).map((word) => {
          const chip = document.createElement("span");
          chip.className = "keyword-mini";
          chip.textContent = word;
          return chip;
        }),
      );
      if (list.length > 3) {
        const more = document.createElement("span");
        more.className = "keyword-more";
        more.textContent = `+${list.length - 3}`;
        keywords.append(more);
      }
    }
    const chevron = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    chevron.setAttribute("width", "18");
    chevron.setAttribute("height", "18");
    chevron.setAttribute("viewBox", "0 0 24 24");
    chevron.setAttribute("aria-hidden", "true");
    chevron.classList.add("feed-chevron");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", "#icon-chevronRight");
    chevron.append(use);
    button.append(text, keywords, chevron);
    button.addEventListener("click", () => {
      openFeed = isOpen ? null : feed.name;
      renderFeeds();
    });
    return button;
  }

  function feedEditor(rss, feed, index) {
    const editor = document.createElement("div");
    editor.className = "feed-editor";
    const fields = document.createElement("div");
    fields.className = "feed-fields";
    fields.append(
      textInput("表示名", feed.feed_name_display, "text", (value) => {
        feed.feed_name_display = value;
        editor.parentElement.querySelector(".feed-name").textContent = value || "(名前なし)";
      }),
      textInput("RSS の URL", feed.url, "url", (value) => {
        feed.url = value;
        editor.parentElement.querySelector(".feed-host").textContent = hostOf(value);
      }),
    );

    const words = document.createElement("div");
    words.className = "keyword-list";
    const caption = document.createElement("span");
    caption.className = "keyword-caption";
    caption.textContent = "キーワード";
    words.append(caption, ...(feed.keywords || []).map((keyword) => keywordChip(feed, keyword)));
    if (!feed.keywords || feed.keywords.length === 0) {
      const none = document.createElement("span");
      none.className = "keyword-none";
      none.textContent = "なし(すべての記事を要約)";
      words.append(none);
    }
    const add = document.createElement("input");
    add.type = "text";
    add.className = "keyword-input";
    add.placeholder = "+ キーワードを追加(Enter)";
    add.maxLength = 60;
    add.setAttribute("aria-label", `${feed.feed_name_display} にキーワードを追加`);
    add.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing) {
        return;
      }
      event.preventDefault();
      const word = add.value.trim();
      if (word && !(feed.keywords || []).includes(word)) {
        feed.keywords = [...(feed.keywords || []), word];
        renderFeeds();
        updateSaveBar();
        el.feedList.querySelector(".feed-item.is-open .keyword-input")?.focus();
      }
    });
    words.append(add);

    const actions = document.createElement("div");
    actions.className = "feed-editor-actions";
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "danger-button";
    makeIconButton(remove, "trash", "このフィードを削除");
    remove.disabled = rss.feeds.length <= 1;
    if (remove.disabled) {
      remove.title = "フィードは 1 つ以上必要です";
    }
    remove.addEventListener("click", () => {
      rss.feeds.splice(index, 1);
      openFeed = null;
      renderServiceSelect();
      renderFeeds();
      updateSaveBar();
    });
    const done = document.createElement("button");
    done.type = "button";
    done.className = "text-button";
    done.textContent = "閉じる";
    done.addEventListener("click", () => {
      openFeed = null;
      renderFeeds();
    });
    actions.append(remove, done);
    editor.append(fields, words, actions);
    return editor;
  }

  function renderFeeds() {
    const rss = working.rss[currentService];
    el.limit.value = String(rss.max_entries_per_feed);
    const items = rss.feeds
      .map((feed, index) => ({ feed, index }))
      .filter(({ feed }) => feed.name === openFeed || matchesFilter(feed))
      .map(({ feed, index }) => {
        const isOpen = feed.name === openFeed;
        const item = document.createElement("li");
        item.className = `feed-item${isOpen ? " is-open" : ""}`;
        item.append(feedSummary(feed, isOpen));
        if (isOpen) {
          item.append(feedEditor(rss, feed, index));
        }
        return item;
      });
    el.feedList.replaceChildren(...items);
    el.filterEmpty.hidden = items.length > 0;
  }

  function setAddOpen(open) {
    el.addForm.hidden = !open;
    el.addOpen.hidden = open;
    el.addOpen.setAttribute("aria-expanded", String(open));
    if (open) {
      el.addName.focus();
    }
  }

  function render() {
    renderCollectors();
    renderServiceSelect();
    renderFeeds();
    updateSaveBar();
  }

  el.filter.addEventListener("input", () => {
    filterText = el.filter.value;
    renderFeeds();
  });
  el.addOpen.addEventListener("click", () => setAddOpen(true));
  el.addCancel.addEventListener("click", () => {
    el.addForm.reset();
    setAddOpen(false);
  });
  el.limit.addEventListener("input", () => {
    working.rss[currentService].max_entries_per_feed = Number(el.limit.value);
    updateSaveBar();
  });
  el.reset.addEventListener("click", () => {
    working.rss[currentService] = clone(defaults.rss[currentService]);
    openFeed = null;
    renderServiceSelect();
    renderFeeds();
    updateSaveBar();
  });
  el.addForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const rss = working.rss[currentService];
    const url = el.addUrl.value.trim();
    const name = el.addName.value.trim();
    if (!url || !name) {
      return;
    }
    if (rss.feeds.some((feed) => feed.url === url)) {
      updateSaveBar("同じ URL のフィードがすでにあります。");
      return;
    }
    const id = feedIdFrom(url, new Set(rss.feeds.map((feed) => feed.name)));
    rss.feeds.push({ name: id, feed_name_display: name, url, keywords: null });
    el.addForm.reset();
    setAddOpen(false);
    // 足したフィードを開いて、続けてキーワードを入れられるようにする
    openFeed = id;
    renderServiceSelect();
    renderFeeds();
    updateSaveBar();
  });
  el.cancel.addEventListener("click", () => {
    working = JSON.parse(baseline);
    render();
  });
  el.submit.addEventListener("click", async () => {
    el.submit.disabled = true;
    el.saveMessage.textContent = "保存しています…";
    try {
      const response = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildSettingsPayload(working, defaults, rssServices)),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload.detail || `保存できませんでした(${response.status})`);
      }
      baseline = JSON.stringify(working);
      updateSaveBar("保存しました。次回の収集から使われます。");
    } catch (error) {
      el.submit.disabled = false;
      el.saveMessage.textContent = error instanceof Error ? error.message : "保存できませんでした。";
    }
  });
  window.addEventListener("beforeunload", (event) => {
    if (isDirty()) {
      event.preventDefault();
    }
  });

  render();
}

if (typeof window !== "undefined") {
  window.__nookSettingsTestHooks = { buildSettingsPayload, feedIdFrom, normalizeFeeds };
  document.addEventListener("DOMContentLoaded", startSettings);
}
