import { verifyAccessJwt } from "./access";
import { handleRequest, todayInJapan } from "./app";
import { runArchiveIndexing } from "./archive";
import { viewerServiceNames } from "./content";
import { logEvent, type NookEnv } from "./env";
import { runScheduledDigest } from "./homeContext";

export default {
  fetch(request, env, ctx) {
    return handleRequest(request, env, {
      fetch: (input, init) => fetch(input, init),
      verifyAccess: verifyAccessJwt,
      now: () => new Date(),
      background: (promise) => ctx.waitUntil(promise),
    });
  },
  // 収集(06:17 JST 開始)のあとに、アーカイブの索引を入れ(#15)、週のまとめを作る(#86)。
  // まとめは作り済みなら何もしないので、収集の無い日に動いても Gemini は呼ばない
  async scheduled(_controller, env, ctx) {
    const now = new Date();
    ctx.waitUntil(
      runScheduledDigest(env, todayInJapan(now), now, (input, init) => fetch(input, init)).catch((error) =>
        logEvent("warn", { event: "scheduled_digest_failed", error: String(error) }),
      ),
    );
    ctx.waitUntil(
      runArchiveIndexing({
        db: env.DB,
        bucket: env.NOOK_BUCKET,
        appNames: viewerServiceNames(env),
        today: todayInJapan(now),
        now,
      }),
    );
  },
} satisfies ExportedHandler<NookEnv>;
