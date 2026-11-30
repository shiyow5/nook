// 演習パネル(#19 添削、#20 ケーススタディ)。やり取りは D1 の ai_sessions に残し、
// 学習カレンダー(#21)から見返せるようにする。
import { UpstreamError } from "./chat";
import { readMarkdownRecord, resolveArticleStates } from "./content";
import { type FetchFn, HttpError } from "./env";
import { generateJson } from "./study";

export const MIN_SUMMARY_CHARS = 20;
export const MAX_SUMMARY_CHARS = 3000;
const MAX_ARTICLE_CHARS = 20_000;

export type PracticeSession = {
  id: number;
  kind: string;
  app: string | null;
  day: string | null;
  articleId: string | null;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
  createdAt: string;
};

type SessionRow = {
  id: number;
  kind: string;
  app: string | null;
  day: string | null;
  article_id: string | null;
  input: string;
  output: string;
  created_at: string;
};

function fromRow(row: SessionRow): PracticeSession {
  return {
    id: row.id,
    kind: row.kind,
    app: row.app,
    day: row.day,
    articleId: row.article_id,
    input: JSON.parse(row.input),
    output: JSON.parse(row.output),
    createdAt: row.created_at,
  };
}

export function sessionToState(session: PracticeSession) {
  return {
    id: session.id,
    kind: session.kind,
    app: session.app,
    date: session.day,
    article_id: session.articleId,
    input: session.input,
    output: session.output,
    created_at: session.createdAt,
  };
}

export async function listSessionsForArticle(
  db: D1Database,
  app: string,
  day: string,
  articleId: string,
): Promise<PracticeSession[]> {
  const { results } = await db
    .prepare("SELECT * FROM ai_sessions WHERE app = ? AND day = ? AND article_id = ? ORDER BY created_at DESC")
    .bind(app, day, articleId)
    .all<SessionRow>();
  return results.map(fromRow);
}

export async function saveSession(
  db: D1Database,
  session: Omit<PracticeSession, "id">,
): Promise<PracticeSession> {
  const row = await db
    .prepare(
      `INSERT INTO ai_sessions (kind, app, day, article_id, input, output, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    )
    .bind(
      session.kind,
      session.app,
      session.day,
      session.articleId,
      JSON.stringify(session.input),
      JSON.stringify(session.output),
      session.createdAt,
    )
    .first<SessionRow>();
  if (!row) {
    throw new Error("ai_sessions への書き込みが行を返しませんでした");
  }
  return fromRow(row);
}

/** 記事を R2 から読む(演習の材料。クライアントから本文は受け取らない)。 */
export async function loadArticleMarkdown(bucket: R2Bucket, app: string, day: string, articleId: string): Promise<string> {
  const record = await readMarkdownRecord(bucket, app, day);
  if (record === null) {
    throw new HttpError(404, "Markdown content not found");
  }
  const states = await resolveArticleStates(bucket, app, day, record.content);
  const article = states.find((state) => state.articleId === articleId);
  if (!article) {
    throw new HttpError(404, "Article not found");
  }
  return article.markdown;
}

export function parseSummary(value: unknown): string {
  if (typeof value !== "string") {
    throw new HttpError(400, "要約を入力してください");
  }
  const summary = value.trim();
  if (summary.length < MIN_SUMMARY_CHARS) {
    throw new HttpError(400, `要約は ${MIN_SUMMARY_CHARS} 字以上で書いてください`);
  }
  if (summary.length > MAX_SUMMARY_CHARS) {
    throw new HttpError(400, `要約は ${MAX_SUMMARY_CHARS} 字以内にしてください`);
  }
  return summary;
}

/** 文字列の配列を取り出す。形が違えば UpstreamError。 */
export function stringList(value: unknown, field: string, max = 6): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new UpstreamError(`${field} の出力の形式が正しくありません`);
  }
  return value
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, max)
    .map((item) => item.slice(0, 600));
}

const STRING_LIST = { type: "ARRAY", items: { type: "STRING" } };

const REVIEW_SCHEMA = {
  type: "OBJECT",
  properties: { understood: STRING_LIST, gaps: STRING_LIST, extras: STRING_LIST },
  required: ["understood", "gaps", "extras"],
};

export type ReviewOutput = { understood: string[]; gaps: string[]; extras: string[] };

export function buildReviewPrompt(markdown: string, summary: string): string {
  return `あなたは技術記事の学習を手伝う先生です。学習者が次の記事を読んで書いた要約を添削してください。
日本語で、次の 3 つを箇条書きの文字列の配列で返してください。
- understood: 記事を正しく理解できている点(1〜4 個)。要約のどの部分が記事のどこと合っているかが分かるように
- gaps: 記事とずれている点、誤解、抜けている重要な点(0〜4 個)。記事の内容を根拠に、どう直せばよいかも書く。ずれがなければ空の配列
- extras: 理解をさらに深めるための補足(1〜3 個)。記事に書かれていない一般的な知識を足すときは、記事の外の話だと分かるように書く
学習者を励ます口調で、ただし誤りははっきり指摘してください。

[記事]

${markdown.slice(0, MAX_ARTICLE_CHARS)}

[学習者の要約]

${summary}`;
}

export async function reviewSummary(args: {
  markdown: string;
  summary: string;
  apiKey: string;
  llmModel: string;
  fetchFn: FetchFn;
}): Promise<ReviewOutput> {
  const parsed = (await generateJson({
    prompt: buildReviewPrompt(args.markdown, args.summary),
    schema: REVIEW_SCHEMA,
    apiKey: args.apiKey,
    llmModel: args.llmModel,
    fetchFn: args.fetchFn,
  })) as Record<string, unknown>;
  const output = {
    understood: stringList(parsed?.understood, "understood", 4),
    gaps: stringList(parsed?.gaps, "gaps", 4),
    extras: stringList(parsed?.extras, "extras", 3),
  };
  if (output.understood.length === 0 && output.gaps.length === 0) {
    throw new UpstreamError("添削の出力が空でした");
  }
  return output;
}

// ケーススタディ(#20)。問題は記事ごとに R2 に 1 つ残し、回答のレビューはその問題に対して行う
// (クライアントから問題文を受け取らない)。
export const MIN_ANSWER_CHARS = 10;
export const MAX_ANSWER_CHARS = 3000;

export type CaseQuestion = { situation: string; question: string; hints: string[] };
export type CaseReview = { good_points: string[]; risks: string[]; model_answer: string };

export function caseCacheKey(app: string, day: string, articleId: string): string {
  return `_state/study/${app}/${day}/${articleId}-case.json`;
}

const CASE_SCHEMA = {
  type: "OBJECT",
  properties: { situation: { type: "STRING" }, question: { type: "STRING" }, hints: STRING_LIST },
  required: ["situation", "question", "hints"],
};

const CASE_REVIEW_SCHEMA = {
  type: "OBJECT",
  properties: { good_points: STRING_LIST, risks: STRING_LIST, model_answer: { type: "STRING" } },
  required: ["good_points", "risks", "model_answer"],
};

function requiredText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new UpstreamError(`${field} の出力の形式が正しくありません`);
  }
  return value.trim().slice(0, max);
}

export function parseAnswer(value: unknown): string {
  if (typeof value !== "string") {
    throw new HttpError(400, "回答を入力してください");
  }
  const answer = value.trim();
  if (answer.length < MIN_ANSWER_CHARS) {
    throw new HttpError(400, `回答は ${MIN_ANSWER_CHARS} 字以上で書いてください`);
  }
  if (answer.length > MAX_ANSWER_CHARS) {
    throw new HttpError(400, `回答は ${MAX_ANSWER_CHARS} 字以内にしてください`);
  }
  return answer;
}

export async function generateCase(args: {
  markdown: string;
  apiKey: string;
  llmModel: string;
  fetchFn: FetchFn;
}): Promise<CaseQuestion> {
  const parsed = (await generateJson({
    prompt: `次の記事の内容を、実務で使う力を確かめるケーススタディの問題にしてください。日本語で次の 3 つを返してください。
- situation: 現場で起こりうる具体的な状況(登場する役割、システムや組織の前提、起きている問題)を 3〜6 文で
- question: その状況で学習者がどう判断・対応するかを問う 1 つの問い。記事の内容を使えば答えられるものにする
- hints: 考える手がかりを 2〜3 個。1 つ目はやさしく、後ろほど答えに近づける。答えそのものは書かない

[記事]

${args.markdown.slice(0, MAX_ARTICLE_CHARS)}`,
    schema: CASE_SCHEMA,
    apiKey: args.apiKey,
    llmModel: args.llmModel,
    fetchFn: args.fetchFn,
  })) as Record<string, unknown>;
  const hints = stringList(parsed?.hints, "hints", 3);
  if (hints.length === 0) {
    throw new UpstreamError("hints の出力が空でした");
  }
  return {
    situation: requiredText(parsed?.situation, "situation", 1500),
    question: requiredText(parsed?.question, "question", 600),
    hints,
  };
}

export async function reviewCaseAnswer(args: {
  markdown: string;
  caseQuestion: CaseQuestion;
  answer: string;
  apiKey: string;
  llmModel: string;
  fetchFn: FetchFn;
}): Promise<CaseReview> {
  const parsed = (await generateJson({
    prompt: `あなたは実務に詳しい先輩エンジニアです。記事をもとにしたケーススタディへの学習者の回答をレビューしてください。日本語で次の 3 つを返してください。
- good_points: 回答の良い判断(1〜4 個)。なぜ良いのかも書く。良い点がなければ空の配列
- risks: 回答で見落としやすいリスクや、足りない観点(1〜4 個)
- model_answer: 模範解答の例(箇条書きや段落を含む Markdown で 5〜12 行)
厳しすぎず、ただし誤りははっきり指摘してください。

[記事]

${args.markdown.slice(0, MAX_ARTICLE_CHARS)}

[状況]

${args.caseQuestion.situation}

[問い]

${args.caseQuestion.question}

[学習者の回答]

${args.answer}`,
    schema: CASE_REVIEW_SCHEMA,
    apiKey: args.apiKey,
    llmModel: args.llmModel,
    fetchFn: args.fetchFn,
  })) as Record<string, unknown>;
  return {
    good_points: stringList(parsed?.good_points, "good_points", 4),
    risks: stringList(parsed?.risks, "risks", 4),
    model_answer: requiredText(parsed?.model_answer, "model_answer", 4000),
  };
}

/** その記事で演習(添削かケーススタディ)に取り組んだ回数。今週の深掘り(#86)が済んだかどうかに使う。 */
export async function countPracticeSessions(db: D1Database, app: string, day: string, articleId: string): Promise<number> {
  const row = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM ai_sessions WHERE app = ? AND day = ? AND article_id = ? AND kind IN ('review', 'case_review')",
    )
    .bind(app, day, articleId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}
