// ─────────────────────────────────────────────────────────────────────────────
// cache.test.ts — a clear must reach the cached routes it names. Clears name a
// family ("reports:*", "menu:") while each route caches under its own prefix
// ("reports:daily-sales"); before the fix no clear ever matched, so reports
// served pre-payment numbers until their TTL ran out. Redis is faked in memory.
// ─────────────────────────────────────────────────────────────────────────────

import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

vi.mock("ioredis", () => {
  const store = new Map<string, string>();
  class FakeRedis {
    status = "ready";
    on() { return this; }
    async get(k: string) { return store.has(k) ? store.get(k)! : null; }
    async set(k: string, v: string, ..._args: unknown[]) { store.set(k, v); return "OK"; }
    async incr(k: string) { const n = Number(store.get(k) || 0) + 1; store.set(k, String(n)); return n; }
    async del(k: string) { return store.delete(k) ? 1 : 0; }
  }
  return { default: FakeRedis };
});

vi.hoisted(() => { process.env.REDIS_URL = "redis://fake"; }); // before cache.ts loads
import { cacheMiddleware, cacheClear, clearCache, _familyVersion } from "./cache";

const v = (prefix: string, org = "org1") => _familyVersion(prefix, org);

describe("cache clears reach the routes they name", () => {
  it("reports:* reaches every report route of that organization only", async () => {
    const [daily, items, otherOrg, menu] = await Promise.all([v("reports:daily-sales"), v("reports:itemwise-sales-v5"), v("reports:daily-sales", "org2"), v("menu:items")]);
    await cacheClear("reports:*", "org1");
    expect(await v("reports:daily-sales")).not.toBe(daily);
    expect(await v("reports:itemwise-sales-v5")).not.toBe(items);
    expect(await v("reports:daily-sales", "org2")).toBe(otherOrg); // another business is untouched
    expect(await v("menu:items")).toBe(menu); // another family is untouched
  });

  it("matches the exact families the settle path clears", async () => {
    const pairs: Array<[string, string]> = [
      ["sections:list:*", "sections:list"],
      ["stats:today:*", "stats:today"],
      ["venue:sections:*", "venue:sections"],
      ["tables:*", "tables:flat"],
      ["tables:*", "tables:list"],
      ["analytics:*", "analytics:top-items"],
    ];
    for (const [clear, route] of pairs) {
      const before = await v(route);
      await cacheClear(clear, "org1");
      expect(await v(route), `${clear} should reach ${route}`).not.toBe(before);
    }
    const prices = await v("venue:all-prices");
    await cacheClear("venue:sections:*", "org1");
    expect(await v("venue:all-prices")).toBe(prices); // a sibling family is untouched
  });

  it("a global clear reaches every organization", async () => {
    const [a, b] = await Promise.all([v("menu:items", "org1"), v("menu:items", "org2")]);
    await clearCache("menu:");
    expect(await v("menu:items", "org1")).not.toBe(a);
    expect(await v("menu:items", "org2")).not.toBe(b);
  });
});

describe("cacheMiddleware", () => {
  let computed = 0;
  const app = express();
  app.use((req: any, _res, next) => { req.user = { organizationId: "org9", activeRestaurantId: "r9" }; next(); });
  app.get("/daily-sales", cacheMiddleware("reports:daily-sales", 30_000), (_req, res) => { computed += 1; res.json({ computed }); });

  beforeEach(() => { computed = 0; });

  it("serves the cache until a payment clears reports:*, then recomputes", async () => {
    const first = await request(app).get("/daily-sales?d=1");
    await new Promise((r) => setTimeout(r, 10)); // the cache write is fire-and-forget
    const cached = await request(app).get("/daily-sales?d=1");
    expect(cached.body).toEqual(first.body); // cached

    await cacheClear("reports:*", "org9"); // what a settle does
    const fresh = await request(app).get("/daily-sales?d=1");
    expect(fresh.body.computed).toBe(first.body.computed + 1); // recomputed, not the stale copy
  });
});
