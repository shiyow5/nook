import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { type AppDeps, handleRequest } from "../src/app";

// 収集を週 1 回にしたので(#79)、日付の指定がないときは記事のある直近の日を開く
const deps: AppDeps = {
  fetch: async () => new Response("not used", { status: 500 }),
  verifyAccess: async () => true,
  now: () => new Date("2026-11-26T03:00:00Z"),
};

function request(path: string): Request {
  return new Request(`https://nook-viewer.example.workers.dev${path}`);
}

async function clearMarkdown(): Promise<void> {
  const listed = await env.NOOK_BUCKET.list();
  await Promise.all(listed.objects.map((object) => env.NOOK_BUCKET.delete(object.key)));
}

beforeEach(clearMarkdown);

describe("opening the latest day with articles (#79)", () => {
  it("redirects home and the reader to the latest collected day", async () => {
    await env.NOOK_BUCKET.put("jp_tech_news/2026-11-16.md", "# 古い記事\n\n本文");
    await env.NOOK_BUCKET.put("tech_news/2026-11-23.md", "# 月曜の記事\n\n本文");
    await env.NOOK_BUCKET.put("_state/tech_news/2026-11-25.json", "{}");

    const home = await handleRequest(request("/"), env, deps);
    const read = await handleRequest(request("/read?tab=jp_tech_news"), env, deps);

    expect(home.status).toBe(302);
    expect(home.headers.get("location")).toBe("https://nook-viewer.example.workers.dev/?date=2026-11-23");
    expect(read.status).toBe(302);
    expect(read.headers.get("location")).toBe(
      "https://nook-viewer.example.workers.dev/read?tab=jp_tech_news&date=2026-11-23",
    );
  });

  it("stays on today when today has articles, or when nothing was collected recently", async () => {
    await env.NOOK_BUCKET.put("tech_news/2026-11-26.md", "# 今日の記事\n\n本文");
    const today = await handleRequest(request("/"), env, deps);
    await clearMarkdown();
    const empty = await handleRequest(request("/"), env, deps);
    const explicit = await handleRequest(request("/?date=2026-11-20"), env, deps);

    expect(today.status).toBe(200);
    expect(empty.status).toBe(200);
    expect(explicit.status).toBe(200);
  });
});
