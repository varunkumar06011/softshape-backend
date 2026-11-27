// ─────────────────────────────────────────────────────────────────────────────
// nsnc.test.ts — NSNC route (/api/nsnc/:code): sign-in required, the T1 token
// must belong to the outlet in the URL, input checks, the "no key" state, and
// that the answer (never the key) is returned. The AI agent itself is stubbed.
// ─────────────────────────────────────────────────────────────────────────────

import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";

const seen = vi.hoisted(() => ({ ctx: null as any, question: "", history: [] as any[] }));

vi.mock("../lib/prisma", () => {
  const outlets = [
    { id: "o1", name: "V Grand", isActive: true, restaurantCode: "VGR", organizationId: "org1" },
    { id: "o2", name: "V Grand Kandukur", isActive: true, restaurantCode: "VGK", organizationId: "org1" },
    { id: "x9", name: "Other Business", isActive: true, restaurantCode: "OTH", organizationId: "org2" },
  ];
  return {
    basePrisma: {
      outlet: {
        findFirst: async ({ where }: any) => outlets.find((o) => (where.restaurantCode ? o.restaurantCode === where.restaurantCode : o.id === where.id)) ?? null,
        findMany: async ({ where }: any) => outlets.filter((o) => o.organizationId === where.organizationId && o.isActive),
      },
      t1User: { findFirst: async ({ where }: any) => (where.id === "u1" && where.outletId === "o1" ? { id: "u1", outletId: "o1", displayName: "Vasavi", username: "vasavi", isActive: true } : null) },
    },
  };
});

vi.mock("../services/nsnc/agent", () => {
  class NsncError extends Error { constructor(public status: number, m: string) { super(m); } }
  return {
    NsncError,
    nsncEnabled: () => !!process.env.GEMINI_API_KEY,
    askNsnc: async (ctx: any, question: string, history: any[]) => {
      seen.ctx = ctx; seen.question = question; seen.history = history;
      if (question === "slow") throw new NsncError(504, "NSNC took too long.");
      return { answer: "**900 eggs** were used.", sources: [{ tool: "store_stock", label: "Store portal", args: { from: "2026-11-01", to: "2026-11-26", search: "egg" } }], model: "test", ms: 5 };
    },
  };
});

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
import router, { _resetNsncLimits } from "./nsnc";
import { _resetT1Limits } from "./t1Portal";

const app = express();
app.use(express.json());
app.use("/api/nsnc", router);
const token = (outletId = "o1", uid = "u1") => jwt.sign({ uid, outletId }, process.env.JWT_SECRET!, { audience: "t1-portal", expiresIn: "1h" });

beforeEach(() => { _resetNsncLimits(); _resetT1Limits(); process.env.GEMINI_API_KEY = "test-key"; });

describe("NSNC route", () => {
  it("needs a T1 sign-in", async () => {
    const r = await request(app).post("/api/nsnc/VGR/ask").send({ question: "eggs?" });
    expect(r.status).toBe(401);
  });

  it("refuses a token from another outlet", async () => {
    const r = await request(app).post("/api/nsnc/OTH/ask").set("Authorization", `Bearer ${token()}`).send({ question: "eggs?" });
    expect(r.status).toBe(401);
  });

  it("checks the question", async () => {
    const r = await request(app).post("/api/nsnc/VGR/ask").set("Authorization", `Bearer ${token()}`).send({ question: " " });
    expect(r.status).toBe(400);
  });

  it("says when the AI key is not set", async () => {
    delete process.env.GEMINI_API_KEY;
    const s = await request(app).get("/api/nsnc/VGR/status").set("Authorization", `Bearer ${token()}`);
    expect(s.body).toEqual({ enabled: false });
    const r = await request(app).post("/api/nsnc/VGR/ask").set("Authorization", `Bearer ${token()}`).send({ question: "eggs?" });
    expect(r.status).toBe(503);
  });

  it("answers with the business's outlets only and never returns the key", async () => {
    const r = await request(app).post("/api/nsnc/VGR/ask").set("Authorization", `Bearer ${token()}`).send({
      question: "How many eggs were used?",
      history: [{ role: "model", text: "dropped: history must start with the user" }, { role: "user", text: "hi" }, { role: "model", text: "hello" }],
    });
    expect(r.status).toBe(200);
    expect(r.body.answer).toContain("900 eggs");
    expect(r.body.sources).toEqual([{ label: "Store portal", from: "2026-11-01", to: "2026-11-26", search: "egg" }]);
    expect(JSON.stringify(r.body)).not.toContain("test-key");
    expect(seen.ctx.outlets.map((o: any) => o.id)).toEqual(["o1", "o2"]); // not the other business
    expect(seen.ctx.homeOutletId).toBe("o1");
    expect(seen.history).toEqual([{ role: "user", text: "hi" }, { role: "model", text: "hello" }]);
  });

  it("passes agent errors through with their status", async () => {
    const r = await request(app).post("/api/nsnc/VGR/ask").set("Authorization", `Bearer ${token()}`).send({ question: "slow" });
    expect(r.status).toBe(504);
    expect(r.body.error).toMatch(/too long/);
  });
});
