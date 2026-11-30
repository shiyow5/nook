// 学びパネル(#40)の「この記事に出てきた言葉」と「理解度チェック」を Gemini の JSON 出力で作る。
import { resolveGeminiModel, UpstreamError } from "./chat";
import type { FetchFn } from "./env";

export type StudyKind = "terms" | "quiz" | "intro" | "deep";
/** Markdown の文章で返す解説(#18)。 */
export type ExplanationKind = "intro" | "deep";
export type Term = { word: string; explanation: string };
export type QuizQuestion = { question: string; choices: string[]; answer_index: number; explanation: string };

export const STUDY_KINDS: ReadonlySet<string> = new Set(["terms", "quiz", "intro", "deep"]);
export const EXPLANATION_KINDS: ReadonlySet<string> = new Set(["intro", "deep"]);
/** 解説が長くなりすぎたときに切る字数。 */
const MAX_EXPLANATION_CHARS = 12_000;
const MAX_TERMS = 6;
const QUIZ_LENGTH = 3;
const CHOICES = 4;
/** 記事の Markdown はふつう数千字。プロンプトが膨らみすぎないよう上限を置く。 */
const MAX_ARTICLE_CHARS = 20_000;

/** 保存先の版。理解度チェックは出力の形を変えた(#82)ので、正解の位置がずれていた古い問題を使わない。 */
const CACHE_VERSIONS: Partial<Record<StudyKind, string>> = { quiz: "-v2" };

export function studyCacheKey(appName: string, day: string, articleId: string, kind: StudyKind): string {
  return `_state/study/${appName}/${day}/${articleId}-${kind}${CACHE_VERSIONS[kind] ?? ""}.json`;
}

const SCHEMAS: Record<"terms" | "quiz", unknown> = {
  terms: {
    type: "OBJECT",
    properties: {
      terms: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: { word: { type: "STRING" }, explanation: { type: "STRING" } },
          required: ["word", "explanation"],
        },
      },
    },
    required: ["terms"],
  },
  quiz: {
    type: "OBJECT",
    properties: {
      questions: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            question: { type: "STRING" },
            correct_choice: { type: "STRING" },
            wrong_choices: { type: "ARRAY", items: { type: "STRING" } },
            explanation: { type: "STRING" },
          },
          required: ["question", "correct_choice", "wrong_choices", "explanation"],
          propertyOrdering: ["question", "correct_choice", "wrong_choices", "explanation"],
        },
      },
    },
    required: ["questions"],
  },
};

const INSTRUCTIONS: Record<StudyKind, string> = {
  intro: `次の記事を、この分野に詳しくない人向けに解説してください。
Markdown で、次の 4 つの見出しをこの文字のまま、この順に使ってください。見出しの後ろに注記を足さないでください。

## 3 行まとめ
## 身近な例え
## 前提になる用語
## なぜ大切か

それぞれの中身は次のとおりです。「3 行まとめ」は箇条書き 3 行。「身近な例え」は日常の物事にたとえて 2〜4 文。「前提になる用語」は記事を読むのに要る用語を 3〜5 個、「- **用語**: 1 文の説明」の形。「なぜ大切か」はこの記事の内容が実務や社会でなぜ重要かを 2〜4 文。
記事に書かれていないことを事実として足さないでください。`,
  deep: `次の記事を、実務で使うエンジニア向けに深掘りして解説してください。
Markdown で、次の 3 つの見出しをこの文字のまま、この順に使ってください。見出しの後ろに注記を足さないでください。

## 技術的な仕組み
## 実務での良い例と悪い例
## 注意点

それぞれの中身は次のとおりです。「技術的な仕組み」はどう動くのかを手順や構成要素に分けて説明。「実務での良い例と悪い例」は記事の技術を使う場面の例を、悪い例・良い例の順に言語名つきのコードブロックで示し、それぞれ何が問題で何が良いかを 1〜2 文で書く(コードにならない話題なら設定や運用の手順で示す)。「注意点」は導入するときの落とし穴や限界の箇条書き。
記事に書かれていないことを事実として断定しないでください。推測は推測と分かるように書いてください。`,
  terms: `次の記事を学習する人のために、記事に出てくる専門用語を 3〜5 個選び、それぞれ入門者向けに 1〜2 文の日本語で説明してください。
記事を読むうえで前提になる語を優先し、固有の製品名やモデル名だけの語は避けてください。説明は記事の文脈に合わせてください。`,
  quiz: `次の記事の理解度を確かめる 4 択問題を、ちょうど ${QUIZ_LENGTH} 問、日本語で作ってください。
記事の要点(手法、結果、理由)を問い、記事を読めば答えられる問題にしてください。correct_choice には正しい選択肢の文を、wrong_choices には記事の内容と食い違う誤りの選択肢をちょうど 3 つ書いてください。explanation には correct_choice が正しい理由を 1〜2 文で書いてください。選択肢の並べ替えはこちらで行うので、番号や記号は付けないでください。`,
};

export function buildStudyPrompt(kind: StudyKind, markdown: string): string {
  return `${INSTRUCTIONS[kind]}\n\n[記事]\n\n${markdown.slice(0, MAX_ARTICLE_CHARS)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new UpstreamError("学習用の出力の形式が正しくありません");
  }
  return value.trim();
}

export function parseTerms(value: unknown): Term[] {
  if (!isRecord(value) || !Array.isArray(value.terms) || value.terms.length === 0) {
    throw new UpstreamError("用語の出力の形式が正しくありません");
  }
  return value.terms.slice(0, MAX_TERMS).map((term) => {
    if (!isRecord(term)) {
      throw new UpstreamError("用語の出力の形式が正しくありません");
    }
    return { word: nonEmpty(term.word, 60), explanation: nonEmpty(term.explanation, 400) };
  });
}

/** 問題文から 0〜3 の位置を決める。再読み込みしても同じ並びにするため乱数は使わない。 */
function answerPosition(question: string): number {
  let hash = 2166136261;
  for (const char of question) {
    hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
  }
  return (hash >>> 0) % CHOICES;
}

/**
 * AI には正しい選択肢と誤りの選択肢を分けて書かせ、正解の位置はここで決める(#82)。
 * 位置まで AI に答えさせると、解説や選択肢と番号が食い違うことがあった。
 */
export function parseQuiz(value: unknown): QuizQuestion[] {
  if (!isRecord(value) || !Array.isArray(value.questions) || value.questions.length < QUIZ_LENGTH) {
    throw new UpstreamError("問題の出力の形式が正しくありません");
  }
  return value.questions.slice(0, QUIZ_LENGTH).map((item) => {
    if (!isRecord(item) || !Array.isArray(item.wrong_choices) || item.wrong_choices.length !== CHOICES - 1) {
      throw new UpstreamError("問題の出力の形式が正しくありません");
    }
    const question = nonEmpty(item.question, 400);
    const correct = nonEmpty(item.correct_choice, 200);
    const wrong = item.wrong_choices.map((choice) => nonEmpty(choice, 200));
    if (new Set([correct, ...wrong]).size !== CHOICES) {
      throw new UpstreamError("問題の選択肢が重なっています");
    }
    const answerIndex = answerPosition(question);
    return {
      question,
      choices: [...wrong.slice(0, answerIndex), correct, ...wrong.slice(answerIndex)],
      answer_index: answerIndex,
      explanation: nonEmpty(item.explanation, 600),
    };
  });
}

/** Gemini に JSON(responseSchema の形)で答えさせ、解析した値を返す。 */
export async function generateJson(args: {
  prompt: string;
  schema: unknown;
  apiKey: string;
  llmModel: string;
  fetchFn: FetchFn;
  /** 指定すると、この時間で呼び出しを打ち切る。 */
  timeoutMs?: number;
}): Promise<unknown> {
  const model = resolveGeminiModel(args.llmModel);
  const response = await args.fetchFn(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": args.apiKey },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: args.prompt }] }],
        generationConfig: { responseMimeType: "application/json", responseSchema: args.schema },
      }),
      ...(args.timeoutMs ? { signal: AbortSignal.timeout(args.timeoutMs) } : {}),
    },
  );
  if (!response.ok) {
    throw new UpstreamError(`Gemini API returned ${response.status}: ${(await response.text()).slice(0, 500)}`);
  }
  const payload = (await response.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
  const text = (payload.candidates?.[0]?.content?.parts ?? []).map((part) => part.text ?? "").join("");
  try {
    return JSON.parse(text);
  } catch {
    throw new UpstreamError("Gemini API returned invalid JSON");
  }
}

/** Markdown の文章をそのまま返させる(解説用)。 */
export async function generateText(args: {
  prompt: string;
  apiKey: string;
  llmModel: string;
  fetchFn: FetchFn;
}): Promise<string> {
  const model = resolveGeminiModel(args.llmModel);
  const response = await args.fetchFn(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": args.apiKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: args.prompt }] }] }),
    },
  );
  if (!response.ok) {
    throw new UpstreamError(`Gemini API returned ${response.status}: ${(await response.text()).slice(0, 500)}`);
  }
  const payload = (await response.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
  const text = (payload.candidates?.[0]?.content?.parts ?? []).map((part) => part.text ?? "").join("").trim();
  if (!text) {
    throw new UpstreamError("Gemini API returned no text");
  }
  return text.slice(0, MAX_EXPLANATION_CHARS);
}

export async function generateExplanation(args: {
  kind: ExplanationKind;
  markdown: string;
  apiKey: string;
  llmModel: string;
  fetchFn: FetchFn;
}): Promise<string> {
  return generateText({
    prompt: buildStudyPrompt(args.kind, args.markdown),
    apiKey: args.apiKey,
    llmModel: args.llmModel,
    fetchFn: args.fetchFn,
  });
}

export async function generateStudy(args: {
  kind: "terms" | "quiz";
  markdown: string;
  apiKey: string;
  llmModel: string;
  fetchFn: FetchFn;
}): Promise<Term[] | QuizQuestion[]> {
  const parsed = await generateJson({
    prompt: buildStudyPrompt(args.kind, args.markdown),
    schema: SCHEMAS[args.kind],
    apiKey: args.apiKey,
    llmModel: args.llmModel,
    fetchFn: args.fetchFn,
  });
  return args.kind === "terms" ? parseTerms(parsed) : parseQuiz(parsed);
}
