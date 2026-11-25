// ─────────────────────────────────────────────────────────────────────────────
// t1Portal.test.ts — T1 Task Portal (/api/t1) against an in-memory stand-in DB.
// Covers: owner-only accountant creation, login, save / versioning / conflicts,
// revisions kept on every save, last-week lookup, and input validation.
// ─────────────────────────────────────────────────────────────────────────────

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import bcrypt from "bcryptjs";

type Row = Record<string, any>;
const db = vi.hoisted(() => ({ users: [] as Row[], reports: [] as Row[], revs: [] as Row[], owners: [] as Row[], seq: 0 }));

vi.mock("@prisma/client", () => ({
  Prisma: { PrismaClientKnownRequestError: class extends Error { code = "P2002"; } },
}));

vi.mock("../lib/prisma", () => {
  const match = (row: Row, where: Row = {}) => Object.entries(where).every(([k, v]) => {
    if (v && typeof v === "object" && ("gte" in v || "lte" in v)) return (!v.gte || row[k] >= v.gte) && (!v.lte || row[k] <= v.lte);
    return v === undefined || row[k] === v;
  });
  const flat = (where: Row) => (where.outletId_date_branch ? where.outletId_date_branch : where);
  const table = (rows: () => Row[], prefix: string) => ({
    findFirst: async ({ where }: Row = {}) => rows().find((r) => match(r, where)) ?? null,
    findUnique: async ({ where }: Row) => rows().find((r) => match(r, flat(where))) ?? null,
    findMany: async ({ where }: Row = {}) => rows().filter((r) => match(r, where)),
    count: async ({ where }: Row = {}) => rows().filter((r) => match(r, where)).length,
    create: async ({ data }: Row) => {
      if (prefix === "u" && rows().some((r) => r.outletId === data.outletId && r.username === data.username)) {
        const { Prisma } = await import("@prisma/client");
        throw new (Prisma as any).PrismaClientKnownRequestError("dup");
      }
      const now = new Date(2026, 10, 1, 0, 0, ++db.seq);
      const row = { id: `${prefix}${db.seq}`, createdAt: now, updatedAt: now, isActive: true, ...data };
      rows().push(row);
      return row;
    },
    update: async ({ where, data }: Row) => {
      const row = rows().find((r) => r.id === where.id)!;
      Object.assign(row, data, { updatedAt: new Date(2026, 10, 1, 0, 0, ++db.seq) });
      return row;
    },
  });
  const tx: Row = {
    t1User: table(() => db.users, "u"),
    t1Report: table(() => db.reports, "r"),
    t1ReportRevision: table(() => db.revs, "v"),
    user: { findFirst: async ({ where }: Row) => db.owners.find((o) => o.email === where.email) ?? null },
    outletAccess: { findFirst: async () => null },
    outlet: { findFirst: async ({ where }: Row) => (where.restaurantCode === "VGR" ? { id: "o1", name: "V Grand", isActive: true, restaurantCode: "VGR" } : null) },
  };
  tx.$transaction = async (fn: (t: Row) => unknown) => fn(tx);
  return { basePrisma: tx };
});

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
import router, { _resetT1Limits, sanitizeData } from "./t1Portal";

const app = express();
app.use(express.json());
app.use("/api/t1", router);
const OWNER = { ownerEmail: "owner@vg.test", ownerPassword: "ownerpass" };

beforeAll(async () => {
  db.owners.push({ id: "own1", name: "Owner", email: "owner@vg.test", role: "OWNER", isActive: true, outletId: "o1", passwordHash: await bcrypt.hash("ownerpass", 4) });
});
beforeEach(() => {
  db.users.length = 0; db.reports.length = 0; db.revs.length = 0; db.seq = 0;
  _resetT1Limits();
});

async function makeAccountant() {
  await request(app).post("/api/t1/VGR/owner/accountants").send({ ...OWNER, username: "ravi", name: "Ravi", password: "secret1" }).expect(201);
  const r = await request(app).post("/api/t1/VGR/login").send({ username: "ravi", password: "secret1" }).expect(200);
  return `Bearer ${r.body.token}`;
}

describe("T1 portal", () => {
  it("unknown outlet code → 404", async () => {
    await request(app).get("/api/t1/NOPE/info").expect(404);
  });

  it("only the owner can create accountants", async () => {
    const bad = await request(app).post("/api/t1/VGR/owner/accountants").send({ ownerEmail: "owner@vg.test", ownerPassword: "wrong", username: "x1x", name: "X", password: "secret1" });
    expect(bad.status).toBe(401);
    expect(db.users).toHaveLength(0);
    await makeAccountant();
    expect(db.users).toHaveLength(1);
    const dup = await request(app).post("/api/t1/VGR/owner/accountants").send({ ...OWNER, username: "ravi", name: "R2", password: "secret1" });
    expect(dup.status).toBe(409);
  });

  it("wrong password is rejected; reports need a session", async () => {
    await makeAccountant();
    await request(app).post("/api/t1/VGR/login").send({ username: "ravi", password: "nope" }).expect(401);
    await request(app).get("/api/t1/VGR/reports").expect(401);
  });

  it("saves, versions, keeps every revision and refuses stale saves", async () => {
    const auth = await makeAccountant();
    const url = "/api/t1/VGR/reports/2026-11-20/Ongole";
    const first = await request(app).put(url).set("Authorization", auth).send({ data: { cash: 100 }, baseVersion: 0 }).expect(200);
    expect(first.body.report.version).toBe(1);
    const second = await request(app).put(url).set("Authorization", auth).send({ data: { cash: 250 }, baseVersion: 1 }).expect(200);
    expect(second.body.report.version).toBe(2);

    const stale = await request(app).put(url).set("Authorization", auth).send({ data: { cash: 1 }, baseVersion: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.report.data.cash).toBe(250);

    const got = await request(app).get(url).set("Authorization", auth).expect(200);
    expect(got.body.report.data).toEqual({ cash: 250 });
    const hist = await request(app).get(`${url}/history`).set("Authorization", auth).expect(200);
    expect(hist.body.revisions.map((r: Row) => r.data.cash).sort()).toEqual([100, 250]);
  });

  it("returns the same branch's report from 7 days earlier", async () => {
    const auth = await makeAccountant();
    await request(app).put("/api/t1/VGR/reports/2026-11-13/Ongole").set("Authorization", auth).send({ data: { orders: 40 }, baseVersion: 0 }).expect(200);
    const r = await request(app).get("/api/t1/VGR/reports/2026-11-20/Ongole").set("Authorization", auth).expect(200);
    expect(r.body.report).toBeNull();
    expect(r.body.lastWeek.data.orders).toBe(40);
    const k = await request(app).get("/api/t1/VGR/reports/2026-11-20/Kandukur").set("Authorization", auth).expect(200);
    expect(k.body.lastWeek).toBeNull();
  });

  it("rejects bad dates, future dates and bad branches", async () => {
    const auth = await makeAccountant();
    await request(app).put("/api/t1/VGR/reports/2026-02-30/Ongole").set("Authorization", auth).send({ data: {}, baseVersion: 0 }).expect(400);
    await request(app).put("/api/t1/VGR/reports/2099-01-01/Ongole").set("Authorization", auth).send({ data: {}, baseVersion: 0 }).expect(400);
    await request(app).put("/api/t1/VGR/reports/2026-11-20/%3Cscript%3E").set("Authorization", auth).send({ data: {}, baseVersion: 0 }).expect(400);
  });

  it("disabled accountants lose access immediately", async () => {
    const auth = await makeAccountant();
    await request(app).post(`/api/t1/VGR/owner/accountants/${db.users[0].id}`).send({ ...OWNER, isActive: false }).expect(200);
    await request(app).get("/api/t1/VGR/reports").set("Authorization", auth).expect(401);
  });

  it("sanitizeData keeps plain JSON only", () => {
    expect(sanitizeData({ a: 1, b: "x", c: [true, null], "bad key!": 1, d: Infinity, e: { f: 2 } }))
      .toEqual({ a: 1, b: "x", c: [true, null], d: null, e: { f: 2 } });
  });
});
