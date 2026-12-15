// T1 report arithmetic for NSNC — the same rules as the T1 form (Softshapeai
// src/t1-portal/t1Schema.js): offline net = gross − discount, platform payout =
// gross − commission − refunds, average order value = net ÷ orders,
// shortage = actual collections − expected,
// total amount = business net sales + opening amount,
// expenses = total amount − total collections,
// gross business = offline gross + platform gross,
// commissions / discounts = offline discounts + platform commission + refunds
// (so gross business − commissions / discounts = business net sales),
// balance = business net sales − total collections.

const OFFLINE: [string, string][] = [
  ["fr_ac", "Family Restaurant AC"], ["bar_ac", "Bar AC"], ["parcel", "Parcel Counter"], ["non_ac", "Non-AC Dining"], ["banquets", "Banquets / PDR"],
];
const PLATFORMS: [string, string][] = [["swiggy", "Swiggy"], ["zomato", "Zomato"]];
const CHECKS: [string, string][] = [
  ["pos", "POS sales verified"], ["cash", "Cash physically counted"], ["upiCard", "UPI & card settlements verified"],
  ["swiggy", "Swiggy reconciliation"], ["zomato", "Zomato reconciliation"], ["expenses", "Expenses & bills verified"],
  ["discounts", "Discounts / voids checked"], ["complaints", "Complaints reported to management"], ["prevWeek", "Previous week comparison"],
];

const has = (v: unknown) => v !== "" && v != null;
export const n = (v: unknown) => {
  if (!has(v)) return 0;
  const x = Number(String(v).replace(/[,₹\s]/g, ""));
  return Number.isFinite(x) ? x : 0;
};
const r2 = (x: number) => Math.round(x * 100) / 100;
const pct = (now: number, before: number) => (before ? r2(((now - before) / before) * 100) : null);
const obj = (v: unknown): any => (v && typeof v === "object" && !Array.isArray(v) ? v : {});

/** Drop empty / zero values so long ranges stay small. */
function prune(o: any): any {
  if (Array.isArray(o)) return o.length ? o : undefined;
  if (o && typeof o === "object") {
    const out: any = {};
    for (const [k, v] of Object.entries(o)) {
      const p = prune(v);
      if (p !== undefined && p !== "" && p !== 0 && p !== null) out[k] = p;
    }
    return Object.keys(out).length ? out : undefined;
  }
  return o;
}

export interface T1Day {
  date: string; branch: string;
  offlineNet: number; offlineGross: number; offlineDiscount: number; offlineOrders: number;
  swiggy: { orders: number; gross: number; payout: number; pending: number };
  zomato: { orders: number; gross: number; payout: number; pending: number };
  collections: number; expected: number | null; shortage: number | null; expenses: number; businessNet: number;
  grossBusiness: number; commissionsDiscounts: number; balance: number;
  detail: any;
}

export function summarizeT1(date: string, branch: string, raw: unknown): T1Day {
  const d = obj(raw);
  const off = obj(d.offline), pay = obj(d.pay), online = obj(d.online), food = obj(d.food), fin = obj(d.fin), checks = obj(d.checks), sign = obj(d.sign);

  const channels: any = {};
  let oo = 0, og = 0, od = 0;
  for (const [k, label] of OFFLINE) {
    const c = obj(off[k]);
    const net = r2(n(c.gross) - n(c.discount));
    const row = { orders: n(c.orders), gross: n(c.gross), discount: n(c.discount), net, avgOrderValue: n(c.orders) ? r2(net / n(c.orders)) : null };
    channels[label] = row;
    oo += row.orders; og += row.gross; od += row.discount;
  }
  const collA = n(pay.cash) + n(pay.card) + n(pay.upi) + n(pay.other);
  const actual = has(pay.actual) ? n(pay.actual) : collA;
  const expected = has(pay.expected) ? n(pay.expected) : null;

  const plat: any = {};
  for (const [k] of PLATFORMS) {
    const o = obj(online[k]);
    const payout = r2(n(o.gross) - n(o.commission) - n(o.refunds));
    plat[k] = {
      orders: n(o.orders), gross: n(o.gross), commission: n(o.commission), refunds: n(o.refunds), payout,
      pending: n(o.pending), complaints: has(o.complaints) ? String(o.complaints) : "",
      sameDayLastWeek: { orders: has(o.lwOrders) ? n(o.lwOrders) : null, payout: has(o.lwPayout) ? n(o.lwPayout) : null },
      ordersGrowthPct: has(o.lwOrders) ? pct(n(o.orders), n(o.lwOrders)) : null,
      payoutGrowthPct: has(o.lwPayout) ? pct(payout, n(o.lwPayout)) : null,
    };
  }
  const offlineNet = r2(og - od);
  const businessNet = r2(offlineNet + plat.swiggy.payout + plat.zomato.payout);
  const opening = n(fin.opening);
  const totalAmount = r2(businessNet + opening);
  const expenses = r2(totalAmount - collA);
  const grossBusiness = r2(og + plat.swiggy.gross + plat.zomato.gross);
  const commissionsDiscounts = r2(od + (plat.swiggy.gross - plat.swiggy.payout) + (plat.zomato.gross - plat.zomato.payout));
  const balance = r2(businessNet - collA);

  const google: any = {};
  for (const [k, v] of Object.entries(obj(d.google))) google[k] = obj(v);
  const notDone = CHECKS.filter(([k]) => !checks[k]).map(([, l]) => l);

  const detail = prune({
    preparedBy: d.preparedBy,
    offline: channels,
    offlineTotal: { orders: oo, gross: r2(og), discount: r2(od), net: offlineNet, avgOrderValue: oo ? r2(offlineNet / oo) : null },
    payments: { cash: n(pay.cash), card: n(pay.card), upi: n(pay.upi), other: n(pay.other), total: r2(collA), expected, actual: r2(actual), shortageOrExcess: expected == null ? null : r2(actual - expected) },
    swiggy: plat.swiggy,
    zomato: plat.zomato,
    google,
    food: { saleWithCommission: n(food.withCommission), saleAfterCommission: n(food.afterCommission), consumption: n(food.consumption), narration: food.narration },
    grossBusiness,
    commissionsDiscounts,
    businessNet,
    balance,
    openingAmount: opening,
    totalAmount,
    expenses,
    checksNotDone: notDone.length === CHECKS.length ? ["(no checks ticked)"] : notDone,
    signedBy: sign,
  }) || {};

  return {
    date, branch,
    offlineNet, offlineGross: r2(og), offlineDiscount: r2(od), offlineOrders: oo,
    swiggy: { orders: plat.swiggy.orders, gross: plat.swiggy.gross, payout: plat.swiggy.payout, pending: plat.swiggy.pending },
    zomato: { orders: plat.zomato.orders, gross: plat.zomato.gross, payout: plat.zomato.payout, pending: plat.zomato.pending },
    collections: r2(collA), expected, shortage: expected == null ? null : r2(actual - expected), expenses, businessNet,
    grossBusiness, commissionsDiscounts, balance,
    detail,
  };
}
