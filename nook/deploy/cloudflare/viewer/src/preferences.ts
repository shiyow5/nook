// 興味のある語と隠す話題(#86)。D1 の reader_preferences テーブル(migrations/0005)に置く。
// ホームでは、興味のある語を含む記事をタブの中で上に出し、隠す話題のタグを持つ記事を畳む。
import { HttpError } from "./env";

export type PreferenceKind = "interest" | "mute";
export type Preferences = { interest: string[]; mute: string[] };

const MAX_WORD_CHARS = 40;
const MAX_WORDS_PER_KIND = 100;

export function parsePreferenceInput(value: unknown): { kind: PreferenceKind; word: string } {
  const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const kind = record.kind;
  const word = typeof record.word === "string" ? record.word.trim().replace(/\s+/g, " ") : "";
  if (kind !== "interest" && kind !== "mute") {
    throw new HttpError(400, "kind は interest か mute を指定してください");
  }
  if (!word || word.length > MAX_WORD_CHARS) {
    throw new HttpError(400, `語は 1〜${MAX_WORD_CHARS} 字で入れてください`);
  }
  return { kind, word };
}

export async function listPreferences(db: D1Database): Promise<Preferences> {
  const { results } = await db
    .prepare("SELECT kind, word FROM reader_preferences ORDER BY created_at")
    .all<{ kind: PreferenceKind; word: string }>();
  return {
    interest: results.filter((row) => row.kind === "interest").map((row) => row.word),
    mute: results.filter((row) => row.kind === "mute").map((row) => row.word),
  };
}

export async function addPreference(db: D1Database, kind: PreferenceKind, word: string, now: Date): Promise<void> {
  const count = await db
    .prepare("SELECT COUNT(*) AS n FROM reader_preferences WHERE kind = ?")
    .bind(kind)
    .first<{ n: number }>();
  if ((count?.n ?? 0) >= MAX_WORDS_PER_KIND) {
    throw new HttpError(400, `登録できる語は ${MAX_WORDS_PER_KIND} 個までです`);
  }
  await db
    .prepare(
      "INSERT INTO reader_preferences (kind, word, word_key, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (kind, word_key) DO NOTHING",
    )
    .bind(kind, word, word.toLowerCase(), now.toISOString())
    .run();
}

export async function removePreference(db: D1Database, kind: PreferenceKind, word: string): Promise<void> {
  await db.prepare("DELETE FROM reader_preferences WHERE kind = ? AND word_key = ?").bind(kind, word.toLowerCase()).run();
}

/**
 * 記事が語に当たるか。タグは完全一致。題名と一言要約は、英数字だけの語なら単語として一致するときだけ
 * (「AI」で「Maintain」に当たらないように)、それ以外(日本語を含む語)は部分一致。大文字小文字は区別しない。
 * public/home.js の matchesWord と同じ決まり。
 */
export function matchesWord(article: { title: string; gist?: string | null; tags?: string[] }, word: string): boolean {
  const needle = word.trim().toLowerCase();
  if (!needle) {
    return false;
  }
  if ((article.tags ?? []).some((tag) => tag.toLowerCase() === needle)) {
    return true;
  }
  const text = `${article.title} ${article.gist ?? ""}`.toLowerCase();
  if (/^[a-z0-9][a-z0-9 .+#-]*$/.test(needle)) {
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // 語の最後が記号(C++ など)なら、後ろの境目は見ない(「C++26」にも当てる)
    const tail = /[a-z0-9]$/.test(needle) ? "(?![a-z0-9])" : "";
    return new RegExp(`(^|[^a-z0-9])${escaped}${tail}`).test(text);
  }
  return text.includes(needle);
}
