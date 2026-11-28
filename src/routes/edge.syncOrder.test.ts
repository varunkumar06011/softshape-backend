// ─────────────────────────────────────────────────────────────────────────────
// edge.syncOrder.test.ts — POST /api/edge/sync-order replies as soon as the
// order and bill are committed; the slow stock deduction and its socket events
// follow after the reply. The settle time is saved in the same commit (so the
// deduction retry job can finish an interrupted deduction), and admin screens
// are signalled for a bill but not for a KOT-only push. Database is faked.
// ─────────────────────────────────────────────────────────────────────────────

import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const h = vi.hoisted(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
  const calls: Array<{ model: string; op: string; args: any }> = [];
  const emits: Array<{ room: string; event: string; payload: any }> = [];
  const deduction = { started: false, done: false, release: () => {} };
  const existingOrder = { current: null as any };

  const result = (model: string, op: string, args: any): any => {
    if (model === "order" && op === "findUnique") {
      // processTransactionSideEffects() reads the committed order with its table
      if (args?.include?.table) return { id: "o1", status: "PAID", isExtraTable: false, table: { id: "t1", number: 5, sectionId: "s1" } };
      return existingOrder.current;
    }
    if (model === "table" && op === "findUnique") return { id: "t1" };
    if (op === "findUnique" || op === "findFirst") return null;
    if (op === "findMany") return [];
    if (op === "updateMany" || op === "deleteMany") return { count: 0 };
    return { id: args?.data?.id || "x" };
  };
  const client: any = new Proxy({}, {
    get(_t, model: string) {
      if (model === "$transaction") return async (fn: any) => fn(client);
      if (model === "$queryRaw") return async () => [{ id: "o1", inventoryDeducted: false, barInventoryDeducted: true, settledAt: null }];
      return new Proxy({}, {
        get(_t2, op: string) {
          return async (args: any) => { calls.push({ model, op, args }); return result(model, op, args); };
        },
      });
    },
  });
  return { calls, emits, deduction, existingOrder, client };
});

vi.mock("../lib/prisma", () => ({ default: h.client, basePrisma: h.client, runWithExplicitTenantScope: (_s: any, fn: any) => fn() }));
vi.mock("../middleware/auth", () => ({
  authenticateEdge: (req: any, _res: any, next: any) => { req.user = { restaurantId: "r1" }; next(); },
}));
vi.mock("../lib/logger", () => ({ default: { info() {}, warn() {}, error() {}, debug() {} } }));
vi.mock("../socket", () => ({
  getIo: () => ({ to: (room: string) => ({ emit: (event: string, payload: any) => { h.emits.push({ room, event, payload }); } }) }),
}));
vi.mock("../lib/cache", () => ({ cacheClear: vi.fn(async () => {}) }));
vi.mock("../lib/tenantContext", () => ({ resolveTenantContext: async () => ({ organizationId: "org1" }) }));
vi.mock("../lib/salesSignal", () => ({ notifySalesChanged: vi.fn() }));
vi.mock("../lib/transactionHelpers", () => ({ getNextTxnNumber: async () => 7, completedTxnWhere: () => ({}) }));
vi.mock("../services/paymentSummaryService", () => ({
  normalizeSettlementAllocations: (x: any) => ({ cashAmount: x.grandTotal, cardAmount: 0, upiAmount: 0, otherAmount: 0, cashTipAmount: 0, cardTipAmount: 0, upiTipAmount: 0, otherTipAmount: 0 }),
}));
vi.mock("../services/inventoryService", () => ({
  reverseBarDeductionForOrderItem: vi.fn(async () => {}),
  deductInventoryForOrder: vi.fn(() => {
    h.deduction.started = true;
    return new Promise((resolve) => {
      h.deduction.release = () => { h.deduction.done = true; resolve({ inventoryUpdates: [], barDeductionErrors: [], kitchenDeductionErrors: [] }); };
    });
  }),
}));

import router from "./edge";
import { cacheClear } from "../lib/cache";
import { notifySalesChanged } from "../lib/salesSignal";

const app = express();
app.use(express.json());
app.use("/api/edge", router);

const SETTLED_AT = Date.UTC(2026, 10, 28, 14, 30, 0);
const payload = (withBill = true) => ({
  snapshotRevision: 3,
  order: { id: "o1", table_id: "t1", status: "SETTLED", total_amount: 500, updated_at: SETTLED_AT + 2000 },
  items: [],
  kots: [],
  transactions: withBill ? [{ localTxnId: "lt1", paymentMethod: "CASH", grandTotal: 500, subtotal: 500, settledAt: SETTLED_AT }] : [],
});
const tick = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  h.calls.length = 0;
  h.emits.length = 0;
  h.deduction.started = false;
  h.deduction.done = false;
  h.existingOrder.current = { id: "o1", status: "PREPARING", settledAt: null, dayClosedAt: null };
  vi.mocked(cacheClear).mockClear();
  vi.mocked(notifySalesChanged).mockClear();
});

describe("POST /api/edge/sync-order", () => {
  it("replies once the bill is committed, before the stock deduction finishes", async () => {
    const r = await request(app).post("/api/edge/sync-order").send(payload());
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ outcome: "applied", orderId: "o1", appliedRevision: 3 });
    expect(h.calls.some((c) => c.model === "transaction" && c.op === "create")).toBe(true); // bill saved before the reply
    expect(h.deduction.done).toBe(false); // deduction still running
    expect(notifySalesChanged).toHaveBeenCalledWith("r1"); // admin screens told at commit
    expect(h.emits.find((e) => e.event === "order:paid")).toBeUndefined(); // that comes with the deduction

    await tick();
    expect(h.deduction.started).toBe(true);
    h.deduction.release();
    await tick();
    expect(h.emits.find((e) => e.event === "order:paid")?.payload).toMatchObject({ orderId: "o1", tableId: "t1" });
    expect(h.emits.find((e) => e.event === "order:updated")?.payload).toMatchObject({ orderId: "o1", status: "PAID" });
    expect(h.calls.some((c) => c.model === "kot" && c.op === "deleteMany")).toBe(true); // KOT cleanup still runs
  });

  it("saves the settle time in the same commit as the PAID status", async () => {
    await request(app).post("/api/edge/sync-order").send(payload());
    const write = h.calls.find((c) => c.model === "order" && c.op === "update" && c.args?.data?.status === "PAID");
    expect(write?.args.data.settledAt).toEqual(new Date(SETTLED_AT));
    h.deduction.release();
    await tick();
  });

  it("keeps an existing settle time", async () => {
    h.existingOrder.current = { id: "o1", status: "PAID", settledAt: new Date(SETTLED_AT - 60_000), dayClosedAt: null };
    await request(app).post("/api/edge/sync-order").send(payload());
    const write = h.calls.find((c) => c.model === "order" && c.op === "update" && c.args?.data?.status === "PAID");
    expect(write?.args.data).not.toHaveProperty("settledAt");
    h.deduction.release();
    await tick();
  });

  it("does not signal admin screens for a push with no bill (KOT only)", async () => {
    const r = await request(app).post("/api/edge/sync-order").send({ ...payload(false), order: { ...payload(false).order, status: "PREPARING" } });
    expect(r.status).toBe(200);
    expect(notifySalesChanged).not.toHaveBeenCalled();
    expect(cacheClear).toHaveBeenCalled(); // caches are still refreshed
    await tick();
  });
});
