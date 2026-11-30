import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { type AppDeps, handleRequest } from "../src/app";

const DAY = "2026-11-21";
const deps: AppDeps = {
  fetch: async () => new Response("not used", { status: 500 }),
  verifyAccess: async () => true,
  now: () => new Date("2026-11-26T03:00:00Z"),
};

function request(path: string): Request {
  return new Request(`https://nook-viewer.example.workers.dev${path}`);
}

function viewerState(html: string) {
  return JSON.parse(html.split('<script id="viewer-state" type="application/json">')[1].split("</script>")[0]);
}

beforeEach(async () => {
  const listed = await env.NOOK_BUCKET.list();
  await Promise.all(listed.objects.map((object) => env.NOOK_BUCKET.delete(object.key)));
  await env.NOOK_BUCKET.put(`tech_news/${DAY}.md`, "# 海外の記事\n\n[View on TechCrunch](https://tc.example/a)\n\n本文");
  await env.NOOK_BUCKET.put(`jp_tech_news/${DAY}.md`, "# 国内の記事\n\n[View on Zenn](https://zenn.dev/a)\n\n本文\n\n---\n\n# 国内の二本目\n\n本文");
});

describe("ジャンルの「すべて」(#102)", () => {
  it("lists every tab's articles in 国内・海外・論文 order on /read?tab=all", async () => {
    const html = await (await handleRequest(request(`/read?date=${DAY}&tab=all`), env, deps)).text();
    const state = viewerState(html);

    expect(state.current_app).toBe("all");
    expect(html).toContain('<span id="current-tab-label" class="brand-tab">すべて</span>');
    // 最初の記事は国内(国内・海外・論文の順の先頭)
    expect(html).toMatch(/<article id="article-view" class="article-view" data-article-id="article-jp_tech_news-/);
    expect(html).toMatch(
      /class="tab-item" href="\/read\?tab=all&amp;date=2026-11-21" data-app-name="all" aria-current="page">\s*<span class="tab-name">すべて<\/span>\s*<span class="tab-count">3 件<\/span>/,
    );
  });

  it("shows すべて at the top of the genre list without marking it current on other tabs", async () => {
    const html = await (await handleRequest(request(`/read?date=${DAY}&tab=tech_news`), env, deps)).text();

    const groups = html.split('<div id="tab-groups" class="tab-groups">')[1];
    expect(groups.indexOf('data-app-name="all"')).toBeLessThan(groups.indexOf('data-app-name="jp_tech_news"'));
    expect(html).not.toMatch(/data-app-name="all" aria-current/);
  });

  it("falls back to the first tab for an unknown tab name", async () => {
    const html = await (await handleRequest(request(`/read?date=${DAY}&tab=nope`), env, deps)).text();

    expect(viewerState(html).current_app).not.toBe("nope");
  });
});
