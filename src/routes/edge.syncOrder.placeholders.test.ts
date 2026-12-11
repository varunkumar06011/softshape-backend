// ─────────────────────────────────────────────────────────────────────────────
// edge.syncOrder.placeholders.test.ts — a cashier PC bill naming menu items the
// cloud doesn't have is saved (hidden placeholders) instead of rejected; a bill
// first arriving > 48 h after settlement takes no stock out; placeholders are
// never sent back to PCs by /api/edge/config or /api/edge/changes.
// Database is faked.
// ─────────────────────────────────────────────────────────────────────────────

import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const h = vi.hoisted(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
  const calls: Array<{ model: string; op: string; args: any }> = [];
  const state = { existingOrder: null as any, knownMenuItems: ["known1"] as string[] };

  const result = (model: string, op: string, args: any): any => {
    if (model === "outlet" && op === "findUnique") return { id: "r1", organizationId: "org1" };
    if (model === "order" && op === "findUnique") {
      if (args?.include?.table) return { id: "o1", status: "PAID", isExtraTable: false, table: { id: "t1", number: 5, sectionId: "s1" } };
      return state.existingOrder;
    }
    if (model === "table" && op === "findUnique") return { id: "t1" };
    if (op === "findUnique" || op === "findFirst") return null;
    if (op === "findMany") return [];
    if (op === "updateMany" || op === "deleteMany") return { count: 0 };
    if (op === "createMany") return { count: args?.data?.length ?? 0 };
    if (op === "createManyAndReturn") return (args?.data ?? []).map((d: any) => ({ id: d.id }));
    return { id: args?.data?.id || "x" };
  };
  const client: any = new Proxy({}, {
    get(_t, model: string) {
      if (model === "$transaction") return async (fn: any) => fn(client);
      if (model === "$queryRaw") {
        return async (q: any) => {
          const text = Array.isArray(q?.strings) ? q.strings.join("?") : String(q?.sql ?? "");
          if (text.includes('"MenuItem"')) {
            calls.push({ model: "$raw", op: "menuItemExists", args: q.values });
            return (q.values as string[]).filter((id) => state.knownMenuItems.includes(id)).map((id) => ({ id }));
          }
          return [{ id: "o1", inventoryDeducted: true, barInventoryDeducted: true, settledAt: null }];
        };
      }
      return new Proxy({}, {
        get(_t2, op: string) {
          return async (args: any) => { calls.push({ model, op, args }); return result(model, op, args); };
        },
      });
    },
  });
  return { calls, state, client };
});

vi.mock("../lib/prisma", () => ({ default: h.client, basePrisma: h.client, runWithExplicitTenantScope: (_s: any, fn: any) => fn() }));
vi.mock("../middleware/auth", () => ({
  authenticateEdge: (req: any, _res: any, next: any) => { req.user = { restaurantId: "r1" }; next(); },
}));
vi.mock("../lib/logger", () => ({ default: { info() {}, warn() {}, error() {}, debug() {} } }));
vi.mock("../socket", () => ({ getIo: () => ({ to: () => ({ emit() {} }) }) }));
vi.mock("../lib/cache", () => ({ cacheClear: vi.fn(async () => {}) }));
vi.mock("../lib/tenantContext", () => ({ resolveTenantContext: async () => ({ organizationId: "org1" }) }));
vi.mock("../lib/salesSignal", () => ({ notifySalesChanged: vi.fn() }));
vi.mock("../lib/transactionHelpers", () => ({ getNextTxnNumber: async () => 7, completedTxnWhere: () => ({}) }));
vi.mock("../services/paymentSummaryService", () => ({
  normalizeSettlementAllocations: (x: any) => ({ cashAmount: x.grandTotal, cardAmount: 0, upiAmount: 0, otherAmount: 0, cashTipAmount: 0, cardTipAmount: 0, upiTipAmount: 0, otherTipAmount: 0 }),
}));
vi.mock("../services/inventoryService", () => ({
  reverseBarDeductionForOrderItem: vi.fn(async () => {}),
  deductInventoryForOrder: vi.fn(async () => ({ inventoryUpdates: [], barDeductionErrors: [], kitchenDeductionErrors: [] })),
}));

import router from "./edge";
import { PLACEHOLDER_CATEGORY_PREFIX } from "../lib/edgeMenuPlaceholders";

const app = express();
app.use(express.json());
app.use("/api/edge", router);

const HOUR = 60 * 60 * 1000;
const bill = (settledAt: number, items: any[], kots: any[] = []) => ({
  snapshotRevision: 4,
  order: { id: "o1", table_id: "t1", status: "SETTLED", total_amount: 700, bill_number: "12", updated_at: settledAt + 2000 },
  items,
  kots,
  transactions: [{ localTxnId: "lt1", paymentMethod: "CASH", grandTotal: 700, subtotal: 700, settledAt }],
});
const knownLine = { id: "oi1", menu_item_id: "known1", name: "Chicken Dum Biryani", price: 250, quantity: 1 };
const unknownLine = { id: "oi2", menu_item_id: "pc-only-1", name: "Mutton Mandi", price: 450, quantity: 1, menu_type: "FOOD" };
const tick = () => new Promise((r) => setTimeout(r, 20));
const find = (model: string, op: string) => h.calls.filter((c) => c.model === model && c.op === op);

beforeEach(() => {
  h.calls.length = 0;
  h.state.existingOrder = null; // new order
  h.state.knownMenuItems = ["known1"];
});

describe("sync-order: items missing from the cloud menu", () => {
  it("saves the bill with a hidden placeholder instead of rejecting it", async () => {
    const r = await request(app).post("/api/edge/sync-order").send(bill(Date.now() - 60_000, [knownLine, unknownLine]));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ outcome: "applied", orderId: "o1", appliedRevision: 4 });

    const items = find("menuItem", "createManyAndReturn");
    expect(items).toHaveLength(1);
    expect(items[0].args.data).toHaveLength(1);
    expect(items[0].args.data[0]).toMatchObject({ id: "pc-only-1", name: "Mutton Mandi", basePrice: 450, isDeleted: true, isAvailable: false });
    expect(find("category", "createMany")[0].args.data[0].id.startsWith(PLACEHOLDER_CATEGORY_PREFIX)).toBe(true);
    expect(find("orderItem", "create").map((c) => c.args.data.menuItemId)).toEqual(["known1", "pc-only-1"]);
    expect(find("transaction", "create")).toHaveLength(1); // the bill itself
    expect(find("auditLog", "createMany")[0].args.data[0]).toMatchObject({ action: "MENU_ITEM_PLACEHOLDER_CREATED", entityId: "pc-only-1" });
    await tick();
  });

  it("also covers an item that only appears on a KOT", async () => {
    const kots = [{ id: "k1", kot_number: 3, items: [{ id: "ki1", order_item_id: "oi1", menu_item_id: "kot-only", name: "Lime Soda", price: 60 }] }];
    await request(app).post("/api/edge/sync-order").send(bill(Date.now() - 60_000, [knownLine], kots));
    expect(find("menuItem", "createManyAndReturn")[0].args.data.map((m: any) => m.id)).toEqual(["kot-only"]);
    await tick();
  });

  it("writes nothing extra when every item is known", async () => {
    await request(app).post("/api/edge/sync-order").send(bill(Date.now() - 60_000, [knownLine]));
    expect(find("$raw", "menuItemExists")).toHaveLength(1);
    expect(find("menuItem", "createManyAndReturn")).toHaveLength(0);
    expect(find("category", "createMany")).toHaveLength(0);
    await tick();
  });
});

describe("sync-order: late bills take no stock out", () => {
  it("a new bill settled 3 days ago is saved with both stock flags set and an audit entry", async () => {
    await request(app).post("/api/edge/sync-order").send(bill(Date.now() - 72 * HOUR, [knownLine]));
    const create = find("order", "create")[0];
    expect(create.args.data).toMatchObject({ status: "PAID", inventoryDeducted: true, barInventoryDeducted: true });
    expect(find("auditLog", "create")[0].args.data).toMatchObject({ action: "LATE_BILL_STOCK_SKIPPED", entityId: "o1" });
    await tick();
  });

  it("an existing unpaid order paid late is updated the same way", async () => {
    h.state.existingOrder = { id: "o1", status: "PREPARING", settledAt: null, dayClosedAt: null };
    await request(app).post("/api/edge/sync-order").send(bill(Date.now() - 72 * HOUR, [knownLine]));
    const upd = find("order", "update").find((c) => c.args?.data?.status === "PAID");
    expect(upd?.args.data).toMatchObject({ inventoryDeducted: true, barInventoryDeducted: true });
    await tick();
  });

  it("a recent bill is untouched (stock is deducted as before)", async () => {
    await request(app).post("/api/edge/sync-order").send(bill(Date.now() - 2 * HOUR, [knownLine]));
    const create = find("order", "create")[0];
    expect(create.args.data).not.toHaveProperty("inventoryDeducted");
    expect(create.args.data.barInventoryDeducted).toBe(true); // = no liquor, as before
    expect(find("auditLog", "create")).toHaveLength(0);
    await tick();
  });

  it("an order already PAID in the cloud keeps its stock flags", async () => {
    h.state.existingOrder = { id: "o1", status: "PAID", settledAt: new Date(Date.now() - 72 * HOUR), dayClosedAt: null };
    await request(app).post("/api/edge/sync-order").send(bill(Date.now() - 72 * HOUR, [knownLine]));
    const upd = find("order", "update")[0];
    expect(upd.args.data).not.toHaveProperty("inventoryDeducted");
    expect(find("auditLog", "create")).toHaveLength(0);
    await tick();
  });
});

describe("placeholders are never sent to cashier PCs", () => {
  const notPlaceholderItem = { NOT: { categoryId: { startsWith: PLACEHOLDER_CATEGORY_PREFIX } } };
  const notPlaceholderCat = { NOT: { id: { startsWith: PLACEHOLDER_CATEGORY_PREFIX } } };

  it("/api/edge/config leaves them out", async () => {
    const r = await request(app).get("/api/edge/config");
    expect(r.status).toBe(200);
    expect(find("menuItem", "findMany")[0].args.where).toMatchObject(notPlaceholderItem);
    expect(find("category", "findMany")[0].args.where).toMatchObject(notPlaceholderCat);
  });

  it("/api/edge/changes leaves them out", async () => {
    const r = await request(app).get("/api/edge/changes?since=2026-12-01T00:00:00.000Z");
    expect(r.status).toBe(200);
    expect(find("menuItem", "findMany")[0].args.where).toMatchObject(notPlaceholderItem);
    expect(find("category", "findMany")[0].args.where).toMatchObject(notPlaceholderCat);
  });
});
