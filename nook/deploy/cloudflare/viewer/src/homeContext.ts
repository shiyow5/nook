// ホーム・詳細画面・学習カレンダーが使う、週のまとめ(#86)まわりの読み込み。
// まとめが無い・古いときは、表示を待たせずに裏で作る(deps.background)。
import { displayLabel, latestArticleDay, loadViewerPage, type ViewerPage, viewerServiceNames } from "./content";
import {
  type Digest,
  type ReaderContext,
  digestStatus,
  ensureDigest,
  isDigestStale,
  readDigest,
  readingMinutes,
  splitArticleKey,
} from "./digest";
import { type FetchFn, logEvent, type NookEnv } from "./env";
import { viewedKeysOnDay } from "./history";
import { type HomeContext, practicePath } from "./home";
import { readPath } from "./menu";
import { countPracticeSessions } from "./practice";
import { listPreferences } from "./preferences";

type Background = ((promise: Promise<unknown>) => void) | undefined;

/** 読み手の手がかりに使う期間と本数。 */
const READER_LOOKBACK_DAYS = 60;
const READER_RECENT_TITLES = 20;
const READER_BOOKMARK_TITLES = 10;

/** 今週の 5 本を読み手に寄せるための手がかり(#86)。D1 の設定・履歴・ブックマークから作る。 */
export async function loadReaderContext(db: D1Database, now: Date): Promise<ReaderContext> {
  const since = new Date(now.getTime() - READER_LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const [preferences, counts, recent, bookmarks] = await Promise.all([
    listPreferences(db),
    db
      .prepare("SELECT app, COUNT(*) AS n FROM reading_history WHERE last_viewed_at >= ? GROUP BY app ORDER BY n DESC")
      .bind(since)
      .all<{ app: string; n: number }>(),
    db
      .prepare("SELECT title FROM reading_history WHERE last_viewed_at >= ? ORDER BY last_viewed_at DESC LIMIT ?")
      .bind(since, READER_RECENT_TITLES)
      .all<{ title: string }>(),
    db
      .prepare("SELECT title FROM favorites ORDER BY created_at DESC LIMIT ?")
      .bind(READER_BOOKMARK_TITLES)
      .all<{ title: string }>(),
  ]);
  return {
    interests: preferences.interest,
    mutes: preferences.mute,
    tabCounts: counts.results.map((row) => ({ label: displayLabel(row.app), count: row.n })),
    recentTitles: recent.results.map((row) => row.title),
    bookmarkTitles: bookmarks.results.map((row) => row.title),
  };
}

function llmArgs(env: NookEnv, fetchFn: FetchFn) {
  return env.GOOGLE_API_KEY ? { apiKey: env.GOOGLE_API_KEY, llmModel: env.LLM_MODEL, fetchFn } : null;
}

function hasArticles(page: ViewerPage): boolean {
  return page.appNames.some((name) => (page.articles[name]?.length ?? 0) > 0);
}

/** まとめが無い、または記事が増えていれば、裏で作る。鍵が無い・記事が無いときは何もしない。 */
export function scheduleDigest(args: {
  env: NookEnv;
  page: ViewerPage;
  digest: Digest | null;
  now: Date;
  fetchFn: FetchFn;
  background: Background;
}): void {
  const llm = llmArgs(args.env, args.fetchFn);
  if (!llm || !args.background || !hasArticles(args.page)) {
    return;
  }
  if (args.digest && !isDigestStale(args.digest, args.page)) {
    return;
  }
  args.background(
    ensureDigest({
      bucket: args.env.NOOK_BUCKET,
      page: args.page,
      now: args.now,
      llm,
      loadReader: () => loadReaderContext(args.env.DB, args.now),
      onWarning: (fields) => logEvent("warn", fields),
    }).catch((error) => logEvent("warn", { event: "digest_failed", day: args.page.date, error: String(error) })),
  );
}

export async function loadHomeContext(args: {
  env: NookEnv;
  page: ViewerPage;
  now: Date;
  fetchFn: FetchFn;
  background: Background;
}): Promise<HomeContext> {
  const { env, page } = args;
  // 既読や興味の読み込みに失敗しても、ホームは出す(それぞれ空として扱う)
  const fallback = <T>(name: string, value: T) => (error: unknown) => {
    logEvent("warn", { event: "home_context_failed", part: name, error: String(error) });
    return value;
  };
  const [digest, viewed, preferences] = await Promise.all([
    readDigest(env.NOOK_BUCKET, page.date),
    viewedKeysOnDay(env.DB, page.date).catch(fallback("viewed", new Set<string>())),
    listPreferences(env.DB).catch(fallback("preferences", { interest: [], mute: [] })),
  ]);
  scheduleDigest({ ...args, digest });
  const deep = digest?.deepDive ? splitArticleKey(digest.deepDive.key) : null;
  const deepDivePractice = deep
    ? await countPracticeSessions(env.DB, deep.appName, page.date, deep.articleId).catch(fallback("practice", 0))
    : 0;
  return {
    digest,
    digestStatus: digestStatus(digest, Boolean(env.GOOGLE_API_KEY), hasArticles(page)),
    viewed,
    preferences,
    deepDivePractice,
  };
}

export type ArticleDigestNote = { gist: string | null; why: string | null; minutes: number };

/** 詳細画面の本文の上に出す「一言でいうと」「なぜ大事か」と読む時間。app → article_id → 値。 */
export function digestNotesForPage(
  page: ViewerPage,
  digest: Digest | null,
): Record<string, Record<string, ArticleDigestNote>> {
  return Object.fromEntries(
    page.appNames.map((appName) => [
      appName,
      Object.fromEntries(
        (page.articles[appName] ?? []).map((article) => {
          const note = digest?.notes[`${appName}:${article.articleId}`];
          return [article.articleId, { gist: note?.gist ?? null, why: note?.why ?? null, minutes: readingMinutes(article.html) }];
        }),
      ),
    ]),
  );
}

export type CalendarDeepDive = {
  title: string;
  label: string;
  reason: string;
  href: string;
  practiceHref: string;
  practiced: boolean;
};

/** 学習カレンダーに出す、直近のまとめの「今週の深掘り」。まとめや記事が無ければ null。 */
export async function latestDeepDive(env: NookEnv, today: string): Promise<CalendarDeepDive | null> {
  const appNames = viewerServiceNames(env);
  const day = await latestArticleDay(env.NOOK_BUCKET, appNames, today);
  const digest = await readDigest(env.NOOK_BUCKET, day);
  if (!digest?.deepDive) {
    return null;
  }
  const { appName, articleId } = splitArticleKey(digest.deepDive.key);
  if (!appNames.includes(appName)) {
    return null;
  }
  const page = await loadViewerPage(env.NOOK_BUCKET, [appName], day);
  const article = page.articles[appName]?.find((item) => item.articleId === articleId);
  if (!article) {
    return null;
  }
  const href = readPath(appName, day, today, articleId);
  return {
    title: article.title,
    label: displayLabel(appName),
    reason: digest.deepDive.reason,
    href,
    practiceHref: practicePath(href),
    practiced: (await countPracticeSessions(env.DB, appName, day, articleId)) > 0,
  };
}

/** cron(収集のあと)で、記事のある直近の日のまとめを作る。 */
export async function runScheduledDigest(env: NookEnv, today: string, now: Date, fetchFn: FetchFn): Promise<void> {
  const llm = llmArgs(env, fetchFn);
  if (!llm) {
    return;
  }
  const appNames = viewerServiceNames(env);
  const day = await latestArticleDay(env.NOOK_BUCKET, appNames, today);
  const page = await loadViewerPage(env.NOOK_BUCKET, appNames, day);
  await ensureDigest({
    bucket: env.NOOK_BUCKET,
    page,
    now,
    llm,
    loadReader: () => loadReaderContext(env.DB, now),
    onWarning: (fields) => logEvent("warn", fields),
  });
}
