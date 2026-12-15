// ─────────────────────────────────────────────────────────────────────────────
// NSNC tools — what the assistant can call to get facts. Every tool only READS:
// each one runs inside a PostgreSQL READ ONLY transaction (any write would be
// refused by the database), and is limited to the asking business's outlets.
// ─────────────────────────────────────────────────────────────────────────────

import { basePrisma } from "../../lib/prisma";
import { getItemwiseSalesData } from "../../routes/reports";
import { TABLES, modelMeta } from "./catalog";
import { ToolError, isDate, istStart, istEnd, istDateOf, weekdayOf, pickOutlets, plain, runQuery, scopeWhere, type NsncCtx, type QueryArgs } from "./query";
import { summarizeT1 } from "./t1Math";

export { ToolError };
export type { NsncCtx };

const r2 = (x: number) => Math.round(x * 100) / 100;
const num = (v: any) => (v == null ? 0 : typeof v === "object" && typeof v.toNumber === "function" ? v.toNumber() : Number(v) || 0);
const MAX_DAYS = 400;

/** Run fn inside a READ ONLY transaction: the database rejects any write. */
export async function readOnly<T>(fn: (tx: any) => Promise<T>): Promise<T> {
  return basePrisma.$transaction(async (tx: any) => {
    await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
    return fn(tx);
  }, { timeout: 25_000, maxWait: 8_000 });
}

function range(a: any): { from: string; to: string; days: number } {
  const from = String(a?.from || "").trim(), to = String(a?.to || "").trim();
  if (!isDate(from) || !isDate(to)) throw new ToolError("from and to must be dates as YYYY-MM-DD.");
  if (from > to) throw new ToolError("from must be on or before to.");
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
  if (days > MAX_DAYS) throw new ToolError(`Use a range of at most ${MAX_DAYS} days.`);
  return { from, to, days };
}
const shift = (d: string, k: number) => {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + k);
  return x.toISOString().slice(0, 10);
};

// ── Tool: data_coverage ──────────────────────────────────────────────────────
const coverageCache = new Map<string, { at: number; v: any }>();
async function dataCoverage(ctx: NsncCtx) {
  const hit = coverageCache.get(ctx.homeOutletId);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.v;
  const ids = ctx.outlets.map((o) => o.id);
  const v = await readOnly(async (tx) => {
    const out: any = {};
    for (const [name, t] of Object.entries(TABLES)) {
      if (!t.dateField) continue;
      const meta = modelMeta(t.model);
      const a = await tx[meta.delegate].aggregate({ where: scopeWhere(name, ids), _count: { _all: true }, _min: { [t.dateField]: true }, _max: { [t.dateField]: true } });
      out[name] = a._count._all ? { rows: a._count._all, from: plain(a._min[t.dateField]), to: plain(a._max[t.dateField]) } : { rows: 0 };
    }
    const t1 = await tx.t1Report.groupBy({ by: ["branch"], where: { outletId: { in: ids } }, _count: { _all: true }, _min: { date: true }, _max: { date: true } });
    out.t1_reports = t1.map((g: any) => ({ branch: g.branch, reports: g._count._all, from: g._min.date, to: g._max.date }));
    out.store_items = await tx.storeItem.count({ where: { outletId: { in: ids } } });
    out.active_staff = await tx.employee.count({ where: { restaurantId: { in: ids }, isActive: true } });
    out.menu_items = await tx.menuItem.count({ where: { restaurantId: { in: ids }, isDeleted: false } });
    return out;
  });
  coverageCache.set(ctx.homeOutletId, { at: Date.now(), v });
  return v;
}

// ── Tool: sales_summary (POS bills) ─────────────────────────────────────────
async function salesSummary(ctx: NsncCtx, a: any) {
  const { from, to, days } = range(a);
  const ids = pickOutlets(ctx, a.outlet);
  const prevTo = shift(from, -1), prevFrom = shift(from, -days);
  return readOnly(async (tx) => {
    const where = (f: string, t: string) => ({ restaurantId: { in: ids }, status: "COMPLETED", paidAt: { gte: istStart(f), lte: istEnd(t) } });
    const sums = { grandTotal: true, amount: true, subtotal: true, discountAmount: true, cgst: true, sgst: true, tipAmount: true };
    const [agg, prev] = await Promise.all([
      tx.transaction.aggregate({ where: where(from, to), _sum: sums, _count: { _all: true } }),
      tx.transaction.aggregate({ where: where(prevFrom, prevTo), _sum: { grandTotal: true, amount: true }, _count: { _all: true } }),
    ]);
    // Same rule as the admin Reports page: bill total = grandTotal, else amount.
    const useGrand = num(agg._sum.grandTotal) > 0;
    const total = useGrand ? num(agg._sum.grandTotal) : num(agg._sum.amount);
    const prevTotal = num(prev._sum.grandTotal) || num(prev._sum.amount);
    const rows = await tx.transaction.findMany({
      where: where(from, to),
      select: { paidAt: true, grandTotal: true, amount: true, method: true, restaurantId: true, sectionId: true, discountAmount: true },
      take: 60_001,
    });
    if (rows.length > 60_000) throw new ToolError("Too many bills in this range. Use a shorter range.");
    const add = (m: Map<string, { sales: number; bills: number }>, k: string, v: number) => {
      const g = m.get(k) || { sales: 0, bills: 0 };
      g.sales += v; g.bills++; m.set(k, g);
    };
    const byDay = new Map(), byHour = new Map(), byMethod = new Map(), byOutlet = new Map(), bySection = new Map();
    for (const r of rows) {
      const v = useGrand ? num(r.grandTotal) : num(r.amount);
      const day = istDateOf(r.paidAt);
      add(byDay, day, v);
      add(byHour, `${String(new Date(r.paidAt.getTime() + 5.5 * 3600_000).getUTCHours()).padStart(2, "0")}:00`, v);
      add(byMethod, r.method || "UNKNOWN", v);
      add(byOutlet, ctx.outlets.find((o) => o.id === r.restaurantId)?.name || r.restaurantId, v);
      add(bySection, r.sectionId || "(none)", v);
    }
    const secIds = [...bySection.keys()].filter((k) => k !== "(none)");
    const secs = secIds.length ? await tx.section.findMany({ where: { id: { in: secIds } }, select: { id: true, name: true } }) : [];
    const secName = new Map(secs.map((s: any) => [s.id, s.name]));
    const list = (m: Map<string, any>, label: string, name?: (k: string) => string) =>
      [...m.entries()].map(([k, g]) => ({ [label]: name ? name(k) : k, sales: r2(g.sales), bills: g.bills, avgBill: g.bills ? r2(g.sales / g.bills) : 0 }));

    const dayList = list(byDay, "date").sort((x: any, y: any) => x.date.localeCompare(y.date)).map((d: any) => ({ ...d, weekday: weekdayOf(d.date) }));
    const wk = new Map<string, { sales: number; days: number }>();
    for (const d of dayList) { const g = wk.get(d.weekday) || { sales: 0, days: 0 }; g.sales += d.sales; g.days++; wk.set(d.weekday, g); }
    const order = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
    const byMonth = new Map<string, { sales: number; bills: number }>();
    for (const d of dayList) { const g = byMonth.get(d.date.slice(0, 7)) || { sales: 0, bills: 0 }; g.sales += d.sales; g.bills += d.bills; byMonth.set(d.date.slice(0, 7), g); }

    return {
      period: { from, to, days, daysWithSales: dayList.length },
      outlets: ids.map((id) => ctx.outlets.find((o) => o.id === id)?.name),
      total: {
        sales: r2(total), bills: agg._count._all, avgBill: agg._count._all ? r2(total / agg._count._all) : 0,
        avgPerDay: r2(total / days), subtotal: r2(num(agg._sum.subtotal)), discount: r2(num(agg._sum.discountAmount)),
        gst: r2(num(agg._sum.cgst) + num(agg._sum.sgst)), tips: r2(num(agg._sum.tipAmount)),
      },
      previousPeriod: { from: prevFrom, to: prevTo, sales: r2(prevTotal), bills: prev._count._all, changePct: prevTotal ? r2(((total - prevTotal) / prevTotal) * 100) : null },
      byOutlet: list(byOutlet, "outlet").sort((x: any, y: any) => y.sales - x.sales),
      byPaymentMethod: list(byMethod, "method").sort((x: any, y: any) => y.sales - x.sales),
      ...(bySection.size > 1 || !bySection.has("(none)") ? { bySection: list(bySection, "section", (k) => (secName.get(k) as string) || k).sort((x: any, y: any) => y.sales - x.sales) } : {}),
      byHour: list(byHour, "hour").sort((x: any, y: any) => x.hour.localeCompare(y.hour)),
      byWeekday: order.filter((w) => wk.has(w)).map((w) => ({ weekday: w, avgSales: r2(wk.get(w)!.sales / wk.get(w)!.days), days: wk.get(w)!.days })),
      ...(days <= 92 ? { byDay: dayList } : { byMonth: [...byMonth.entries()].map(([m, g]) => ({ month: m, sales: r2(g.sales), bills: g.bills })) }),
    };
  });
}

// ── Tool: item_sales (menu items sold, same numbers as the Item-wise report) ─
async function itemSales(ctx: NsncCtx, a: any) {
  const { from, to } = range(a);
  const ids = pickOutlets(ctx, a.outlet);
  const category = ["food", "liquor", "beverages", "combo"].includes(String(a.category || "").toLowerCase()) ? String(a.category).toLowerCase() : "all";
  // Read all items and filter the name here: the report's own name filter scales
  // revenue against the filtered items only, which would inflate one dish's share.
  const data = await getItemwiseSalesData(ids, istStart(from), istEnd(to), { outletType: category });
  const q = String(a.search || '').trim().toLowerCase();
  const by = String(a.sort_by || "revenue") === "quantity" ? "quantitySold" : "totalRevenue";
  const asc = String(a.order || "desc").toLowerCase() === "asc";
  const limit = Math.min(Math.max(Number(a.limit) || 30, 1), 150);
  const items = data.items.filter((i: any) => !q || String(i.name).toLowerCase().includes(q)).sort((x: any, y: any) => (asc ? x[by] - y[by] : y[by] - x[by]));
  return {
    period: { from, to },
    category, search: q || undefined,
    summary: data.summary,
    ...(q ? { matched: { qty: items.reduce((s2: number, i: any) => s2 + i.quantitySold, 0), revenue: r2(items.reduce((s2: number, i: any) => s2 + i.totalRevenue, 0)) } } : {}),
    itemsTotal: items.length,
    items: items.slice(0, limit).map((i: any) => ({
      name: i.name, category: i.category, type: i.reportCategory, qty: i.quantitySold, revenue: i.totalRevenue,
      revenuePct: i.revenuePercent, unitPrice: i.unitPrice, orders: i.orderCount,
    })),
  };
}

// ── Tool: t1_reports (Head Accountant daily reports) ────────────────────────
async function t1Reports(ctx: NsncCtx, a: any) {
  const { from, to } = range(a);
  const branch = String(a.branch || "").trim();
  const rows: any[] = await readOnly((tx) => tx.t1Report.findMany({
    where: { outletId: { in: ctx.outlets.map((o) => o.id) }, date: { gte: from, lte: to }, ...(branch ? { branch: { equals: branch, mode: "insensitive" } } : {}) },
    orderBy: [{ date: "asc" }, { branch: "asc" }],
    select: { date: true, branch: true, data: true, version: true, updatedBy: true },
    take: 1000,
  }));
  const days = rows.map((r) => summarizeT1(r.date, r.branch, r.data));
  const sum = (f: (d: any) => number) => r2(days.reduce((s, d) => s + f(d), 0));
  const detailed = days.length <= 31 || a.detail === true;
  return {
    period: { from, to }, branch: branch || "all", reports: days.length,
    missingDates: missingDates(from, to, rows.map((r: any) => r.date)),
    totals: {
      offlineNet: sum((d) => d.offlineNet), offlineOrders: sum((d) => d.offlineOrders), offlineDiscount: sum((d) => d.offlineDiscount),
      swiggyOrders: sum((d) => d.swiggy.orders), swiggyGross: sum((d) => d.swiggy.gross), swiggyPayout: sum((d) => d.swiggy.payout),
      zomatoOrders: sum((d) => d.zomato.orders), zomatoGross: sum((d) => d.zomato.gross), zomatoPayout: sum((d) => d.zomato.payout),
      collections: sum((d) => d.collections), expenses: sum((d) => d.expenses), businessNet: sum((d) => d.businessNet),
      grossBusiness: sum((d) => d.grossBusiness), commissionsDiscounts: sum((d) => d.commissionsDiscounts), balance: sum((d) => d.balance),
      shortageOrExcess: sum((d) => d.shortage ?? 0), daysWithShortage: days.filter((d) => (d.shortage ?? 0) < 0).length,
      latestPending: { swiggy: days.length ? days[days.length - 1].swiggy.pending : 0, zomato: days.length ? days[days.length - 1].zomato.pending : 0 },
    },
    days: days.map((d) => (detailed ? { date: d.date, weekday: weekdayOf(d.date), branch: d.branch, ...d.detail } : {
      date: d.date, branch: d.branch, offlineNet: d.offlineNet, swiggy: d.swiggy, zomato: d.zomato, collections: d.collections, shortage: d.shortage, expenses: d.expenses, businessNet: d.businessNet, balance: d.balance,
    })),
  };
}
function missingDates(from: string, to: string, have: string[]): string[] | string {
  const set = new Set(have), out: string[] = [];
  for (let d = from; d <= to; d = shift(d, 1)) if (!set.has(d)) out.push(d);
  return out.length > 40 ? `${out.length} dates have no report` : out;
}

// ── Tool: store_stock (Store portal) ────────────────────────────────────────
async function storeStock(ctx: NsncCtx, a: any) {
  const { from, to, days } = range(a);
  const search = String(a.search || "").trim();
  const dept = String(a.dept || "").trim().toLowerCase();
  const ids = ctx.outlets.map((o) => o.id);
  return readOnly(async (tx) => {
    const items = await tx.storeItem.findMany({
      where: { outletId: { in: ids }, ...(search ? { name: { contains: search, mode: "insensitive" } } : {}) },
      select: { id: true, name: true, unit: true }, take: 2000,
    });
    if (!items.length) return { period: { from, to }, items: [], note: search ? `No store item matches "${search}".` : "The Store portal has no items." };
    const entries = await tx.storeEntry.findMany({
      where: { outletId: { in: ids }, itemId: { in: items.map((i: any) => i.id) }, date: { lte: to } },
      select: { id: true, itemId: true, type: true, date: true, qty: true, rate: true, dept: true, reverses: true },
      orderBy: [{ date: "asc" }, { createdAt: "asc" }],
      take: 200_001,
    });
    if (entries.length > 200_000) throw new ToolError("Too many store entries. Search for fewer items.");
    const byId = new Map(entries.map((e: any) => [e.id, e]));
    const per = new Map<string, any>();
    for (const it of items) per.set(it.id, { name: it.name, unit: it.unit, opening: 0, purchased: 0, purchaseValue: 0, issued: 0, issuedOther: 0, adjusted: 0, inQty: 0, inValue: 0, byDept: new Map<string, number>(), byDay: new Map<string, number>() });
    for (const e of entries) {
      const p = per.get(e.itemId);
      if (!p) continue;
      const orig: any = e.type === "REVERSAL" && e.reverses ? byId.get(e.reverses) : null;
      const kind = e.type === "REVERSAL" ? (orig?.type || "ADJUST") : e.type;
      const qty = num(e.qty);
      const rate = e.rate != null ? num(e.rate) : orig?.rate != null ? num(orig.rate) : null;
      if ((kind === "OPENING" || kind === "PURCHASE" || (kind === "ADJUST" && qty > 0)) && rate != null) { p.inQty += qty; p.inValue += qty * rate; }
      if (kind === "OPENING" || e.date < from) { p.opening += qty; continue; }
      if (kind === "PURCHASE") { p.purchased += qty; p.purchaseValue += rate != null ? qty * rate : 0; }
      else if (kind === "ISSUE") {
        const d = (e.dept || orig?.dept || "Other") as string;
        if (dept && !d.toLowerCase().includes(dept)) { p.issuedOther -= qty; continue; }
        p.issued -= qty;
        p.byDept.set(d, (p.byDept.get(d) || 0) - qty);
        p.byDay.set(e.date, (p.byDay.get(e.date) || 0) - qty);
      } else p.adjusted += qty;
    }
    const list = [...per.values()].map((p) => {
      const avgCost = p.inQty > 0 ? p.inValue / p.inQty : 0;
      const closing = p.opening + p.purchased - p.issued - p.issuedOther + p.adjusted;
      return {
        item: p.name, unit: p.unit,
        openingOn: { date: from, qty: r2(p.opening) },
        purchased: r2(p.purchased), purchaseValue: r2(p.purchaseValue),
        used: r2(p.issued), usedValueApprox: r2(p.issued * avgCost), usedPerDay: r2(p.issued / days),
        adjusted: r2(p.adjusted), closingOn: { date: to, qty: r2(closing), valueApprox: r2(closing * avgCost) },
        avgCostPerUnit: r2(avgCost),
        usedByKitchen: Object.fromEntries([...p.byDept.entries()].map(([k, v]) => [k, r2(v)])),
        ...(items.length <= 3 ? { usedByDay: [...p.byDay.entries()].map(([d, v]) => ({ date: d, used: r2(v) })) } : {}),
      };
    }).sort((x, y) => y.usedValueApprox - x.usedValueApprox || y.used - x.used);
    const limit = Math.min(Math.max(Number(a.limit) || 60, 1), 200);
    return {
      period: { from, to, days }, deptFilter: dept || "all",
      totals: { purchaseValue: r2(list.reduce((s, x) => s + x.purchaseValue, 0)), usedValueApprox: r2(list.reduce((s, x) => s + x.usedValueApprox, 0)), closingValueApprox: r2(list.reduce((s, x) => s + x.closingOn.valueApprox, 0)) },
      note: "used = issued to kitchens (store consumption), in the item's own unit; values are at weighted-average cost.",
      itemsMatched: list.length,
      items: list.slice(0, limit),
    };
  });
}

// ── Tool registry ───────────────────────────────────────────────────────────
const S = "STRING", I = "INTEGER", B = "BOOLEAN", A = "ARRAY", O = "OBJECT";
const FROM = { type: S, description: "Start date YYYY-MM-DD (inclusive)" };
const TO = { type: S, description: "End date YYYY-MM-DD (inclusive)" };
const OUTLET = { type: S, description: "Optional outlet name or code; leave empty for all outlets" };

export const TOOL_DECLARATIONS = [
  {
    name: "data_coverage",
    description: "Which data exists and for which dates (rows and first/last date per table, T1 reports per branch). Call it when unsure whether data exists for a period.",
    parameters: { type: O, properties: {} },
  },
  {
    name: "sales_summary",
    description: "POS sales (paid bills) for a period: total sales, bills, average bill, discount, GST, comparison with the previous period of equal length, and breakdowns by outlet, payment method, section, hour of day, weekday and day (or month).",
    parameters: { type: O, properties: { from: FROM, to: TO, outlet: OUTLET }, required: ["from", "to"] },
  },
  {
    name: "item_sales",
    description: "Menu items sold in a period (quantity, revenue, share of sales), same numbers as the admin Item-wise report. Use for top / least selling items or one dish's sales.",
    parameters: {
      type: O,
      properties: {
        from: FROM, to: TO, outlet: OUTLET,
        search: { type: S, description: "Optional part of an item name, e.g. 'egg' or 'biryani'" },
        category: { type: S, enum: ["all", "food", "liquor", "beverages", "combo"] },
        sort_by: { type: S, enum: ["revenue", "quantity"] },
        order: { type: S, enum: ["desc", "asc"], description: "desc = best sellers first, asc = least selling first" },
        limit: { type: I },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "t1_reports",
    description: "T1 Head Accountant daily reports (typed by the accountant per branch): offline channel sales, cash/card/UPI collections vs expected (shortage), Swiggy & Zomato orders/gross/commission/refunds/payout/pending/complaints with growth vs same day last week, Google rating and reviews, food sale & consumption with narration, expenses, checklist items not done. Also lists dates with no report.",
    parameters: {
      type: O,
      properties: { from: FROM, to: TO, branch: { type: S, description: "Optional branch, e.g. Ongole or Kandukur" }, detail: { type: B, description: "Full detail even for long ranges" } },
      required: ["from", "to"],
    },
  },
  {
    name: "store_stock",
    description: "Store portal stock per item for a period: opening, purchased (qty and ₹), used = issued to kitchens (qty, ₹ at average cost, per day, per kitchen), adjustments, closing stock and value. For one or a few items it also gives usage by day. Use for questions like 'eggs used from X to Y'.",
    parameters: {
      type: O,
      properties: {
        from: FROM, to: TO,
        search: { type: S, description: "Optional part of an item name, e.g. 'egg', 'oil', 'chicken'" },
        dept: { type: S, description: "Optional kitchen, e.g. 'Chinese', 'Tandoori', 'Indian'" },
        limit: { type: I },
      },
      required: ["from", "to"],
    },
  },
  {
    name: "query_table",
    description: "Flexible read-only query on one table from the catalog in your instructions. List rows, or count / sum / avg / min / max, optionally grouped by columns and/or time buckets (day, week, month, weekday, hour). Filters are ANDed. Date-only values on date-time columns mean that whole day in IST. To see the values a text column takes, group by it with count.",
    parameters: {
      type: O,
      properties: {
        table: { type: S, enum: Object.keys(TABLES) },
        filters: {
          type: A,
          items: {
            type: O,
            properties: {
              field: { type: S, description: "column or parent.column" },
              op: { type: S, enum: ["eq", "ne", "gt", "gte", "lt", "lte", "in", "not_in", "contains", "starts_with", "is_null", "not_null"] },
              value: { type: S },
              values: { type: A, items: { type: S } },
            },
            required: ["field", "op"],
          },
        },
        group_by: { type: A, items: { type: S } },
        bucket: { type: O, properties: { field: { type: S, description: "date or date-time column" }, unit: { type: S, enum: ["day", "week", "month", "weekday", "hour"] } } },
        sum: { type: A, items: { type: S } },
        avg: { type: A, items: { type: S } },
        min: { type: A, items: { type: S } },
        max: { type: A, items: { type: S } },
        count: { type: B, description: "Count matching rows" },
        fields: { type: A, items: { type: S }, description: "Columns to show when listing rows" },
        order_by: { type: S, description: "Column for row lists; for grouped results: count, sum_<column>, avg_<column> or a group column" },
        order: { type: S, enum: ["desc", "asc"] },
        limit: { type: I },
        outlet: OUTLET,
      },
      required: ["table"],
    },
  },
];

export const TOOL_LABEL: Record<string, string> = {
  data_coverage: "Data coverage", sales_summary: "POS sales", item_sales: "Item-wise sales",
  t1_reports: "T1 daily reports", store_stock: "Store portal", query_table: "Admin data",
};

export async function runTool(name: string, args: any, ctx: NsncCtx): Promise<any> {
  switch (name) {
    case "data_coverage": return dataCoverage(ctx);
    case "sales_summary": return salesSummary(ctx, args || {});
    case "item_sales": return itemSales(ctx, args || {});
    case "t1_reports": return t1Reports(ctx, args || {});
    case "store_stock": return storeStock(ctx, args || {});
    case "query_table": return readOnly((tx) => runQuery(tx, ctx, (args || {}) as QueryArgs));
    default: throw new ToolError(`Unknown tool ${name}.`);
  }
}

export function _resetNsncCache() { coverageCache.clear(); }
