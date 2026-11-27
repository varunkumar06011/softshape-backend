// ─────────────────────────────────────────────────────────────────────────────
// T1 Task Portal — Head Accountant master daily report (the /t1 portal)
// ─────────────────────────────────────────────────────────────────────────────
// Standalone, like Store Stock: own tables (t1_users, t1_reports,
// t1_report_revisions), own router, own outlet lookup. It does not use the
// main app's authenticate / withTenantContext and reads no other module's data.
//
// Access:
//   - The outlet code (Outlet.restaurantCode) is in the URL: /api/t1/:code/...
//   - Accountants sign in with username + password (t1_users) and get a 12 h token.
//   - Accountant accounts are created / reset / disabled by the outlet's OWNER or
//     ADMIN, who authorises each such call with their normal Softshape email +
//     password (checked against the User table, never stored here).
//
// Data safety ("entries never vanish"):
//   - There is no delete route for reports.
//   - One report per outlet + date + branch; each save bumps `version` and writes
//     an immutable row to t1_report_revisions, so every earlier save is kept.
//   - Saves carry the version they were based on; a stale save gets 409 with the
//     current report instead of overwriting someone else's newer save.
// ─────────────────────────────────────────────────────────────────────────────

import { Router, type Request, type Response, type NextFunction } from "express";
import rateLimit from "express-rate-limit";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { Prisma } from "@prisma/client";
import { basePrisma } from "../lib/prisma";
import logger from "../lib/logger";

const router = Router();
const TOKEN_AUD = "t1-portal";
const TOKEN_TTL = "12h";
const MAX_DATA_BYTES = 64 * 1024;

function secret(): string {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error("JWT_SECRET is not set");
  return s;
}

// ── Rate limits ──────────────────────────────────────────────────────────────
router.use(rateLimit({
  windowMs: 60_000,
  max: 240,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || "unknown",
  message: { error: "Too many requests. Please wait a moment." },
}));

// Wrong outlet codes and wrong passwords share one budget: 10 per IP per 10 minutes.
const misses = new Map<string, { n: number; reset: number }>();
function tooManyMisses(ip: string): boolean {
  const m = misses.get(ip);
  return !!m && m.reset > Date.now() && m.n >= 10;
}
function recordMiss(ip: string) {
  const now = Date.now();
  const m = misses.get(ip);
  if (!m || m.reset <= now) misses.set(ip, { n: 1, reset: now + 10 * 60_000 });
  else m.n++;
  if (misses.size > 5000) for (const [k, v] of misses) if (v.reset <= now) misses.delete(k);
}
export function _resetT1Limits() { misses.clear(); outletCache.clear(); }

// ── Outlet lookup from the code in the URL ───────────────────────────────────
interface OutletRef { id: string; name: string; code: string }
const outletCache = new Map<string, { at: number; outlet: OutletRef | null }>();

async function lookupOutlet(raw: string): Promise<OutletRef | null> {
  const key = raw.toUpperCase();
  const hit = outletCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.outlet;
  const o = await basePrisma.outlet.findFirst({
    where: { restaurantCode: key },
    select: { id: true, name: true, isActive: true, restaurantCode: true },
  });
  const outlet = o && o.isActive ? { id: o.id, name: o.name, code: o.restaurantCode } : null;
  if (outletCache.size > 500) outletCache.clear();
  outletCache.set(key, { at: Date.now(), outlet });
  return outlet;
}

export async function withOutlet(req: Request, res: Response, next: NextFunction) {
  try {
    const ip = req.ip || "unknown";
    if (tooManyMisses(ip)) return res.status(429).json({ error: "Too many wrong attempts. Try again in a few minutes." });
    const raw = String(req.params.code || "").trim();
    if (!/^[A-Za-z0-9_-]{2,64}$/.test(raw)) { recordMiss(ip); return res.status(404).json({ error: "Outlet not found" }); }
    const outlet = await lookupOutlet(raw);
    if (!outlet) { recordMiss(ip); return res.status(404).json({ error: "Outlet not found" }); }
    (req as any).outlet = outlet;
    next();
  } catch (err) {
    logger.error({ err }, "[T1] outlet lookup failed");
    res.status(500).json({ error: "Something went wrong. Please try again." });
  }
}
const outletOf = (req: Request): OutletRef => (req as any).outlet;

// ── Accountant session ───────────────────────────────────────────────────────
interface T1Session { uid: string; outletId: string; name: string; username: string }

export async function withAccountant(req: Request, res: Response, next: NextFunction) {
  try {
    const h = String(req.headers.authorization || "");
    const token = h.startsWith("Bearer ") ? h.slice(7) : "";
    if (!token) return res.status(401).json({ error: "Please sign in." });
    let p: any;
    try { p = jwt.verify(token, secret(), { audience: TOKEN_AUD }); }
    catch { return res.status(401).json({ error: "Session expired. Please sign in again." }); }
    const outlet = outletOf(req);
    if (p.outletId !== outlet.id) return res.status(401).json({ error: "Please sign in again." });
    const u = await basePrisma.t1User.findFirst({ where: { id: p.uid, outletId: outlet.id } });
    if (!u || !u.isActive) return res.status(401).json({ error: "This account is disabled. Ask the owner." });
    (req as any).t1 = { uid: u.id, outletId: outlet.id, name: u.displayName, username: u.username } as T1Session;
    next();
  } catch (err) {
    logger.error({ err }, "[T1] session check failed");
    res.status(500).json({ error: "Something went wrong. Please try again." });
  }
}
const sessionOf = (req: Request): T1Session => (req as any).t1;

// ── Owner / admin authorisation (Softshape email + password) ────────────────
async function verifyOwner(req: Request, res: Response): Promise<{ id: string; name: string } | null> {
  const ip = req.ip || "unknown";
  const outlet = outletOf(req);
  const email = clean(req.body?.ownerEmail, 200).toLowerCase();
  const password = String(req.body?.ownerPassword ?? "");
  if (!email || !password) { res.status(400).json({ error: "Owner email and password are required." }); return null; }
  const user = await basePrisma.user.findFirst({
    where: { email },
    select: { id: true, name: true, role: true, isActive: true, passwordHash: true, outletId: true },
  });
  let ok = !!user && user.isActive && !!user.passwordHash && (user.role === "OWNER" || user.role === "ADMIN");
  if (ok && user!.outletId !== outlet.id) {
    const access = await basePrisma.outletAccess.findFirst({ where: { userId: user!.id, outletId: outlet.id } });
    ok = !!access;
  }
  if (ok) ok = await bcrypt.compare(password, user!.passwordHash!);
  if (!ok) {
    recordMiss(ip);
    res.status(401).json({ error: "Owner email or password is wrong, or this account is not an owner/admin of this outlet." });
    return null;
  }
  return { id: user!.id, name: user!.name };
}

// ── Helpers ──────────────────────────────────────────────────────────────────
const clean = (v: unknown, max: number): string => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, max);
function istToday(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}
function validDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
function addDays(s: string, n: number): string {
  const d = new Date(`${s}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/;
const USERNAME_RE = /^[a-z0-9._-]{3,32}$/;

// Keeps only plain JSON: objects / arrays of strings, finite numbers, booleans, null.
// Strings capped at 1000 chars, depth 5, 400 keys per object. Unknown types dropped.
export function sanitizeData(v: unknown, depth = 0): unknown {
  if (depth > 5) return null;
  if (v === null || typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") return v.slice(0, 1000);
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => sanitizeData(x, depth + 1));
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 400)) {
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(k)) continue;
      const s = sanitizeData(x, depth + 1);
      if (s !== undefined) out[k] = s;
    }
    return out;
  }
  return undefined;
}

const mapReport = (r: any) => r && ({
  id: r.id,
  date: r.date,
  branch: r.branch,
  data: r.data,
  version: r.version,
  createdBy: r.createdBy,
  updatedBy: r.updatedBy,
  createdAt: new Date(r.createdAt).getTime(),
  updatedAt: new Date(r.updatedAt).getTime(),
});

function fail(res: Response, err: unknown, what: string) {
  logger.error({ err }, `[T1] ${what} failed`);
  res.status(500).json({ error: "Something went wrong. Please try again." });
}

// ─────────────────────────────────────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────────────────────────────────────

// Outlet name + whether any accountant exists yet (so the UI can guide first setup).
router.get("/:code/info", withOutlet, async (req, res) => {
  try {
    const o = outletOf(req);
    const n = await basePrisma.t1User.count({ where: { outletId: o.id, isActive: true } });
    res.json({ outlet: { name: o.name, code: o.code }, hasAccountants: n > 0, today: istToday() });
  } catch (err) { fail(res, err, "info"); }
});

router.post("/:code/login", withOutlet, async (req, res) => {
  try {
    const ip = req.ip || "unknown";
    const o = outletOf(req);
    const username = clean(req.body?.username, 32).toLowerCase();
    const password = String(req.body?.password ?? "");
    const u = username ? await basePrisma.t1User.findFirst({ where: { outletId: o.id, username } }) : null;
    const ok = !!u && u.isActive && !!password && await bcrypt.compare(password, u.passwordHash);
    if (!ok) { recordMiss(ip); return res.status(401).json({ error: "Wrong username or password." }); }
    const token = jwt.sign({ uid: u!.id, outletId: o.id }, secret(), { audience: TOKEN_AUD, expiresIn: TOKEN_TTL });
    res.json({ token, user: { name: u!.displayName, username: u!.username }, outlet: { name: o.name, code: o.code } });
  } catch (err) { fail(res, err, "login"); }
});

router.get("/:code/me", withOutlet, withAccountant, (req, res) => {
  const s = sessionOf(req), o = outletOf(req);
  res.json({ user: { name: s.name, username: s.username }, outlet: { name: o.name, code: o.code }, today: istToday() });
});

// ── Owner: manage accountant accounts ────────────────────────────────────────
router.post("/:code/owner/accountants/list", withOutlet, async (req, res) => {
  try {
    if (!(await verifyOwner(req, res))) return;
    const rows = await basePrisma.t1User.findMany({ where: { outletId: outletOf(req).id }, orderBy: { createdAt: "asc" } });
    res.json({ accountants: rows.map((u: any) => ({ id: u.id, username: u.username, name: u.displayName, isActive: u.isActive, createdAt: new Date(u.createdAt).getTime() })) });
  } catch (err) { fail(res, err, "list accountants"); }
});

router.post("/:code/owner/accountants", withOutlet, async (req, res) => {
  try {
    const owner = await verifyOwner(req, res);
    if (!owner) return;
    const o = outletOf(req);
    const username = clean(req.body?.username, 32).toLowerCase();
    const name = clean(req.body?.name, 80);
    const password = String(req.body?.password ?? "");
    if (!USERNAME_RE.test(username)) return res.status(400).json({ error: "Username: 3–32 characters, letters, numbers, dot, dash or underscore." });
    if (!name) return res.status(400).json({ error: "Enter the accountant's name." });
    if (password.length < 6 || password.length > 72) return res.status(400).json({ error: "Password must be 6 to 72 characters." });
    try {
      const u = await basePrisma.t1User.create({
        data: { outletId: o.id, username, displayName: name, passwordHash: await bcrypt.hash(password, 12), createdBy: owner.name },
      });
      res.status(201).json({ accountant: { id: u.id, username: u.username, name: u.displayName, isActive: u.isActive } });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        return res.status(409).json({ error: "That username is already taken." });
      }
      throw e;
    }
  } catch (err) { fail(res, err, "create accountant"); }
});

// Reset password and/or enable / disable. Accounts are never deleted (their name stays on saved reports).
router.post("/:code/owner/accountants/:id", withOutlet, async (req, res) => {
  try {
    if (!(await verifyOwner(req, res))) return;
    const o = outletOf(req);
    const u = await basePrisma.t1User.findFirst({ where: { id: String(req.params.id), outletId: o.id } });
    if (!u) return res.status(404).json({ error: "Accountant not found." });
    const data: Record<string, unknown> = {};
    if (req.body?.password != null && req.body.password !== "") {
      const p = String(req.body.password);
      if (p.length < 6 || p.length > 72) return res.status(400).json({ error: "Password must be 6 to 72 characters." });
      data.passwordHash = await bcrypt.hash(p, 12);
    }
    if (typeof req.body?.isActive === "boolean") data.isActive = req.body.isActive;
    if (req.body?.name != null) {
      const name = clean(req.body.name, 80);
      if (!name) return res.status(400).json({ error: "Enter the accountant's name." });
      data.displayName = name;
    }
    if (!Object.keys(data).length) return res.status(400).json({ error: "Nothing to change." });
    const n = await basePrisma.t1User.update({ where: { id: u.id }, data });
    res.json({ accountant: { id: n.id, username: n.username, name: n.displayName, isActive: n.isActive } });
  } catch (err) { fail(res, err, "update accountant"); }
});

// ── Reports ──────────────────────────────────────────────────────────────────
// List (no full data) for a date range, newest first. Default: last 62 days.
router.get("/:code/reports", withOutlet, withAccountant, async (req, res) => {
  try {
    const o = outletOf(req);
    const to = validDate(String(req.query.to || "")) ? String(req.query.to) : istToday();
    const from = validDate(String(req.query.from || "")) ? String(req.query.from) : addDays(to, -61);
    const rows = await basePrisma.t1Report.findMany({
      where: { outletId: o.id, date: { gte: from, lte: to } },
      orderBy: [{ date: "desc" }, { branch: "asc" }],
      select: { id: true, date: true, branch: true, version: true, updatedBy: true, updatedAt: true, createdBy: true, createdAt: true, data: true },
      take: 1000,
    });
    res.json({
      from, to,
      reports: rows.map((r: any) => ({
        id: r.id, date: r.date, branch: r.branch, version: r.version,
        updatedBy: r.updatedBy, updatedAt: new Date(r.updatedAt).getTime(),
        totals: (r.data && typeof r.data === "object" && (r.data as any)._totals) || null,
      })),
    });
  } catch (err) { fail(res, err, "list reports"); }
});

function reportParams(req: Request, res: Response): { date: string; branch: string } | null {
  const date = String(req.params.date || "");
  const branch = clean(req.params.branch, 40);
  if (!validDate(date)) { res.status(400).json({ error: "Invalid date." }); return null; }
  if (!BRANCH_RE.test(branch)) { res.status(400).json({ error: "Invalid branch." }); return null; }
  return { date, branch };
}

// One report, plus the same branch's report from 7 days earlier (for the "same day last week" rows).
router.get("/:code/reports/:date/:branch", withOutlet, withAccountant, async (req, res) => {
  try {
    const p = reportParams(req, res);
    if (!p) return;
    const o = outletOf(req);
    const [report, lastWeek] = await Promise.all([
      basePrisma.t1Report.findUnique({ where: { outletId_date_branch: { outletId: o.id, date: p.date, branch: p.branch } } }),
      basePrisma.t1Report.findUnique({ where: { outletId_date_branch: { outletId: o.id, date: addDays(p.date, -7), branch: p.branch } } }),
    ]);
    res.json({ report: mapReport(report) || null, lastWeek: lastWeek ? { date: lastWeek.date, data: lastWeek.data } : null });
  } catch (err) { fail(res, err, "get report"); }
});

router.put("/:code/reports/:date/:branch", withOutlet, withAccountant, async (req, res) => {
  try {
    const p = reportParams(req, res);
    if (!p) return;
    if (p.date > addDays(istToday(), 1)) return res.status(400).json({ error: "You cannot save a report for a future date." });
    const raw = req.body?.data;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return res.status(400).json({ error: "Report data is missing." });
    const data = sanitizeData(raw) as Prisma.InputJsonObject;
    if (JSON.stringify(data).length > MAX_DATA_BYTES) return res.status(413).json({ error: "Report is too large." });
    const baseVersion = Number.isInteger(req.body?.baseVersion) ? Number(req.body.baseVersion) : 0;
    const o = outletOf(req), s = sessionOf(req);

    const result = await basePrisma.$transaction(async (tx: any) => {
      const cur = await tx.t1Report.findUnique({ where: { outletId_date_branch: { outletId: o.id, date: p.date, branch: p.branch } } });
      if (cur && cur.version !== baseVersion) return { conflict: cur };
      if (!cur && baseVersion !== 0) return { conflict: null, gone: true };
      const saved = cur
        ? await tx.t1Report.update({
            where: { id: cur.id },
            data: { data, version: cur.version + 1, updatedBy: s.name },
          })
        : await tx.t1Report.create({
            data: { outletId: o.id, date: p.date, branch: p.branch, data, version: 1, createdBy: s.name, updatedBy: s.name },
          });
      await tx.t1ReportRevision.create({
        data: { reportId: saved.id, outletId: o.id, version: saved.version, data, savedBy: s.name },
      });
      return { saved };
    });

    if ("saved" in result) return res.json({ report: mapReport(result.saved) });
    if ((result as any).gone) return res.status(409).json({ error: "This report changed. Reload it and try again.", report: null });
    return res.status(409).json({
      error: `This report was saved by ${result.conflict.updatedBy} after you opened it. Load their version first, then make your changes again.`,
      report: mapReport(result.conflict),
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return res.status(409).json({ error: "Someone else saved this report at the same moment. Reload and try again." });
    }
    fail(res, err, "save report");
  }
});

// Every saved version of one report, newest first (data included so any version can be restored).
router.get("/:code/reports/:date/:branch/history", withOutlet, withAccountant, async (req, res) => {
  try {
    const p = reportParams(req, res);
    if (!p) return;
    const o = outletOf(req);
    const r = await basePrisma.t1Report.findUnique({ where: { outletId_date_branch: { outletId: o.id, date: p.date, branch: p.branch } }, select: { id: true } });
    if (!r) return res.json({ revisions: [] });
    const revs = await basePrisma.t1ReportRevision.findMany({ where: { reportId: r.id, outletId: o.id }, orderBy: { version: "desc" }, take: 200 });
    res.json({ revisions: revs.map((v: any) => ({ version: v.version, savedBy: v.savedBy, savedAt: new Date(v.createdAt).getTime(), data: v.data })) });
  } catch (err) { fail(res, err, "history"); }
});

export default router;
