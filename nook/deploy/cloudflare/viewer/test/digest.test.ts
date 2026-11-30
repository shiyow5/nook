import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { type AppDeps, handleRequest } from "../src/app";
import { type Digest, digestKey, parseNotes, parseOverview, parseStories, popularityOf, readDigest } from "../src/digest";
import { runScheduledDigest } from "../src/homeContext";

const DAY = "2026-11-30";
const ORIGIN = "https://nook-viewer.example.workers.dev";
const GEMINI = "https://generativelanguage.googleapis.com/";

const JP = "# 国内の一本目\n\n[View on Zenn](https://zenn.dev/a)\n\n国内の要約です。\n\n---\n\n# 国内の二本目\n\n二本目の要約";
const NEWS = "# Rust 2.0 released\n\n[View on TechCrunch](https://tc.example/a)\n\nRust の新しい版の話。";

type Call = { url: string; body: string };

/** Gemini の代わり。全体を見る呼び出しとタブごとの呼び出しを、プロンプトの中身で見分けて答える。 */
function geminiDeps(options: { failOverview?: boolean } = {}) {
  const calls: Call[] = [];
  const background: Promise<unknown>[] = [];
  const deps: AppDeps = {
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = String(init?.body ?? "");
      calls.push({ url, body });
      if (!url.startsWith(GEMINI)) {
        return new Response("not found", { status: 404 });
      }
      const prompt = JSON.parse(body).contents[0].parts[0].text as string;
      const ids = [...prompt.matchAll(/\[(a\d+)\]/g)].map((match) => match[1]);
      let payload: unknown;
      if (prompt.includes("[記事一覧]")) {
        if (options.failOverview) {
          return new Response("boom", { status: 500 });
        }
        payload = {
          picks: ids.map((id) => ({ id, reason: `読む理由 ${id}` })),
          deep_dive: { id: ids[0], reason: "仕組みを手で確かめられる" },
        };
      } else if (prompt.includes("話題ごとにまとめてください")) {
        payload = {
          stories: [
            { kind: "event", ids: ids.slice(0, 2), title: "国内の話題", summary: "国内で 2 本が取り上げた" },
            { kind: "trend", ids: [ids[0]], title: "1 本だけ", summary: "捨てる" },
          ],
        };
      } else {
        payload = {
          articles: ids.map((id) => ({
            id,
            gist: `一言 ${id}`,
            why: `大事な理由 ${id}`,
            tags: prompt.includes("「News」") ? ["Rust", "言語"] : ["国内"],
          })),
        };
      }
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] });
    },
    verifyAccess: async () => true,
    now: () => new Date("2026-11-30T03:00:00Z"),
    background: (promise) => background.push(promise),
  };
  return { deps, calls, background, geminiCalls: () => calls.filter((call) => call.url.startsWith(GEMINI)) };
}

const testEnv = () => ({ ...env, GOOGLE_API_KEY: "k" });

function request(path: string, init?: RequestInit): Request {
  return new Request(`${ORIGIN}${path}`, init);
}

function homeState(html: string) {
  return JSON.parse(html.split('<script id="home-state" type="application/json">')[1].split("</script>")[0]);
}

async function buildDigest() {
  const fake = geminiDeps();
  await runScheduledDigest(testEnv(), DAY, fake.deps.now(), fake.deps.fetch);
  return fake;
}

beforeEach(async () => {
  const listed = await env.NOOK_BUCKET.list();
  await Promise.all(listed.objects.map((object) => env.NOOK_BUCKET.delete(object.key)));
  await env.NOOK_BUCKET.put(`jp_tech_news/${DAY}.md`, JP);
  await env.NOOK_BUCKET.put(`tech_news/${DAY}.md`, NEWS);
  await env.DB.prepare("DELETE FROM reading_history").run();
  await env.DB.prepare("DELETE FROM reader_preferences").run();
  await env.DB.prepare("DELETE FROM ai_sessions").run();
  await env.DB.prepare("DELETE FROM favorites").run();
});

describe("digest output parsers (#86)", () => {
  const ids = new Map([
    ["a1", "jp_tech_news:x"],
    ["a2", "tech_news:y"],
  ]);

  it("keeps known, unique picks", () => {
    const parsed = parseOverview(
      {
        picks: [
          { id: "a1", reason: "r" },
          { id: "a1", reason: "dup" },
          { id: "zz", reason: "unknown" },
          { id: "a2", reason: "r2" },
        ],
        deep_dive: { id: "a2", reason: "deep" },
      },
      ids,
    );

    expect(parsed.picks.map((pick) => pick.key)).toEqual(["jp_tech_news:x", "tech_news:y"]);
    expect(parsed.deepDive).toEqual({ key: "tech_news:y", reason: "deep" });
  });

  it("keeps stories with two or more known articles and puts each article in one story only", () => {
    const three = new Map([...ids, ["a3", "hacker_news:z"]]);
    const stories = parseStories(
      {
        stories: [
          { kind: "event", ids: ["a1", "a2", "a2"], title: "t", summary: "s" },
          { kind: "trend", ids: ["a1", "a3"], title: "重なり", summary: "a1 は前の話題で使ったので 1 本だけ残り、捨てる" },
          { kind: "weird", ids: ["a3", "zz", "a2"], title: "t3", summary: "s3" },
        ],
      },
      three,
    );

    expect(stories).toEqual([{ title: "t", summary: "s", keys: ["jp_tech_news:x", "tech_news:y"], kind: "event" }]);
  });

  it("takes at most two picks from one tab while others have candidates", () => {
    const many = new Map([
      ["a1", "jp_tech_news:1"],
      ["a2", "jp_tech_news:2"],
      ["a3", "jp_tech_news:3"],
      ["a4", "tech_news:4"],
      ["a5", "hacker_news:5"],
      ["a6", "jp_tech_news:6"],
    ]);
    const parsed = parseOverview(
      { picks: ["a1", "a2", "a3", "a6", "a4", "a5"].map((id) => ({ id, reason: "r" })), stories: [] },
      many,
    );

    // 1 タブ 2 本までで埋まった 4 本に、制限を外した 5 本目(jp 3)を足し、AI の順位の順に並べる
    expect(parsed.picks.map((pick) => pick.key)).toEqual([
      "jp_tech_news:1",
      "jp_tech_news:2",
      "jp_tech_news:3",
      "tech_news:4",
      "hacker_news:5",
    ]);
  });

  it("always includes one article from each of 国内・海外・論文, falling back to the top of the group (#98)", () => {
    const many = new Map([
      ["a1", "jp_tech_news:1"],
      ["a2", "jp_tech_news:2"],
      ["a3", "tech_news:3"],
      ["a4", "hacker_news:4"],
      ["a5", "tech_news:5"],
      ["a6", "github_trending:6"],
    ]);
    const ranked = { picks: ["a1", "a2", "a3", "a4", "a5", "a6"].map((id) => ({ id, reason: `r ${id}` })) };

    const withPaper = parseOverview(ranked, many, ["jp_tech_news:1", "paper_summarizer:p1", "paper_summarizer:p2"]);
    const rankedPaper = parseOverview(
      { picks: [...ranked.picks, { id: "a7", reason: "論文の理由" }] },
      new Map([...many, ["a7", "arxiv_news:7"]]),
      ["paper_summarizer:p1"],
    );

    expect(withPaper.picks.map((pick) => pick.key)).toEqual([
      "jp_tech_news:1",
      "jp_tech_news:2",
      "tech_news:3",
      "hacker_news:4",
      "paper_summarizer:p1",
    ]);
    expect(withPaper.picks[4].reason).toBe("");
    expect(rankedPaper.picks.map((pick) => pick.key)).toContain("arxiv_news:7");
    expect(rankedPaper.picks.map((pick) => pick.key)).not.toContain("paper_summarizer:p1");
  });

  it("rejects an overview without any usable pick", () => {
    expect(() => parseOverview({ picks: [{ id: "zz", reason: "r" }], stories: [] }, ids)).toThrow();
  });

  it("drops notes without a gist and caps tags at three", () => {
    const notes = parseNotes(
      {
        articles: [
          { id: "a1", gist: "g", why: "w", tags: ["a", "b", "c", "d"] },
          { id: "a2", gist: "", why: "w", tags: [] },
        ],
      },
      ids,
    );

    expect(notes).toEqual({ "jp_tech_news:x": { gist: "g", why: "w", tags: ["a", "b", "c"] } });
  });
});

describe("weekly digest generation (#86)", () => {
  it("builds the digest with one overview call and one call per tab, then reuses it", async () => {
    const fake = await buildDigest();
    const digest = (await readDigest(env.NOOK_BUCKET, DAY)) as Digest;

    expect(fake.geminiCalls()).toHaveLength(4);
    expect(digest.picks).toHaveLength(3);
    expect(Object.keys(digest.notes)).toHaveLength(3);
    expect(digest.stories).toHaveLength(1);

    const again = geminiDeps();
    await runScheduledDigest(testEnv(), DAY, again.deps.now(), again.deps.fetch);
    expect(again.geminiCalls()).toHaveLength(0);
  });

  it("only writes notes for the tab that gained articles", async () => {
    await buildDigest();
    await env.NOOK_BUCKET.put(`arxiv_news/${DAY}.md`, "# Paper A\n\n[View on arXiv](https://arxiv.org/abs/1)\n\n論文の要約。");

    const again = geminiDeps();
    await runScheduledDigest(testEnv(), DAY, again.deps.now(), again.deps.fetch);
    const prompts = again.geminiCalls().map((call) => JSON.parse(call.body).contents[0].parts[0].text as string);

    expect(prompts).toHaveLength(3);
    expect(prompts.filter((prompt) => prompt.includes("「arXiv」"))).toHaveLength(1);
    expect(Object.keys(((await readDigest(env.NOOK_BUCKET, DAY)) as Digest).notes)).toHaveLength(4);
  });

  it("saves nothing when the overview call fails", async () => {
    const fake = geminiDeps({ failOverview: true });

    await expect(runScheduledDigest(testEnv(), DAY, fake.deps.now(), fake.deps.fetch)).rejects.toThrow();
    expect(await env.NOOK_BUCKET.get(digestKey(DAY))).toBeNull();
    const lock = JSON.parse(await ((await env.NOOK_BUCKET.get(`_state/digest/${DAY}.lock`)) as R2ObjectBody).text());
    expect(lock.failedAt).toBe("2026-11-30T03:00:00.000Z");
  });

  it("waits 15 minutes after a failure before calling Gemini again (review of #88)", async () => {
    const failing = geminiDeps({ failOverview: true });
    await expect(runScheduledDigest(testEnv(), DAY, failing.deps.now(), failing.deps.fetch)).rejects.toThrow();

    const soon = geminiDeps();
    await runScheduledDigest(testEnv(), DAY, new Date("2026-11-30T03:10:00Z"), soon.deps.fetch);
    const later = geminiDeps();
    await runScheduledDigest(testEnv(), DAY, new Date("2026-11-30T03:16:00Z"), later.deps.fetch);

    expect(soon.geminiCalls()).toHaveLength(0);
    expect(later.geminiCalls()).toHaveLength(4);
    expect(await env.NOOK_BUCKET.get(digestKey(DAY))).not.toBeNull();
    expect(await env.NOOK_BUCKET.get(`_state/digest/${DAY}.lock`)).toBeNull();
  });

  it("builds only once when several requests start at the same time", async () => {
    const fakes = [geminiDeps(), geminiDeps(), geminiDeps()];

    await Promise.all(fakes.map((fake) => runScheduledDigest(testEnv(), DAY, fake.deps.now(), fake.deps.fetch)));

    expect(fakes.reduce((sum, fake) => sum + fake.geminiCalls().length, 0)).toBe(4);
  });

  it("does not start building from the status endpoint", async () => {
    const fake = geminiDeps();

    const state = await (await handleRequest(request(`/api/digest?date=${DAY}`), testEnv(), fake.deps)).json();

    expect(state).toEqual({ status: "pending" });
    expect(fake.background).toHaveLength(0);
    expect(fake.geminiCalls()).toHaveLength(0);
  });

  it("starts building in the background when the home has no digest, and reports it via /api/digest", async () => {
    const fake = geminiDeps();

    const html = await (await handleRequest(request(`/?date=${DAY}`), testEnv(), fake.deps)).text();
    expect(html).toContain("今週のまとめを作っています");
    expect(homeState(html).digest_status).toBe("pending");
    await Promise.all(fake.background);
    const ready = await (await handleRequest(request(`/api/digest?date=${DAY}`), testEnv(), fake.deps)).json();

    expect(ready).toEqual({ status: "ready" });
    expect(fake.geminiCalls()).toHaveLength(4);
  });

  it("does not call Gemini without an API key", async () => {
    const fake = geminiDeps();

    const html = await (
      await handleRequest(request(`/?date=${DAY}`), { ...env, GOOGLE_API_KEY: undefined }, fake.deps)
    ).text();

    expect(fake.background).toHaveLength(0);
    expect(html).toContain("まず読む");
    expect(html).not.toContain("まとめを作っています");
  });
});

describe("home with a digest (#86)", () => {
  async function home(deps: AppDeps) {
    return (await handleRequest(request(`/?date=${DAY}`), testEnv(), deps)).text();
  }

  it("shows this week's picks with the gist first, why to read, reading time and progress", async () => {
    const fake = await buildDigest();

    const html = await home(fake.deps);

    expect(html).toContain('<h2 id="picks-title">今週の 3 本</h2>');
    expect(html).toMatch(/<span class="pick-gist">一言 a\d<\/span>/);
    expect(html).toContain('<span class="why-label">なぜ読む</span>読む理由 a1');
    expect(html).toContain("約 1 分");
    expect(html).toContain("3 本中 0 本を読みました");
    expect(html).toContain('<details id="more-tabs" class="more-tabs">');
  });

  it("dims articles already opened and counts them in the progress", async () => {
    const fake = await buildDigest();
    const digest = (await readDigest(env.NOOK_BUCKET, DAY)) as Digest;
    const [app, articleId] = digest.picks[0].key.split(":");
    await handleRequest(
      request(`/api/history/${app}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({ article_id: articleId, date: DAY }),
      }),
      testEnv(),
      fake.deps,
    );

    const html = await home(fake.deps);

    expect(html).toContain("3 本中 1 本を読みました");
    expect(html).toContain(`class="pick-card is-read" data-key="${digest.picks[0].key}"`);
    expect(html).toContain("読んだ</span>");
  });

  it("shows the deep dive with a link that opens the practice panel, and marks it done after practice", async () => {
    const fake = await buildDigest();
    const digest = (await readDigest(env.NOOK_BUCKET, DAY)) as Digest;
    const [app, articleId] = (digest.deepDive?.key ?? "").split(":");

    const before = await home(fake.deps);
    await env.DB.prepare(
      "INSERT INTO ai_sessions (kind, app, day, article_id, input, output, created_at) VALUES ('review', ?, ?, ?, '{}', '{}', ?)",
    )
      .bind(app, DAY, articleId, "2026-11-30T03:00:00Z")
      .run();
    const after = await home(fake.deps);

    expect(before).toContain("今週の深掘り");
    expect(before).toContain(`article=${articleId}&amp;panel=practice`);
    expect(before).toContain("まだ取り組んでいません");
    expect(after).toContain("演習に取り組みました");
  });

  it("groups the same story across tabs", async () => {
    const fake = await buildDigest();

    const html = await home(fake.deps);

    expect(html).toContain("話題のまとめ");
    expect(html).toContain("<h3>国内の話題</h3>");
    expect(html).toContain('<span class="story-kind is-event">同じ出来事</span>');
    expect(html).not.toContain("1 本だけ");
  });

  it("puts articles matching an interest first and folds muted topics", async () => {
    const fake = await buildDigest();
    const add = (kind: string, word: string) =>
      handleRequest(
        request("/api/preferences", {
          method: "POST",
          headers: { "content-type": "application/json", origin: ORIGIN },
          body: JSON.stringify({ kind, word }),
        }),
        testEnv(),
        fake.deps,
      );
    await add("interest", "二本目");
    await add("mute", "rust");

    const html = await home(fake.deps);
    const jpCard = html.split('data-app-name="jp_tech_news"')[1].split("</article>")[0];

    expect(jpCard.indexOf("国内の二本目")).toBeLessThan(jpCard.indexOf("国内の一本目"));
    expect(jpCard).toContain('<span class="interest-badge">興味</span>');
    expect(html).toMatch(/class="tab-row is-muted" data-key="tech_news:[^"]+" data-tags="\[&quot;Rust&quot;,&quot;言語&quot;\]"/);
    expect(html).toContain("興味なしにした話題の 1 本を隠しています。");
    expect(html).toContain('data-tag="国内"');
  });
});

describe("reader preferences API (#86)", () => {
  function send(method: string, body: unknown, origin = ORIGIN) {
    return handleRequest(
      request("/api/preferences", {
        method,
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify(body),
      }),
      testEnv(),
      geminiDeps().deps,
    );
  }

  it("adds, ignores case-insensitive duplicates, lists and removes words", async () => {
    await send("POST", { kind: "interest", word: " Rust " });
    const duplicate = await send("POST", { kind: "interest", word: "rust" });
    const removed = await send("DELETE", { kind: "interest", word: "RUST" });

    expect(await duplicate.json()).toEqual({ preferences: { interest: ["Rust"], mute: [] } });
    expect(await removed.json()).toEqual({ preferences: { interest: [], mute: [] } });
  });

  it("rejects bad input and cross-site writes", async () => {
    const badKind = await send("POST", { kind: "love", word: "x" });
    const empty = await send("POST", { kind: "mute", word: "  " });
    const crossSite = await send("POST", { kind: "mute", word: "x" }, "https://evil.example");

    expect([badKind.status, empty.status, crossSite.status]).toEqual([400, 400, 403]);
  });

  it("shows the preference editor on the settings page", async () => {
    const html = await (await handleRequest(request("/settings"), testEnv(), geminiDeps().deps)).text();

    expect(html).toContain('<section id="preferences"');
    expect(html).toContain("/static/preferences.js");
    expect(html).toContain("毎週月曜 6:17");
  });
});

describe("detail screen and calendar with a digest (#86)", () => {
  it("passes the gist, why and reading time to the detail screen and renders them above the first article", async () => {
    const fake = await buildDigest();

    const html = await (await handleRequest(request(`/read?date=${DAY}&tab=jp_tech_news`), testEnv(), fake.deps)).text();
    const state = JSON.parse(html.split('<script id="viewer-state" type="application/json">')[1].split("</script>")[0]);
    const notes = Object.values(state.digest_notes.jp_tech_news) as { gist: string; minutes: number }[];

    expect(notes[0].gist).toMatch(/^一言 a\d$/);
    expect(notes[0].minutes).toBe(1);
    expect(html).toContain('<aside class="gist-box" aria-label="この記事の要点">');
    expect(html).toContain('<span class="article-minutes">約 1 分</span>');
  });

  it("shows this week's deep dive on the learning calendar", async () => {
    const fake = await buildDigest();

    const html = await (await handleRequest(request("/calendar"), testEnv(), fake.deps)).text();

    expect(html).toContain("今週の深掘り");
    expect(html).toContain("仕組みを手で確かめられる");
    expect(html).toContain("panel=practice");
  });
});

describe("personalised picks (#86)", () => {
  it("reads popularity from Score / Stars / Votes and the rank in ranked tabs only", () => {
    expect(popularityOf("hacker_news", "<p><strong>Score</strong>: 688</p>", 1, 15)).toBe("HN のポイント 688、タブ内 1/15 位");
    expect(popularityOf("github_trending", "<p><strong>Stars</strong>: 28722</p>", 3, 15)).toBe("GitHub のスター 28722、タブ内 3/15 位");
    expect(popularityOf("paper_summarizer", "<p>要約</p>", 2, 10)).toBe("タブ内 2/10 位");
    expect(popularityOf("tech_news", "<p>要約</p>", 1, 5)).toBeNull();
  });

  it("gives the overview the reader's interests, reading history, bookmarks and popularity, and leaves muted articles out", async () => {
    await env.NOOK_BUCKET.put(
      `hacker_news/${DAY}.md`,
      "# Show HN: a tiny database\n\n**Score**: 688\n\n[View Link](https://hn.example/a)\n\n小さなデータベースの話。",
    );
    const now = "2026-11-29T03:00:00Z";
    await env.DB.prepare("INSERT INTO reader_preferences (kind, word, word_key, created_at) VALUES ('interest', 'Rust', 'rust', ?), ('mute', '二本目', '二本目', ?)")
      .bind(now, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO reading_history (app, day, article_id, title, first_viewed_at, last_viewed_at) VALUES ('hacker_news', '2026-11-23', 'x', '先週読んだ HN の記事', ?, ?), ('hacker_news', '2026-11-23', 'y', 'もう 1 本', ?, ?)",
    )
      .bind(now, now, now, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO favorites (app, day, article_id, title, markdown, created_at) VALUES ('jp_tech_news', '2026-11-23', 'z', '保存した Rust の記事', '# x', ?)",
    )
      .bind(now)
      .run();

    const fake = await buildDigest();
    const prompt = fake
      .geminiCalls()
      .map((call) => JSON.parse(call.body).contents[0].parts[0].text as string)
      .find((text) => text.includes("[記事一覧]")) as string;

    expect(prompt).toContain("- 興味のある語: Rust");
    expect(prompt).toContain("- 最近よく開くタブ: HN 2 本");
    expect(prompt).toContain("  - 先週読んだ HN の記事");
    expect(prompt).toContain("  - 保存した Rust の記事");
    expect(prompt).toContain("(海外・HN、人気: HN のポイント 688、タブ内 1/1 位) Show HN: a tiny database");
    expect(prompt).toContain("(国内) 国内の一本目");
    expect(prompt).toContain("分類(国内・海外・論文)の記事を少なくとも 1 本ずつ");
    expect(prompt).toContain("国内の一本目");
    expect(prompt).not.toContain("国内の二本目");
  });
});

describe("story grouping prompt (#86)", () => {
  it("sends titles, gists and tags, and asks for several topics including weekly trends", async () => {
    const fake = await buildDigest();
    const prompt = fake
      .geminiCalls()
      .map((call) => JSON.parse(call.body).contents[0].parts[0].text as string)
      .find((text) => text.includes("話題ごとにまとめてください")) as string;

    expect(prompt).toMatch(/\[a\d\] \(国内\) 国内の一本目 — 一言 a\d \[国内\]/);
    expect(prompt).toContain("話題を 4〜6 個");
    expect(prompt).toContain("trend");
  });
});

describe("matching words (review of #88)", () => {
  it("matches tags exactly, English words as whole words, and Japanese words as substrings", async () => {
    const { matchesWord } = await import("../src/preferences");

    expect(matchesWord({ title: "How to maintain Rails apps", tags: [] }, "AI")).toBe(false);
    expect(matchesWord({ title: "New AI chip", tags: [] }, "ai")).toBe(true);
    expect(matchesWord({ title: "x", tags: ["LLM"] }, "llm")).toBe(true);
    expect(matchesWord({ title: "Go 1.30 released", tags: [] }, "Go")).toBe(true);
    expect(matchesWord({ title: "Google が発表", tags: [] }, "Go")).toBe(false);
    expect(matchesWord({ title: "C++26 の新機能", tags: [] }, "C++")).toBe(true);
    expect(matchesWord({ title: "強化学習の入門", tags: [] }, "強化学習")).toBe(true);
  });

  it("leaves a muted pick out of the progress count", async () => {
    const fake = await buildDigest();
    const digest = (await readDigest(env.NOOK_BUCKET, DAY)) as Digest;
    const muted = digest.picks.find((pick) => pick.key.startsWith("tech_news:"));
    expect(muted).toBeTruthy();
    await env.DB.prepare("INSERT INTO reader_preferences (kind, word, word_key, created_at) VALUES ('mute', 'Rust', 'rust', '2026-11-30T00:00:00Z')").run();

    const html = await (await handleRequest(request(`/?date=${DAY}`), testEnv(), fake.deps)).text();

    expect(html).toContain("2 本中 0 本を読みました");
  });
});
