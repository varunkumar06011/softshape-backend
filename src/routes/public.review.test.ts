// ─────────────────────────────────────────────────────────────────────────────
// public.review.test.ts — the outlet's Google review link and the public
// GET /api/public/review/:slug used by the customer review QR page.
// Database and cache are faked.
// ─────────────────────────────────────────────────────────────────────────────

import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { normalizeGoogleReviewUrl, parseGoogleReviewSetting, readGoogleReviewSetting } from "../lib/googleReview";

const h = vi.hoisted(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
  return {
    outlet: null as any,
    dishes: [] as Array<{ name: string }>,
    cache: new Map<string, unknown>(),
    queries: 0,
  };
});

vi.mock("../lib/prisma", () => {
  const client = {
    outlet: { findUnique: vi.fn(async () => h.outlet) },
    $queryRaw: vi.fn(async () => { h.queries++; return h.dishes; }),
  };
  return { default: client, basePrisma: client };
});
vi.mock("../lib/cache", () => ({
  cacheGet: vi.fn(async (k: string) => (h.cache.has(k) ? h.cache.get(k) : null)),
  cacheSet: vi.fn(async (k: string, v: unknown) => { h.cache.set(k, v); }),
  getRedisClient: () => null,
}));
vi.mock("../lib/logger", () => ({ default: { info() {}, warn() {}, error() {}, debug() {} } }));
vi.mock("../socket", () => ({ getIo: () => ({ to: () => ({ emit() {} }) }) }));

import { publicRouter } from "./public";

const app = express();
app.use(express.json());
app.use("/api/public", publicRouter);

const REVIEW_URL = "https://g.page/r/CabcDEF123/review";

beforeEach(() => {
  h.cache.clear();
  h.queries = 0;
  h.dishes = [{ name: "Chicken Biryani" }, { name: " Paneer Tikka " }];
  h.outlet = { id: "o1", name: "Vgrand Lounge", isActive: true, enabledModules: { managerTabs: { x: 1 }, googleReview: { url: REVIEW_URL, enabled: true } } };
});

describe("Google review link checks", () => {
  it("accepts Google review links and empty input", () => {
    expect(normalizeGoogleReviewUrl(REVIEW_URL)).toBe(REVIEW_URL);
    expect(normalizeGoogleReviewUrl("  https://search.google.com/local/writereview?placeid=ChIJ123 ")).toBe("https://search.google.com/local/writereview?placeid=ChIJ123");
    expect(normalizeGoogleReviewUrl("")).toBeNull();
    expect(normalizeGoogleReviewUrl(null)).toBeNull();
  });

  it("refuses other sites, http and bad text so the page can never redirect elsewhere", () => {
    for (const bad of ["https://evil.example/review", "http://g.page/r/x/review", "g.page/r/x/review", "https://g.page.evil.com/r", "javascript:alert(1)", "https://user:pw@g.page/r/x"]) {
      expect(() => normalizeGoogleReviewUrl(bad)).toThrow();
    }
  });

  it("needs a link to turn on; an empty link turns it off", () => {
    expect(parseGoogleReviewSetting({ url: REVIEW_URL, enabled: true })).toEqual({ url: REVIEW_URL, enabled: true });
    expect(parseGoogleReviewSetting({ url: REVIEW_URL, enabled: false })).toEqual({ url: REVIEW_URL, enabled: false });
    expect(parseGoogleReviewSetting({ url: "", enabled: false })).toEqual({ url: null, enabled: false });
    expect(() => parseGoogleReviewSetting({ url: "", enabled: true })).toThrow(/link/);
    expect(() => parseGoogleReviewSetting("x")).toThrow();
  });

  it("reads saved settings safely", () => {
    expect(readGoogleReviewSetting(null)).toEqual({ url: null, enabled: false });
    expect(readGoogleReviewSetting({ googleReview: { url: "https://evil.example", enabled: true } })).toEqual({ url: null, enabled: false });
    expect(readGoogleReviewSetting({ googleReview: { url: REVIEW_URL, enabled: true } })).toEqual({ url: REVIEW_URL, enabled: true });
  });
});

describe("GET /api/public/review/:slug", () => {
  it("returns only the name, the review link and popular dishes", async () => {
    const r = await request(app).get("/api/public/review/vgrand-lounge");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ name: "Vgrand Lounge", reviewUrl: REVIEW_URL, dishes: ["Chicken Biryani", "Paneer Tikka"] });
    expect(r.body).not.toHaveProperty("enabledModules");
  });

  it("caches the dish list", async () => {
    await request(app).get("/api/public/review/vgrand-lounge");
    await request(app).get("/api/public/review/vgrand-lounge");
    expect(h.queries).toBe(1);
  });

  it("is 404 when the outlet is missing, inactive, switched off or has no valid link", async () => {
    const cases = [
      null,
      { ...h.outlet, isActive: false },
      { ...h.outlet, enabledModules: { googleReview: { url: REVIEW_URL, enabled: false } } },
      { ...h.outlet, enabledModules: { googleReview: { url: "https://evil.example/x", enabled: true } } },
      { ...h.outlet, enabledModules: {} },
    ];
    for (const outlet of cases) {
      h.outlet = outlet;
      const r = await request(app).get("/api/public/review/vgrand-lounge");
      expect(r.status).toBe(404);
      expect(r.body.reviewUrl).toBeUndefined();
    }
  });
});
