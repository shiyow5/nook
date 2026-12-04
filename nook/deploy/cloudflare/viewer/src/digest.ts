// その日のまとめ(#86)。その日の全記事から「今日の 5 本」「話題のまとめ」「今日の深掘り」と、
// 記事ごとの「一言でいうと」「なぜ大事か」「タグ」を Gemini で作り、R2 に保存する。
// 呼び出しは 1 回の収集につき、全体を見る 1 回とタブごとの 1 回ずつ。作ったものは作り直さない。
import { UpstreamError } from "./chat";
import { displayLabel, TAB_GROUP_ORDER, tabMeta, type ViewerPage } from "./content";
import type { FetchFn } from "./env";
import { leadText } from "./home";
import { matchesWord } from "./preferences";
import { generateJson } from "./study";

/** まとめの呼び名。収集は毎朝なので「今日」(週 1 回の収集のころは「今週」、#87)。 */
export const DIGEST_PERIOD_LABEL = "今日";
export const DIGEST_PICKS = 5;
/** AI には多めに順位をつけさせ、1 つのタブから選ぶのは 2 本までにする(偏り防止)。 */
const PICK_CANDIDATES = 10;
const MAX_PICKS_PER_TAB = 2;
const MAX_STORIES = 6;
/** 1 つの話題に並べる記事の上限。 */
const MAX_STORY_ITEMS = 8;
const MAX_TAGS = 3;
const OVERVIEW_LEAD_CHARS = 160;
const TAB_LEAD_CHARS = 600;
/** 作っている最中の印。これより古い印は、途中で止まったものとみなして作り直す。 */
const LOCK_TTL_MS = 3 * 60 * 1000;
/** 作るのに失敗したあと、作り直さずに待つ時間。開くたびに Gemini を呼び続けないため。 */
const FAILURE_COOLDOWN_MS = 15 * 60 * 1000;
/** Gemini の 1 回の呼び出しを打ち切る時間。 */
const DIGEST_CALL_TIMEOUT_MS = 25_000;
/** 日本語の文章を 1 分で読める字数の目安。 */
const CHARS_PER_MINUTE = 500;

export type DigestNote = { gist: string; why: string; tags: string[] };
export type DigestPick = { key: string; reason: string };
/** event は同じ発表・出来事、trend はいくつもの記事が扱った流れ(#86)。 */
export type StoryKind = "event" | "trend";
export type DigestStory = { title: string; summary: string; keys: string[]; kind?: StoryKind };
export type Digest = {
  version: 1;
  day: string;
  generatedAt: string;
  /** まとめを作ったときの記事の一覧。記事が増えたら足りない分を作り直す。 */
  keys: string[];
  picks: DigestPick[];
  deepDive: DigestPick | null;
  stories: DigestStory[];
  notes: Record<string, DigestNote>;
};

export type DigestStatus = "ready" | "pending" | "unavailable";

/**
 * 5 本を読み手に寄せるための材料(#86)。設定画面の興味のある語・隠す話題と、
 * 最近開いた記事・ブックマークした記事。まとめを作った時点のものを使う(後から変えても作り直さない)。
 */
export type ReaderContext = {
  interests: string[];
  mutes: string[];
  /** 最近開いた記事のタブごとの本数(多い順)。 */
  tabCounts: { label: string; count: number }[];
  recentTitles: string[];
  bookmarkTitles: string[];
};

export const EMPTY_READER: ReaderContext = { interests: [], mutes: [], tabCounts: [], recentTitles: [], bookmarkTitles: [] };

/** 人気の順に並んでいるタブ(collector がスコアや票の順で書き出す、#85)。タブ内の順位を人気の目安として渡す。 */
const RANKED_TABS: ReadonlySet<string> = new Set([
  "hacker_news",
  "github_trending",
  "paper_summarizer",
  "product_hunt",
  "reddit_explorer",
]);
const POPULARITY_PATTERN = /<strong>(Score|Stars|Votes)<\/strong>\s*:\s*([\d,]+)/i;
const POPULARITY_LABELS: Record<string, string> = { score: "HN のポイント", stars: "GitHub のスター", votes: "票" };

export function articleKey(appName: string, articleId: string): string {
  return `${appName}:${articleId}`;
}

export function splitArticleKey(key: string): { appName: string; articleId: string } {
  const index = key.indexOf(":");
  return { appName: key.slice(0, index), articleId: key.slice(index + 1) };
}

export function digestKey(day: string): string {
  return `_state/digest/${day}.json`;
}

function lockKey(day: string): string {
  return `_state/digest/${day}.lock`;
}

/** 本文の長さから読む時間(分)を出す。最低 1 分。 */
export function readingMinutes(html: string): number {
  const chars = html.replace(/<[^>]+>/g, "").replace(/\s+/g, "").length;
  return Math.max(1, Math.round(chars / CHARS_PER_MINUTE));
}

type DigestItem = {
  key: string;
  appName: string;
  label: string;
  title: string;
  html: string;
  /** 人気の目安(「HN のポイント 688、タブ内 1/15 位」など)。数字の無いタブは null。 */
  popularity: string | null;
};

/** 記事の人気の目安を、本文の Score / Stars / Votes とタブ内の順位から作る。 */
export function popularityOf(appName: string, html: string, rank: number, total: number): string | null {
  const parts: string[] = [];
  const match = POPULARITY_PATTERN.exec(html);
  if (match) {
    parts.push(`${POPULARITY_LABELS[match[1].toLowerCase()]} ${match[2]}`);
  }
  if (RANKED_TABS.has(appName)) {
    parts.push(`タブ内 ${rank}/${total} 位`);
  }
  return parts.length ? parts.join("、") : null;
}

function digestItems(page: ViewerPage): DigestItem[] {
  return page.appNames.flatMap((appName) =>
    (page.articles[appName] ?? []).map((article, index, all) => ({
      key: articleKey(appName, article.articleId),
      appName,
      label: displayLabel(appName),
      title: article.title,
      html: article.html,
      popularity: popularityOf(appName, article.html, index + 1, all.length),
    })),
  );
}

export async function readDigest(bucket: R2Bucket, day: string): Promise<Digest | null> {
  const object = await bucket.get(digestKey(day));
  if (!object) {
    return null;
  }
  try {
    const value = (await object.json()) as Digest;
    return value && value.version === 1 && Array.isArray(value.keys) ? value : null;
  } catch {
    return null;
  }
}

/** まとめに入っていない記事があるか(タブの再取得などで記事が増えたとき)。 */
export function isDigestStale(digest: Digest, page: ViewerPage): boolean {
  const known = new Set(digest.keys);
  return digestItems(page).some((item) => !known.has(item.key));
}

const PICK_SCHEMA = {
  type: "OBJECT",
  properties: { id: { type: "STRING" }, reason: { type: "STRING" } },
  required: ["id", "reason"],
};

const OVERVIEW_SCHEMA = {
  type: "OBJECT",
  properties: {
    picks: { type: "ARRAY", items: PICK_SCHEMA },
    deep_dive: PICK_SCHEMA,
  },
  required: ["picks", "deep_dive"],
};

const STORIES_SCHEMA = {
  type: "OBJECT",
  properties: {
    stories: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          kind: { type: "STRING", enum: ["event", "trend"] },
          ids: { type: "ARRAY", items: { type: "STRING" } },
          title: { type: "STRING" },
          summary: { type: "STRING" },
        },
        required: ["kind", "ids", "title", "summary"],
        propertyOrdering: ["kind", "ids", "title", "summary"],
      },
    },
  },
  required: ["stories"],
};

const NOTES_SCHEMA = {
  type: "OBJECT",
  properties: {
    articles: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          id: { type: "STRING" },
          gist: { type: "STRING" },
          why: { type: "STRING" },
          tags: { type: "ARRAY", items: { type: "STRING" } },
        },
        required: ["id", "gist", "why", "tags"],
      },
    },
  },
  required: ["articles"],
};

export type OverviewItem = {
  id: string;
  group: string;
  label: string;
  title: string;
  lead: string;
  popularity: string | null;
};

function readerSection(reader: ReaderContext): string {
  const lines = [
    reader.interests.length ? `- 興味のある語: ${reader.interests.join("、")}` : "",
    reader.tabCounts.length
      ? `- 最近よく開くタブ: ${reader.tabCounts.map((tab) => `${tab.label} ${tab.count} 本`).join("、")}`
      : "",
    reader.bookmarkTitles.length ? `- ブックマークした記事:\n${reader.bookmarkTitles.map((title) => `  - ${title}`).join("\n")}` : "",
    reader.recentTitles.length ? `- 最近開いた記事:\n${reader.recentTitles.map((title) => `  - ${title}`).join("\n")}` : "",
  ].filter(Boolean);
  return lines.length ? lines.join("\n") : "- まだ手がかりはありません";
}

export function buildOverviewPrompt(items: OverviewItem[], reader: ReaderContext = EMPTY_READER): string {
  return `あなたはソフトウェアエンジニア向けの技術ニュースの編集者で、1 人の読者のために${DIGEST_PERIOD_LABEL}の記事を選びます。次の記事一覧から、日本語で次の 2 つを選んでください。

- picks: ${DIGEST_PERIOD_LABEL}読むべき記事を、読むべき順に ${PICK_CANDIDATES} 本。次の 3 つを合わせて判断してください
  1. 記事そのものの重要さ: 影響の大きさ、新しさ、実務への役立ち方
  2. 人気: 角かっこの後ろの「人気」(HN のポイント、GitHub のスター、票、タブ内の順位)。多くの人が注目した記事を重く見ます。人気の数字はタブによって桁が違うので、同じタブの中での高さで比べてください
  3. 読者に合うか: 下の「読者の手がかり」の興味のある語や、最近開いた・ブックマークした記事に近い話題を優先します。ただし上位 ${DIGEST_PICKS} 本のうち少なくとも 2 本は、読者の興味の外でも${DIGEST_PERIOD_LABEL}知っておくべき重要な記事にして、視野が狭くならないようにしてください
  同じ話題から 2 本選ばないでください。${PICK_CANDIDATES} 本には、丸かっこの最初にある分類(国内・海外・論文)の記事を少なくとも 1 本ずつ入れ、上位 ${DIGEST_PICKS} 本にも各分類が入るように並べてください。丸かっこの中のタブ(News・HN・GitHub・Papers・arXiv など)もなるべく散らしてください。reason は「なぜ読むべきか」を 40 字以内で書いてください。読者の興味に合わせて選んだ記事はそのことが分かるように書きますが、興味のある語を挙げるのは、記事が実際にその語の話題を扱っているときだけにしてください
- deep_dive: 演習やケーススタディで深く学ぶのに向いた記事を 1 本。仕組みや設計の判断が書かれていて、自分で手を動かして確かめられるものを選び、読者の興味に近いものを優先してください。reason は 60 字以内

id は一覧の角かっこの中の値をそのまま使ってください。

[読者の手がかり]
${readerSection(reader)}

[記事一覧]
${items.map((item) => `[${item.id}] (${item.group === item.label ? item.group : `${item.group}・${item.label}`}${item.popularity ? `、人気: ${item.popularity}` : ""}) ${item.title} — ${item.lead}`).join("\n")}`;
}

export function buildNotesPrompt(label: string, items: { id: string; title: string; lead: string }[]): string {
  return `次は技術ニュースの「${label}」に載った記事の要約です。記事ごとに、日本語で次を書いてください。

- gist: 一言でいうと何の記事か。40 字以内で、結論を先に書く
- why: エンジニアにとってなぜ大事か、何に役立つか。50 字以内。記事に書かれていないことは断定しない
- tags: その記事の分野を表す短い一般的な語を 1〜${MAX_TAGS} 個。記事の中身から考え、中身と関係のない語は入れない。製品名や会社名ではなく、分野の名前(言語名、技術分野、業界など)にする。「AI」「人工知能」「技術」のように広すぎてほとんどの記事に当てはまる語は使わず、「LLM」「AIエージェント」「AIコーディング」「データセンター」のように 1 段具体的にする。同じ意味の語は表記をそろえる

id は角かっこの中の値をそのまま使い、すべての記事について書いてください。

${items.map((item) => `[${item.id}] ${item.title}\n${item.lead}`).join("\n\n")}`;
}

export type StoryItem = { id: string; label: string; title: string; gist: string; tags: string[] };

export function buildStoriesPrompt(items: StoryItem[]): string {
  return `次は技術ニュースの${DIGEST_PERIOD_LABEL}の記事一覧です(角かっこは id、丸かっこはタブ、その後に題名、一言要約、タグ)。読者が「${DIGEST_PERIOD_LABEL}は何が話題だったか」を数分でつかめるよう、記事を話題ごとにまとめてください。

- stories: 話題を ${MAX_STORIES - 2}〜${MAX_STORIES} 個。記事の多い話題から順に並べる
  - kind: 同じ発表・出来事・事件を複数の記事が扱っているなら event、別々の出来事だが同じ流れ(例: AI エージェントの実務での使い方、データセンターと電力)を多くの記事が扱っているなら trend
  - ids: その話題の記事を 2〜${MAX_STORY_ITEMS} 本。event は 2 本から、trend は 3 本以上にする。1 本の記事は 1 つの話題にだけ入れる。なるべく複数のタブにまたがる話題を選ぶ
  - title: 話題を 25 字以内。「AI」のような広すぎる題にせず、何の話かが分かるようにする
  - summary: まとめた記事から分かることを 100 字以内。個々の記事の紹介ではなく、全体として何が起きているかを書く。記事に書かれていないことは断定しない

id は角かっこの中の値をそのまま使ってください。

${items.map((item) => `[${item.id}] (${item.label}) ${item.title} — ${item.gist}${item.tags.length ? ` [${item.tags.join(", ")}]` : ""}`).join("\n")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function groupOf(key: string): string {
  return tabMeta(splitArticleKey(key).appName).group;
}

/**
 * 5 本を選ぶ。まず国内・海外・論文のそれぞれから AI の順位がいちばん高い記事を 1 本ずつ入れ(#98)、
 * 残りを順位の高い順に、1 つのタブから 2 本までで埋める。AI の順位に無い分類は、fallbacks
 * (その分類で先頭の記事)を理由なしで入れる(画面は一言要約の「なぜ大事か」を出す)。並びは AI の順位の順。
 */
export function selectPicks(ranked: DigestPick[], fallbacks: string[] = []): DigestPick[] {
  const required = TAB_GROUP_ORDER.flatMap((group): DigestPick[] => {
    const best = ranked.find((pick) => groupOf(pick.key) === group);
    if (best) {
      return [best];
    }
    const fallback = fallbacks.find((key) => groupOf(key) === group);
    return fallback ? [{ key: fallback, reason: "" }] : [];
  });
  const chosen = [...required];
  const counts = new Map<string, number>();
  for (const pick of chosen) {
    const tab = splitArticleKey(pick.key).appName;
    counts.set(tab, (counts.get(tab) ?? 0) + 1);
  }
  const has = (pick: DigestPick) => chosen.some((other) => other.key === pick.key);
  for (const pick of ranked) {
    const tab = splitArticleKey(pick.key).appName;
    if (chosen.length < DIGEST_PICKS && !has(pick) && (counts.get(tab) ?? 0) < MAX_PICKS_PER_TAB) {
      chosen.push(pick);
      counts.set(tab, (counts.get(tab) ?? 0) + 1);
    }
  }
  // 1 タブ 2 本の制限で埋まらなければ、制限を外して順位の順に足す
  for (const pick of ranked) {
    if (chosen.length < DIGEST_PICKS && !has(pick)) {
      chosen.push(pick);
    }
  }
  const rank = (pick: DigestPick) => {
    const index = ranked.findIndex((other) => other.key === pick.key);
    return index < 0 ? ranked.length : index;
  };
  return [...chosen].sort((a, b) => rank(a) - rank(b)).slice(0, DIGEST_PICKS);
}

/** 全体を見る呼び出しの出力を検証する。知らない id や重複は捨てる。 */
export function parseOverview(
  value: unknown,
  ids: Map<string, string>,
  fallbacks: string[] = [],
): Pick<Digest, "picks" | "deepDive"> {
  if (!isRecord(value) || !Array.isArray(value.picks)) {
    throw new UpstreamError("まとめの出力の形式が正しくありません");
  }
  const toPick = (raw: unknown, max: number): DigestPick | null => {
    if (!isRecord(raw) || typeof raw.id !== "string") {
      return null;
    }
    const key = ids.get(raw.id.trim());
    const reason = text(raw.reason, max);
    return key && reason ? { key, reason } : null;
  };
  const picks = selectPicks(
    value.picks
      .map((raw) => toPick(raw, 80))
      .filter((pick): pick is DigestPick => pick !== null)
      .filter((pick, index, all) => all.findIndex((other) => other.key === pick.key) === index),
    fallbacks,
  );
  if (picks.length === 0) {
    throw new UpstreamError("まとめの出力に記事がありません");
  }
  return { picks, deepDive: toPick(value.deep_dive, 120) };
}

/** 話題のまとめの出力を検証する。知らない id は捨て、同じ記事は先に出た話題にだけ入れる。 */
export function parseStories(value: unknown, ids: Map<string, string>): DigestStory[] {
  if (!isRecord(value) || !Array.isArray(value.stories)) {
    throw new UpstreamError("話題のまとめの出力の形式が正しくありません");
  }
  const used = new Set<string>();
  return value.stories
    .flatMap((raw): DigestStory[] => {
      if (!isRecord(raw) || !Array.isArray(raw.ids)) {
        return [];
      }
      const keys = [...new Set(raw.ids.map((id) => (typeof id === "string" ? ids.get(id.trim()) : undefined)))]
        .filter((key): key is string => key !== undefined && !used.has(key))
        .slice(0, MAX_STORY_ITEMS);
      const title = text(raw.title, 40);
      const summary = text(raw.summary, 200);
      const kind: StoryKind = raw.kind === "event" ? "event" : "trend";
      if (keys.length < 2 || !title || !summary) {
        return [];
      }
      for (const key of keys) {
        used.add(key);
      }
      return [{ title, summary, keys, kind }];
    })
    .slice(0, MAX_STORIES);
}

/** タブごとの呼び出しの出力を検証する。足りない記事はそのまま(一言なしで表示する)。 */
export function parseNotes(value: unknown, ids: Map<string, string>): Record<string, DigestNote> {
  if (!isRecord(value) || !Array.isArray(value.articles)) {
    throw new UpstreamError("一言要約の出力の形式が正しくありません");
  }
  const entries = value.articles.flatMap((raw): [string, DigestNote][] => {
    if (!isRecord(raw) || typeof raw.id !== "string") {
      return [];
    }
    const key = ids.get(raw.id.trim());
    const gist = text(raw.gist, 80);
    const why = text(raw.why, 100);
    const tags = (Array.isArray(raw.tags) ? raw.tags : [])
      .map((tag) => text(tag, 24))
      .filter((tag): tag is string => tag !== null)
      .slice(0, MAX_TAGS);
    return key && gist && why ? [[key, { gist, why, tags: [...new Set(tags)] }]] : [];
  });
  return Object.fromEntries(entries);
}

export type DigestLlm = { apiKey: string; llmModel: string; fetchFn: FetchFn };

/**
 * まとめを作る。前のまとめ(previous)があれば、まだ一言要約のない記事のタブだけ作り直す。
 * 全体を見る呼び出しが失敗したら例外にする(保存しない)。タブごとの失敗は、そのタブを一言なしにする。
 */
export async function generateDigest(args: {
  page: ViewerPage;
  previous: Digest | null;
  now: Date;
  llm: DigestLlm;
  reader?: ReaderContext;
  onWarning?: (fields: Record<string, unknown>) => void;
}): Promise<Digest> {
  const items = digestItems(args.page);
  const ids = new Map(items.map((item, index) => [`a${index + 1}`, item.key]));
  const idOf = new Map([...ids].map(([id, key]) => [key, id]));
  const reader = args.reader ?? EMPTY_READER;
  // 隠す話題に当たる記事は、5 本と深掘りの候補に入れない
  const unmuted = items.filter((item) => !reader.mutes.some((word) => matchesWord({ title: item.title }, word)));
  // すべて隠す話題に当たるときは、隠す話題を無視して選ぶ(候補が空だと毎回失敗するため)
  const candidates = unmuted.length > 0 ? unmuted : items;
  const overview = generateJson({
    prompt: buildOverviewPrompt(
      candidates.map((item) => ({
        id: idOf.get(item.key) ?? "",
        group: tabMeta(item.appName).group,
        label: item.label,
        title: item.title,
        lead: leadText(item.html, OVERVIEW_LEAD_CHARS),
        popularity: item.popularity,
      })),
      reader,
    ),
    schema: OVERVIEW_SCHEMA,
    ...args.llm,
    timeoutMs: DIGEST_CALL_TIMEOUT_MS,
  }).then((value) => parseOverview(value, ids, candidates.map((item) => item.key)));

  const previousNotes = args.previous?.notes ?? {};
  const tabsToWrite = args.page.appNames.filter((appName) =>
    items.some((item) => item.appName === appName && !previousNotes[item.key]),
  );
  const written = Promise.all(
    tabsToWrite.map(async (appName) => {
      const tabItems = items.filter((item) => item.appName === appName);
      try {
        const value = await generateJson({
          prompt: buildNotesPrompt(
            displayLabel(appName),
            tabItems.map((item) => ({
              id: idOf.get(item.key) ?? "",
              title: item.title,
              lead: leadText(item.html, TAB_LEAD_CHARS),
            })),
          ),
          schema: NOTES_SCHEMA,
          ...args.llm,
          timeoutMs: DIGEST_CALL_TIMEOUT_MS,
        });
        return parseNotes(value, ids);
      } catch (error) {
        args.onWarning?.({ event: "digest_notes_failed", app: appName, error: String(error) });
        return {};
      }
    }),
  );
  // 話題のまとめは一言要約とタグを見てから作る(題名と冒頭だけより、まとまりを見つけやすい)
  const stories = written.then(async (written): Promise<{ notes: Record<string, DigestNote>; stories: DigestStory[] }> => {
    const notes: Record<string, DigestNote> = Object.assign({}, previousNotes, ...written);
    try {
      const value = await generateJson({
        prompt: buildStoriesPrompt(
          items.map((item) => ({
            id: idOf.get(item.key) ?? "",
            label: item.label,
            title: item.title,
            gist: notes[item.key]?.gist ?? leadText(item.html, OVERVIEW_LEAD_CHARS),
            tags: notes[item.key]?.tags ?? [],
          })),
        ),
        schema: STORIES_SCHEMA,
        ...args.llm,
        timeoutMs: DIGEST_CALL_TIMEOUT_MS,
      });
      return { notes, stories: parseStories(value, ids) };
    } catch (error) {
      args.onWarning?.({ event: "digest_stories_failed", error: String(error) });
      return { notes, stories: args.previous?.stories ?? [] };
    }
  });
  const [summary, grouped] = await Promise.all([overview, stories]);
  return {
    version: 1,
    day: args.page.date,
    generatedAt: args.now.toISOString(),
    keys: items.map((item) => item.key),
    ...summary,
    stories: grouped.stories,
    notes: grouped.notes,
  };
}

/**
 * まとめが無い、または記事が増えていれば作って保存する。ほかで作っている最中なら何もしない。
 * 戻り値は、作り終えた(または作る必要がなかった)ときのまとめ。
 */
export async function ensureDigest(args: {
  bucket: R2Bucket;
  page: ViewerPage;
  now: Date;
  llm: DigestLlm;
  /** 読み手の手がかり。まとめを作るときだけ要るので、作る直前に読む関数で受け取る。 */
  loadReader?: () => Promise<ReaderContext>;
  onWarning?: (fields: Record<string, unknown>) => void;
}): Promise<Digest | null> {
  const day = args.page.date;
  const previous = await readDigest(args.bucket, day);
  if (digestItems(args.page).length === 0 || (previous && !isDigestStale(previous, args.page))) {
    return previous;
  }
  const lock = await acquireLock(args.bucket, day, args.now);
  if (!lock) {
    return previous;
  }
  try {
    const reader = args.loadReader ? await args.loadReader() : EMPTY_READER;
    const digest = await generateDigest({ ...args, previous, reader });
    await args.bucket.put(digestKey(day), JSON.stringify(digest), {
      httpMetadata: { contentType: "application/json; charset=utf-8" },
    });
    await releaseLock(args.bucket, day, lock, null);
    return digest;
  } catch (error) {
    // 失敗したら印を残し、しばらく作り直さない(開くたびに Gemini を呼び続けないため)
    await releaseLock(args.bucket, day, lock, args.now);
    throw error;
  }
}

type LockBody = { token: string; startedAt: string; failedAt: string | null };
type HeldLock = { token: string; etag: string };

function parseLock(text: string): LockBody | null {
  try {
    const value = JSON.parse(text) as LockBody;
    return typeof value.token === "string" && typeof value.startedAt === "string" ? value : null;
  } catch {
    return null;
  }
}

/** 前の印がまだ有効か。作っている最中なら LOCK_TTL_MS、失敗したあとなら FAILURE_COOLDOWN_MS のあいだ有効。 */
function lockIsActive(body: LockBody | null, now: Date): boolean {
  if (!body) {
    return false;
  }
  const since = Date.parse(body.failedAt ?? body.startedAt);
  const ttl = body.failedAt ? FAILURE_COOLDOWN_MS : LOCK_TTL_MS;
  return Number.isFinite(since) && now.getTime() - since < ttl;
}

/**
 * 作る権利を取る。R2 の条件つき書き込みで、印が無いとき(または期限切れの印のまま変わっていないとき)だけ書けるので、
 * 同時に開いた複数のタブや cron が重ねて作ることはない。取れなければ null。
 */
async function acquireLock(bucket: R2Bucket, day: string, now: Date): Promise<HeldLock | null> {
  const token = crypto.randomUUID();
  const body = JSON.stringify({ token, startedAt: now.toISOString(), failedAt: null } satisfies LockBody);
  const created = await bucket.put(lockKey(day), body, { onlyIf: { etagDoesNotMatch: "*" } });
  if (created) {
    return { token, etag: created.etag };
  }
  const existing = await bucket.get(lockKey(day));
  if (!existing) {
    return null;
  }
  if (lockIsActive(parseLock(await existing.text()), now)) {
    return null;
  }
  const replaced = await bucket.put(lockKey(day), body, { onlyIf: { etagMatches: existing.etag } });
  return replaced ? { token, etag: replaced.etag } : null;
}

/** 自分の印のときだけ片付ける。失敗したとき(failedAt)は、消さずに失敗の印に書き換える。 */
async function releaseLock(bucket: R2Bucket, day: string, lock: HeldLock, failedAt: Date | null): Promise<void> {
  const current = await bucket.get(lockKey(day));
  if (!current || current.etag !== lock.etag) {
    return;
  }
  if (failedAt) {
    const body = parseLock(await current.text());
    await bucket.put(
      lockKey(day),
      JSON.stringify({ token: lock.token, startedAt: body?.startedAt ?? failedAt.toISOString(), failedAt: failedAt.toISOString() }),
      { onlyIf: { etagMatches: lock.etag } },
    );
  } else {
    await bucket.delete(lockKey(day));
  }
}

/** 画面に渡す状態。まとめがあれば ready、作れるなら pending(裏で作る)、鍵や記事が無ければ unavailable。 */
export function digestStatus(digest: Digest | null, hasApiKey: boolean, hasArticles: boolean): DigestStatus {
  if (digest) {
    return "ready";
  }
  return hasApiKey && hasArticles ? "pending" : "unavailable";
}
