// ─────────────────────────────────────────────────────────────────────────────
// NSNC query engine — turns the assistant's structured request (table, filters,
// grouping, sums …) into a READ-ONLY Prisma query that is always limited to the
// asking business's outlets. Only findMany / count / aggregate / groupBy are used.
// ─────────────────────────────────────────────────────────────────────────────

import { TABLES, EXTRA_REFS, modelMeta, type ModelMeta, type FieldMeta } from "./catalog";

export class ToolError extends Error {}

export interface NsncCtx {
  outlets: { id: string; name: string; code: string }[]; // every active outlet of the business
  homeOutletId: string;                                    // the outlet whose code opened T1
  today: string;                                           // YYYY-MM-DD, Asia/Kolkata
}

const IST_MS = 5.5 * 3600_000;
const MAX_SCAN = 40_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const istStart = (d: string) => new Date(Date.parse(`${d}T00:00:00.000Z`) - IST_MS);
export const istEnd = (d: string) => new Date(Date.parse(`${d}T23:59:59.999Z`) - IST_MS);
export const istDateOf = (t: Date) => new Date(t.getTime() + IST_MS).toISOString().slice(0, 10);
export const isDate = (s: unknown): s is string => typeof s === "string" && DATE_RE.test(s) && !Number.isNaN(Date.parse(s));
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const weekdayOf = (d: string) => WEEKDAYS[new Date(`${d}T00:00:00Z`).getUTCDay()];

/** Outlets to read: all of the business, or the ones matching a name / code. */
export function pickOutlets(ctx: NsncCtx, outlet?: unknown): string[] {
  const q = String(outlet ?? "").trim().toLowerCase();
  if (!q || q === "all") return ctx.outlets.map((o) => o.id);
  const hit = ctx.outlets.filter((o) => o.code.toLowerCase() === q || o.name.toLowerCase().includes(q));
  if (!hit.length) throw new ToolError(`No outlet matches "${outlet}". Outlets: ${ctx.outlets.map((o) => o.name).join(", ")}.`);
  return hit.map((o) => o.id);
}

// ── Plain values for the assistant ──────────────────────────────────────────
export function plain(v: any): any {
  if (v == null) return v;
  if (typeof v === "bigint") return Number(v);
  if (v instanceof Date) return new Date(v.getTime() + IST_MS).toISOString().slice(0, 16).replace("T", " ");
  if (typeof v === "object" && typeof v.toNumber === "function") return Math.round(v.toNumber() * 10000) / 10000;
  if (Array.isArray(v)) return v.map(plain);
  if (typeof v === "object") {
    const o: any = {};
    for (const [k, x] of Object.entries(v)) o[k] = plain(x);
    return o;
  }
  return v;
}

// ── Field references: "amount" or "order.paidAt" ─────────────────────────────
interface Ref { rel?: string; f: FieldMeta; path: string }

function ref(meta: ModelMeta, path: unknown): Ref {
  const p = String(path ?? "").trim();
  const parts = p.split(".");
  if (parts.length === 1) {
    const f = meta.fields.get(p);
    if (!f) throw new ToolError(`Unknown column "${p}" in this table.`);
    return { f, path: p };
  }
  if (parts.length === 2) {
    const r = meta.rels.get(parts[0]);
    if (!r) throw new ToolError(`Unknown parent "${parts[0]}".`);
    const f = modelMeta(r.target).fields.get(parts[1]);
    if (!f) throw new ToolError(`Unknown column "${p}".`);
    return { rel: r.name, f, path: p };
  }
  throw new ToolError(`Use "column" or "parent.column", not "${p}".`);
}

function coerce(f: FieldMeta, raw: unknown, edge: "start" | "end" = "start"): any {
  if (raw === null || raw === undefined) throw new ToolError(`A value is needed for ${f.name}.`);
  const s = String(raw).trim();
  if (f.isDate) {
    if (DATE_RE.test(s)) return edge === "end" ? istEnd(s) : istStart(s);
    const t = /[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? Date.parse(s) : Date.parse(`${s.replace(" ", "T")}+05:30`);
    if (Number.isNaN(t)) throw new ToolError(`"${s}" is not a date/time for ${f.name}. Use YYYY-MM-DD or YYYY-MM-DD HH:mm (IST).`);
    return new Date(t);
  }
  if (f.type === "Boolean") return s === "true" || s === "1" || s.toLowerCase() === "yes";
  if (f.numeric) {
    const x = Number(s.replace(/[,₹\s]/g, ""));
    if (!Number.isFinite(x)) throw new ToolError(`"${s}" is not a number for ${f.name}.`);
    return f.type === "Int" ? Math.trunc(x) : x;
  }
  return s;
}

export interface Filter { field: string; op?: string; value?: unknown; values?: unknown[] }
const OPS = ["eq", "ne", "gt", "gte", "lt", "lte", "in", "not_in", "contains", "starts_with", "is_null", "not_null"];

function condition(f: FieldMeta, op: string, flt: Filter): any {
  const dateOnly = f.isDate && isDate(String(flt.value ?? "").trim());
  switch (op) {
    case "eq": return dateOnly ? { gte: coerce(f, flt.value, "start"), lte: coerce(f, flt.value, "end") } : { equals: coerce(f, flt.value) };
    case "ne": return dateOnly ? undefined : { not: coerce(f, flt.value) };
    case "gt": return { gt: coerce(f, flt.value, "end") };
    case "gte": return { gte: coerce(f, flt.value, "start") };
    case "lt": return { lt: coerce(f, flt.value, "start") };
    case "lte": return { lte: coerce(f, flt.value, "end") };
    case "in":
    case "not_in": {
      const vals = (Array.isArray(flt.values) ? flt.values : String(flt.value ?? "").split(",")).map((v) => coerce(f, v));
      if (!vals.length || vals.length > 200) throw new ToolError("Give 1–200 values for in / not_in.");
      return op === "in" ? { in: vals } : { notIn: vals };
    }
    case "contains":
    case "starts_with":
      if (f.type !== "String" && !f.isEnum) throw new ToolError(`${op} works on text columns only.`);
      return op === "contains" ? { contains: String(flt.value ?? ""), mode: "insensitive" } : { startsWith: String(flt.value ?? ""), mode: "insensitive" };
    case "is_null": return { equals: null };
    case "not_null": return { not: null };
    default: throw new ToolError(`Unknown operator "${op}". Use one of ${OPS.join(", ")}.`);
  }
}

export function scopeWhere(table: string, outletIds: string[]): any {
  const t = TABLES[table];
  const inIds = { in: outletIds };
  return "via" in t.scope ? { [t.scope.via]: { is: { [t.scope.field]: inIds } } } : { [t.scope.field]: inIds };
}

export function buildWhere(table: string, meta: ModelMeta, filters: unknown, outletIds: string[]): any {
  const and: any[] = [];
  const list = Array.isArray(filters) ? filters : [];
  if (list.length > 20) throw new ToolError("Use at most 20 filters.");
  for (const raw of list) {
    const flt = (raw || {}) as Filter;
    const r = ref(meta, flt.field);
    const c = condition(r.f, String(flt.op || "eq"), flt);
    if (c === undefined) throw new ToolError(`"ne" with a date-only value is not supported on ${r.path}; use lt / gt.`);
    and.push(r.rel ? { [r.rel]: { is: { [r.f.name]: c } } } : { [r.f.name]: c });
  }
  and.push(scopeWhere(table, outletIds)); // always last, always applied
  return { AND: and };
}

// ── Reading a value of a (possibly parent) column from a selected row ───────
function selectFor(refs: Ref[]): any {
  const sel: any = {};
  for (const r of refs) {
    if (r.rel) {
      sel[r.rel] = sel[r.rel] || { select: {} };
      sel[r.rel].select[r.f.name] = true;
    } else sel[r.f.name] = true;
  }
  return sel;
}
const valueOf = (row: any, r: Ref) => (r.rel ? row?.[r.rel]?.[r.f.name] : row?.[r.f.name]);

function bucketOf(v: any, f: FieldMeta, unit: string): string {
  if (v == null) return "(none)";
  const day = v instanceof Date ? istDateOf(v) : String(v).slice(0, 10);
  switch (unit) {
    case "day": return day;
    case "month": return day.slice(0, 7);
    case "weekday": return isDate(day) ? weekdayOf(day) : "(none)";
    case "week": {
      if (!isDate(day)) return "(none)";
      const d = new Date(`${day}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); // Monday of that week
      return `week of ${d.toISOString().slice(0, 10)}`;
    }
    case "hour":
      if (!(v instanceof Date)) throw new ToolError(`hour buckets need a date-time column, not ${f.name}.`);
      return `${String(new Date(v.getTime() + IST_MS).getUTCHours()).padStart(2, "0")}:00`;
    default: throw new ToolError(`Unknown bucket unit "${unit}". Use day, week, month, weekday or hour.`);
  }
}

const arr = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : []);
const num = (v: any) => (v == null ? 0 : typeof v === "object" && typeof v.toNumber === "function" ? v.toNumber() : Number(v) || 0);
const r2 = (x: number) => Math.round(x * 100) / 100;

/** Replace id columns in grouped rows with names where the parent has a name. */
async function addNames(tx: any, meta: ModelMeta, keys: string[], rows: any[]) {
  for (const k of keys) {
    const rel = [...meta.rels.values()].find((r) => r.fromField === k);
    const target = rel?.target || EXTRA_REFS[meta.name]?.[k];
    if (!target) continue;
    const tm = modelMeta(target);
    if (!tm.hasName) continue;
    const ids = [...new Set(rows.map((r) => r[k]).filter((x) => typeof x === "string"))].slice(0, 2000);
    if (!ids.length) continue;
    const found = await tx[tm.delegate].findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
    const names = new Map(found.map((x: any) => [x.id, x.name]));
    for (const r of rows) if (names.has(r[k])) r[`${k.replace(/Id$/, "")}_name`] = names.get(r[k]);
  }
}

export interface QueryArgs {
  table: string; filters?: Filter[]; group_by?: string[]; bucket?: { field: string; unit: string };
  sum?: string[]; avg?: string[]; min?: string[]; max?: string[]; count?: boolean;
  fields?: string[]; order_by?: string; order?: string; limit?: number; outlet?: string;
}

export async function runQuery(tx: any, ctx: NsncCtx, a: QueryArgs) {
  const table = String(a.table || "");
  const def = TABLES[table];
  if (!def) throw new ToolError(`Unknown table "${table}". Tables: ${Object.keys(TABLES).join(", ")}.`);
  const meta = modelMeta(def.model);
  const d = tx[meta.delegate];
  const outletIds = pickOutlets(ctx, a.outlet);
  const where = buildWhere(table, meta, a.filters, outletIds);
  const dir = String(a.order || "").toLowerCase() === "asc" ? "asc" : "desc";

  const groupRefs = arr(a.group_by).map((g) => ref(meta, g));
  const aggSpec = (["sum", "avg", "min", "max"] as const).flatMap((k) => arr(a[k]).map((f) => ({ k, r: ref(meta, f) })));
  for (const s of aggSpec) {
    if ((s.k === "sum" || s.k === "avg") && !s.r.f.numeric) throw new ToolError(`${s.k} needs a number column, not ${s.r.path}.`);
  }
  const bucket = a.bucket && a.bucket.field ? { r: ref(meta, a.bucket.field), unit: String(a.bucket.unit || "day") } : null;
  const grouped = groupRefs.length > 0 || !!bucket;
  const aggregated = grouped || aggSpec.length > 0 || a.count === true;

  // ── 1. Row listing ─────────────────────────────────────────────────────────
  if (!aggregated) {
    const limit = Math.min(Math.max(Number(a.limit) || 50, 1), 200);
    let refs = arr(a.fields).map((f) => ref(meta, f));
    if (!refs.length) refs = [...meta.fields.values()].slice(0, 24).map((f) => ({ f, path: f.name }));
    // show the name of linked rows next to their id (e.g. employeeId → employee name)
    for (const r of [...refs]) {
      if (r.rel) continue;
      const rel = [...meta.rels.values()].find((x) => x.fromField === r.f.name);
      if (rel && modelMeta(rel.target).hasName && !refs.some((x) => x.rel === rel.name && x.f.name === "name")) {
        refs.push({ rel: rel.name, f: modelMeta(rel.target).fields.get("name")!, path: `${rel.name}.name` });
      }
    }
    let orderBy: any;
    if (a.order_by) {
      const o = ref(meta, a.order_by);
      orderBy = o.rel ? { [o.rel]: { [o.f.name]: dir } } : { [o.f.name]: dir };
    } else if (def.dateField && meta.fields.has(def.dateField)) orderBy = { [def.dateField]: "desc" };
    const [rows, total] = await Promise.all([
      d.findMany({ where, select: selectFor(refs), orderBy, take: limit }),
      d.count({ where }),
    ]);
    const out = rows.map((row: any) => Object.fromEntries(refs.map((r) => [r.path, plain(valueOf(row, r))])));
    return { table, matchingRows: total, shown: out.length, rows: out };
  }

  // ── 2. Totals over all matching rows (no grouping) ─────────────────────────
  const simple = (rs: Ref[]) => rs.every((r) => !r.rel);
  if (!grouped && simple(aggSpec.map((s) => s.r))) {
    const q: any = { where, _count: { _all: true } };
    for (const s of aggSpec) { q[`_${s.k}`] = q[`_${s.k}`] || {}; q[`_${s.k}`][s.r.f.name] = true; }
    const res = await d.aggregate(q);
    const out: any = { rows_counted: res._count._all };
    for (const s of aggSpec) out[`${s.k}_${s.r.path}`] = plain(res[`_${s.k}`][s.r.f.name]);
    return { table, result: out };
  }

  // ── 3. Grouped totals ───────────────────────────────────────────────────────
  const limit = Math.min(Math.max(Number(a.limit) || 100, 1), 300);
  let flat: any[];
  if (!bucket && simple(groupRefs) && simple(aggSpec.map((s) => s.r))) {
    const q: any = { by: groupRefs.map((r) => r.f.name), where, _count: { _all: true } };
    for (const s of aggSpec) { q[`_${s.k}`] = q[`_${s.k}`] || {}; q[`_${s.k}`][s.r.f.name] = true; }
    const res = await d.groupBy(q);
    flat = res.map((g: any) => {
      const o: any = {};
      for (const r of groupRefs) o[r.path] = plain(g[r.f.name]);
      o.count = g._count._all;
      for (const s of aggSpec) o[`${s.k}_${s.r.path}`] = plain(g[`_${s.k}`][s.r.f.name]);
      return o;
    });
  } else {
    // Buckets (day / week / month / weekday / hour) or parent columns: add up in code.
    const refs = [...groupRefs, ...aggSpec.map((s) => s.r), ...(bucket ? [bucket.r] : [])];
    const rows = await d.findMany({ where, select: selectFor(refs), take: MAX_SCAN + 1 });
    if (rows.length > MAX_SCAN) throw new ToolError(`More than ${MAX_SCAN} rows match. Narrow the date range or add filters.`);
    const groups = new Map<string, any>();
    for (const row of rows) {
      const keyVals = groupRefs.map((r) => plain(valueOf(row, r)));
      if (bucket) keyVals.push(bucketOf(valueOf(row, bucket.r), bucket.r.f, bucket.unit));
      const key = JSON.stringify(keyVals);
      let g = groups.get(key);
      if (!g) {
        g = { o: {}, n: 0, acc: aggSpec.map(() => ({ sum: 0, n: 0, min: undefined as any, max: undefined as any })) };
        groupRefs.forEach((r, i) => { g.o[r.path] = keyVals[i]; });
        if (bucket) g.o[bucket.unit] = keyVals[keyVals.length - 1];
        groups.set(key, g);
      }
      g.n++;
      aggSpec.forEach((s, i) => {
        const v = valueOf(row, s.r);
        if (v == null) return;
        const acc = g.acc[i];
        const x = s.r.f.numeric ? num(v) : v;
        if (s.r.f.numeric) { acc.sum += x; acc.n++; }
        if (acc.min === undefined || x < acc.min) acc.min = x;
        if (acc.max === undefined || x > acc.max) acc.max = x;
      });
    }
    flat = [...groups.values()].map((g) => {
      const o = { ...g.o, count: g.n };
      aggSpec.forEach((s, i) => {
        const acc = g.acc[i];
        o[`${s.k}_${s.r.path}`] = s.k === "sum" ? r2(acc.sum) : s.k === "avg" ? (acc.n ? r2(acc.sum / acc.n) : null) : plain(acc[s.k]);
      });
      return o;
    });
    if (bucket && !a.order_by) {
      // natural order for time buckets
      const order = bucket.unit === "weekday" ? (x: any) => ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"].indexOf(x[bucket.unit]) : null;
      flat.sort((x, y) => (order ? order(x) - order(y) : String(x[bucket.unit]).localeCompare(String(y[bucket.unit]))));
    }
  }

  const sortKey = a.order_by ? String(a.order_by) : (aggSpec[0] ? `${aggSpec[0].k}_${aggSpec[0].r.path}` : "count");
  if (a.order_by || !bucket) {
    flat.sort((x, y) => {
      const vx = x[sortKey], vy = y[sortKey];
      if (vx == null && vy == null) return 0;
      if (vx == null) return 1;
      if (vy == null) return -1;
      const c = typeof vx === "number" && typeof vy === "number" ? vx - vy : String(vx).localeCompare(String(vy));
      return dir === "asc" ? c : -c;
    });
  }
  const groupsTotal = flat.length;
  const shown = flat.slice(0, limit);
  await addNames(tx, meta, groupRefs.filter((r) => !r.rel).map((r) => r.f.name), shown);
  return { table, groups: groupsTotal, shown: shown.length, rows: shown };
}
