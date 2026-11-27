// ─────────────────────────────────────────────────────────────────────────────
// NSNC — AI business assistant inside the T1 portal (/api/nsnc/:code/*)
// ─────────────────────────────────────────────────────────────────────────────
// Signed-in T1 users ask questions in plain language ("eggs used from 1 to 25
// Nov", "how can I increase sales", "what gaps do you see"). The answer is built
// by Google Gemini from data fetched through read-only tools over the T1
// reports, the Store portal and the admin / POS tables of the same business
// (every active outlet in the T1 outlet's organisation).
//
// Safety:
//   - Read-only: every data read runs in a PostgreSQL READ ONLY transaction.
//   - Scoped: tools only see this organisation's outlets; tables and columns
//     are allow-listed (see services/nsnc/catalog.ts).
//   - The Gemini key stays on the server (GEMINI_API_KEY) and is never returned.
//   - Limits: 30 questions per user per 10 minutes, one at a time per user,
//     600 per business per day.
// ─────────────────────────────────────────────────────────────────────────────

import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { basePrisma } from "../lib/prisma";
import logger from "../lib/logger";
import { withOutlet, withAccountant } from "./t1Portal";
import { askNsnc, nsncEnabled, NsncError } from "../services/nsnc/agent";
import type { NsncCtx } from "../services/nsnc/query";

const router = Router();

router.use(rateLimit({
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || "unknown",
  message: { error: "Too many requests. Please wait a moment." },
}));

const askLimit = rateLimit({
  windowMs: 10 * 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `u:${(req as any).t1?.uid || req.ip || "unknown"}`,
  message: { error: "You have asked a lot of questions. Please wait a few minutes." },
});

const istToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

// Outlets of the same business (organisation), cached for 5 minutes.
const orgCache = new Map<string, { at: number; outlets: NsncCtx["outlets"] }>();
async function businessOutlets(outletId: string): Promise<NsncCtx["outlets"]> {
  const hit = orgCache.get(outletId);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.outlets;
  const me = await basePrisma.outlet.findFirst({ where: { id: outletId }, select: { organizationId: true } });
  const rows = me
    ? await basePrisma.outlet.findMany({ where: { organizationId: me.organizationId, isActive: true }, select: { id: true, name: true, restaurantCode: true }, orderBy: { createdAt: "asc" } })
    : [];
  const outlets = rows.map((o) => ({ id: o.id, name: o.name, code: o.restaurantCode }));
  if (!outlets.some((o) => o.id === outletId)) outlets.unshift({ id: outletId, name: "This outlet", code: "" });
  if (orgCache.size > 500) orgCache.clear();
  orgCache.set(outletId, { at: Date.now(), outlets });
  return outlets;
}

const inFlight = new Set<string>();
const daily = new Map<string, { day: string; n: number }>();
const DAILY_CAP = 600;
export function _resetNsncLimits() { inFlight.clear(); daily.clear(); orgCache.clear(); }

function cleanHistory(raw: unknown): { role: "user" | "model"; text: string }[] {
  if (!Array.isArray(raw)) return [];
  const out = raw
    .slice(-12)
    .map((h: any) => ({ role: h?.role === "model" ? "model" as const : "user" as const, text: String(h?.text ?? "").slice(0, 6000).trim() }))
    .filter((h) => h.text);
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

router.get("/:code/status", withOutlet, withAccountant, (_req: Request, res: Response) => {
  res.json({ enabled: nsncEnabled() });
});

router.post("/:code/ask", withOutlet, withAccountant, askLimit, async (req: Request, res: Response) => {
  const s = (req as any).t1 as { uid: string; outletId: string };
  const question = String(req.body?.question ?? "").trim().slice(0, 2000);
  if (question.length < 2) return res.status(400).json({ error: "Type a question." });
  if (!nsncEnabled()) return res.status(503).json({ error: "NSNC is not set up yet. Ask the admin to add the AI key." });
  if (inFlight.has(s.uid)) return res.status(429).json({ error: "NSNC is still answering your last question." });

  const today = istToday();
  const d = daily.get(s.outletId);
  if (d && d.day === today && d.n >= DAILY_CAP) return res.status(429).json({ error: "Today's NSNC question limit is reached. Try again tomorrow." });
  daily.set(s.outletId, { day: today, n: d && d.day === today ? d.n + 1 : 1 });

  inFlight.add(s.uid);
  try {
    const ctx: NsncCtx = { outlets: await businessOutlets(s.outletId), homeOutletId: s.outletId, today };
    const r = await askNsnc(ctx, question, cleanHistory(req.body?.history));
    const seen = new Set<string>();
    const sources = r.sources
      .map((x) => ({ label: x.label, from: x.args?.from || undefined, to: x.args?.to || undefined, search: x.args?.search || x.args?.table || undefined }))
      .filter((x) => { const k = JSON.stringify(x); if (seen.has(k)) return false; seen.add(k); return true; });
    logger.info({ outletId: s.outletId, ms: r.ms, tools: r.sources.map((x) => x.tool), model: r.model }, "[NSNC] answered");
    res.json({ answer: r.answer, sources, model: r.model });
  } catch (err: any) {
    if (err instanceof NsncError) return res.status(err.status).json({ error: err.message });
    logger.error({ err: err?.message }, "[NSNC] ask failed");
    res.status(500).json({ error: "Something went wrong. Please try again." });
  } finally {
    inFlight.delete(s.uid);
  }
});

export default router;
