// ─────────────────────────────────────────────────────────────────────────────
// nsnc.test.ts — NSNC data layer without a database: outlet scoping can never
// be dropped, sensitive columns / tables are unreachable, IST date handling,
// grouping by weekday, and the T1 report arithmetic.
// ─────────────────────────────────────────────────────────────────────────────

import { describe, expect, it } from "vitest";
import { buildWhere, runQuery, pickOutlets, ToolError, istStart, istEnd, type NsncCtx } from "./query";
import { modelMeta, TABLES } from "./catalog";
import { summarizeT1 } from "./t1Math";

const ctx: NsncCtx = {
  outlets: [{ id: "o1", name: "V Grand Ongole", code: "VG1" }, { id: "o2", name: "V Grand Kandukur", code: "VG2" }],
  homeOutletId: "o1",
  today: "2026-11-27",
};

/** A fake transaction client that records every call and returns canned rows. */
function fakeTx(rows: any[] = []) {
  const calls: any[] = [];
  const d = (name: string) => ({
    findMany: async (q: any) => { calls.push({ name, op: "findMany", q }); return rows; },
    count: async (q: any) => { calls.push({ name, op: "count", q }); return rows.length; },
    aggregate: async (q: any) => { calls.push({ name, op: "aggregate", q }); return { _count: { _all: rows.length }, _sum: { amount: 10 } }; },
    groupBy: async (q: any) => { calls.push({ name, op: "groupBy", q }); return []; },
  });
  return { calls, tx: new Proxy({}, { get: (_t, k: string) => d(k) }) as any };
}

describe("NSNC scoping and safety", () => {
  it("always adds the business's outlets, even when the model filters on another outlet", () => {
    const meta = modelMeta(TABLES.bills.model);
    const w = buildWhere("bills", meta, [{ field: "restaurantId", op: "eq", value: "someone-else" }], ["o1", "o2"]);
    expect(w.AND[w.AND.length - 1]).toEqual({ restaurantId: { in: ["o1", "o2"] } });
    expect(w.AND).toHaveLength(2); // the model's filter is ANDed, never replacing the scope
  });

  it("scopes child tables through their parent (order items → order.restaurantId)", () => {
    const meta = modelMeta(TABLES.order_items.model);
    const w = buildWhere("order_items", meta, [], ["o1"]);
    expect(w.AND).toEqual([{ order: { is: { restaurantId: { in: ["o1"] } } } }]);
  });

  it("store tables are scoped by outletId", () => {
    const w = buildWhere("store_entries", modelMeta("StoreEntry"), [], ["o1"]);
    expect(w.AND).toEqual([{ outletId: { in: ["o1"] } }]);
  });

  it("hides sensitive columns and tables outside the catalog", async () => {
    const { tx } = fakeTx();
    await expect(runQuery(tx, ctx, { table: "vendors", fields: ["phone"] })).rejects.toBeInstanceOf(ToolError);
    await expect(runQuery(tx, ctx, { table: "expenses", fields: ["createdBy.email"] })).rejects.toThrow(/Unknown parent/);
    await expect(runQuery(tx, ctx, { table: "users" as any })).rejects.toThrow(/Unknown table/);
    expect(modelMeta("Vendor").fields.has("email")).toBe(false);
    expect(modelMeta("Vendor").fields.has("outstandingBalance")).toBe(true);
  });

  it("only uses read operations", async () => {
    const { tx, calls } = fakeTx([{ amount: 5 }]);
    await runQuery(tx, ctx, { table: "expenses", sum: ["amount"] });
    await runQuery(tx, ctx, { table: "expenses", group_by: ["status"], sum: ["amount"] });
    await runQuery(tx, ctx, { table: "expenses", fields: ["amount"] });
    expect(new Set(calls.map((c) => c.op))).toEqual(new Set(["aggregate", "groupBy", "findMany", "count"]));
  });

  it("an outlet name narrows to that outlet; an unknown one is refused", () => {
    expect(pickOutlets(ctx, "kandukur")).toEqual(["o2"]);
    expect(pickOutlets(ctx, "")).toEqual(["o1", "o2"]);
    expect(() => pickOutlets(ctx, "Hyderabad")).toThrow(ToolError);
  });
});

describe("NSNC dates and grouping", () => {
  it("a date-only value on a date-time column means that whole IST day", () => {
    const w = buildWhere("bills", modelMeta("Transaction"), [{ field: "paidAt", op: "eq", value: "2026-11-25" }], ["o1"]);
    expect(w.AND[0].paidAt.gte.toISOString()).toBe("2026-11-24T18:30:00.000Z");
    expect(w.AND[0].paidAt.lte.toISOString()).toBe("2026-11-25T18:29:59.999Z");
    expect(istStart("2026-11-25").toISOString()).toBe("2026-11-24T18:30:00.000Z");
    expect(istEnd("2026-11-25").toISOString()).toBe("2026-11-25T18:29:59.999Z");
  });

  it("groups by weekday in IST and adds up", async () => {
    const rows = [
      { paidAt: new Date("2026-11-23T20:00:00Z"), grandTotal: 100 }, // Tue 01:30 IST
      { paidAt: new Date("2026-11-23T10:00:00Z"), grandTotal: 50 },  // Mon
      { paidAt: new Date("2026-11-24T10:00:00Z"), grandTotal: 25 },  // Tue
    ];
    const { tx } = fakeTx(rows);
    const r: any = await runQuery(tx, ctx, { table: "bills", bucket: { field: "paidAt", unit: "weekday" }, sum: ["grandTotal"] });
    expect(r.rows).toEqual([
      { weekday: "Monday", count: 1, sum_grandTotal: 50 },
      { weekday: "Tuesday", count: 2, sum_grandTotal: 125 },
    ]);
  });

  it("rejects bad operators and sums on text", async () => {
    const { tx } = fakeTx();
    await expect(runQuery(tx, ctx, { table: "expenses", filters: [{ field: "amount", op: "drop" }] })).rejects.toThrow(/Unknown operator/);
    await expect(runQuery(tx, ctx, { table: "expenses", sum: ["paidToName"] })).rejects.toThrow(/number column/);
  });
});

describe("NSNC T1 arithmetic", () => {
  it("matches the T1 form rules", () => {
    const d = summarizeT1("2026-11-25", "Ongole", {
      offline: { fr_ac: { orders: "10", gross: "10,000", discount: "500" }, parcel: { gross: "2000" } },
      pay: { cash: "5000", card: "4000", upi: "2000", expected: "11500" },
      online: { swiggy: { orders: "20", gross: "8000", commission: "2000", refunds: "100", lwOrders: "16", pending: "300" }, zomato: { gross: "1000", commission: "250" } },
      fin: { opening: "2000", expenses: "1200" }, // a hand-typed expenses value from before is ignored
      checks: { pos: true },
    });
    expect(d.offlineNet).toBe(11500);
    expect(d.detail.offline["Family Restaurant AC"].avgOrderValue).toBe(950); // 9500 net ÷ 10 orders
    expect(d.detail.offline["Parcel Counter"].avgOrderValue).toBeUndefined(); // no orders → no average
    expect(d.detail.offlineTotal.avgOrderValue).toBe(1150);                   // 11500 ÷ 10
    expect(d.swiggy.payout).toBe(5900);
    expect(d.zomato.payout).toBe(750);
    expect(d.collections).toBe(11000);
    expect(d.shortage).toBe(-500);
    expect(d.businessNet).toBe(18150);
    expect(d.grossBusiness).toBe(21000);              // 12000 offline + 8000 Swiggy + 1000 Zomato
    expect(d.commissionsDiscounts).toBe(2850);        // 500 discount + 2000 + 100 Swiggy + 250 Zomato
    expect(d.grossBusiness - d.commissionsDiscounts).toBe(d.businessNet);
    expect(d.balance).toBe(7150);                     // 18150 net − 11000 collections
    expect(d.detail.totalAmount).toBe(20150);   // 18150 + opening 2000
    expect(d.expenses).toBe(9150);              // 20150 − collections 11000
    expect(d.detail.swiggy.ordersGrowthPct).toBe(25);
    expect(d.detail.checksNotDone).not.toContain("POS sales verified");
  });
});
