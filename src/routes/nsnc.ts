// ─────────────────────────────────────────────────────────────────────────────
// NSNC — AI business assistant inside the T1 portal (/api/nsnc/:code/*)
// ─────────────────────────────────────────────────────────────────────────────
// Signed-in T1 users ask questions in plain language ("eggs used from 1 to 25
// Nov", "how can I increase sales", "what gaps do you see"). The answer is built
// by Google Gemini from data fetched through read-only tools over the T1
// reports, the Store portal and the admin / POS tables of the same business
// (every active outlet in the T1 outlet's organisation).
//
// How a question runs (made for phones, where one long request easily breaks):
//   POST   /:code/jobs           start   → { id, status: "working", stage, v }
//   GET    /:code/jobs/:id?v=n   waits up to 20 s for news → working | done | error
//   DELETE /:code/jobs/:id       stop it
// The answer is worked out in the background and kept for 15 minutes, so the
// screen can be closed, the phone locked or the network dropped and the answer
// is still picked up afterwards. A new question from the same user stops the
// one still running, so nobody is ever blocked by an old question.
// POST /:code/ask is the older one-request form (same jobs underneath), kept for
// screens that have not reloaded the new version yet.
//
// Safety:
//   - Read-only: every data read runs in a PostgreSQL READ ONLY transaction.
//   - Scoped: tools only see this organisation's outlets; tables and columns
//     are allow-listed (see services/nsnc/catalog.ts).
//   - The Gemini key stays on the server (GEMINI_API_KEY) and is never returned.
//   - Limits: 30 questions per user per 10 minutes, one running per user,
//     600 per business per day.
//   - Jobs live in this process's memory (single Railway instance); a restart
//     drops them and the screen asks the user to ask again.
// ─────────────────────────────────────────────────────────────────────────────

import { randomBytes } from "crypto";
import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { basePrisma } from "../lib/prisma";
import logger from "../lib/logger";
import { withOutlet, withAccountant } from "./t1Portal";
import { askNsnc, nsncEnabled, NsncError } from "../services/nsnc/agent";
import type { NsncCtx } from "../services/nsnc/query";

const router = Router();

// Waiting for an answer is a stream of short polls; they get their own
// per-user limit instead of the per-IP one (a restaurant shares one IP).
const isPoll = (req: Request) => req.method === "GET" && /\/jobs\/[^/]+$/.test(req.path);

router.use(rateLimit({
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || "unknown",
  skip: isPoll,
  message: { error: "Too many requests. Please wait a moment." },
}));

const userKey = (req: Request) => `u:${(req as any).t1?.uid || req.ip || "unknown"}`;

const askLimit = rateLimit({
  windowMs: 10 * 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userKey,
  message: { error: "You have asked a lot of questions. Please wait a few minutes." },
});

const pollLimit = rateLimit({
  windowMs: 60_000,
  max: 240,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userKey,
  message: { error: "Too many requests. Please wait a moment." },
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

type Session = { uid: string; outletId: string };
type Turn = { role: "user" | "model"; text: string };
type Source = { label: string; from?: string; to?: string; search?: string };

function cleanHistory(raw: unknown): Turn[] {
  if (!Array.isArray(raw)) return [];
  const out = raw
    .slice(-12)
    .map((h: any) => ({ role: h?.role === "model" ? "model" as const : "user" as const, text: String(h?.text ?? "").slice(0, 6000).trim() }))
    .filter((h) => h.text);
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

// ── Jobs ─────────────────────────────────────────────────────────────────────
interface Job {
  id: string;
  uid: string;
  outletId: string;
  status: "working" | "done" | "error";
  stage: string;
  v: number; // bumps on every change, so a poll can wait for "something new"
  started: number;
  ended?: number;
  answer?: string;
  sources?: Source[];
  model?: string;
  error?: string;
  code?: number;
  ctl: AbortController;
  waiters: Set<() => void>;
}

const KEEP_MS = 15 * 60_000;
const POLL_WAIT_MS = 20_000;
const MAX_JOBS = 2_000;
const jobs = new Map<string, Job>();
const running = new Map<string, Job>(); // uid → that user's job still working
const daily = new Map<string, { day: string; n: number }>();
const DAILY_CAP = 600;

export function _resetNsncLimits() {
  for (const j of running.values()) j.ctl.abort();
  running.clear();
  jobs.clear();
  daily.clear();
  orgCache.clear();
}

function notify(job: Job) {
  job.v++;
  for (const wake of [...job.waiters]) wake();
}

// Moves a working job to done / error once; later attempts are ignored.
function settle(job: Job, patch: Partial<Job>): boolean {
  if (job.status !== "working") return false;
  Object.assign(job, patch, { ended: Date.now() });
  if (running.get(job.uid) === job) running.delete(job.uid);
  notify(job);
  return true;
}

function stopJob(job: Job | undefined, message: string) {
  if (!job || job.status !== "working") return;
  settle(job, { status: "error", error: message, code: 409 });
  job.ctl.abort(new NsncError(409, message)); // ends the Gemini call at once, the rest at the next step
}

function prune() {
  const now = Date.now();
  for (const [id, j] of jobs) if (j.status !== "working" && now - (j.ended ?? now) > KEEP_MS) jobs.delete(id);
  for (const [id, j] of jobs) { // still too many: drop the oldest finished ones
    if (jobs.size <= MAX_JOBS) break;
    if (j.status !== "working") jobs.delete(id);
  }
}

function startJob(s: Session, question: string, history: Turn[]): Job {
  prune();
  stopJob(running.get(s.uid), "Stopped because you asked a new question.");
  const job: Job = {
    id: randomBytes(12).toString("hex"),
    uid: s.uid,
    outletId: s.outletId,
    status: "working",
    stage: "Starting",
    v: 1,
    started: Date.now(),
    ctl: new AbortController(),
    waiters: new Set(),
  };
  jobs.set(job.id, job);
  running.set(s.uid, job);

  void (async () => {
    try {
      const ctx: NsncCtx = { outlets: await businessOutlets(s.outletId), homeOutletId: s.outletId, today: istToday() };
      const r = await askNsnc(ctx, question, history, {
        signal: job.ctl.signal,
        onStage: (st) => { if (job.status === "working" && st !== job.stage) { job.stage = st; notify(job); } },
      });
      const seen = new Set<string>();
      const sources = r.sources
        .map((x) => ({ label: x.label, from: x.args?.from || undefined, to: x.args?.to || undefined, search: x.args?.search || x.args?.table || undefined }))
        .filter((x) => { const k = JSON.stringify(x); if (seen.has(k)) return false; seen.add(k); return true; });
      if (settle(job, { status: "done", answer: r.answer, sources, model: r.model })) {
        logger.info({ outletId: s.outletId, ms: r.ms, tools: r.sources.map((x) => x.tool), model: r.model }, "[NSNC] answered");
      }
    } catch (err: any) {
      if (err instanceof NsncError) settle(job, { status: "error", error: err.message, code: err.status });
      else {
        logger.error({ err: err?.message }, "[NSNC] ask failed");
        settle(job, { status: "error", error: "Something went wrong. Please try again.", code: 500 });
      }
    }
  })();
  return job;
}

function view(j: Job) {
  if (j.status === "working") return { id: j.id, status: j.status, v: j.v, stage: j.stage, ms: Date.now() - j.started };
  if (j.status === "done") return { id: j.id, status: j.status, v: j.v, answer: j.answer, sources: j.sources, model: j.model };
  return { id: j.id, status: j.status, v: j.v, error: j.error, code: j.code };
}

// Resolves on the job's next change, after `ms`, or when the client goes away.
function nextChange(job: Job, ms: number, res: Response): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); job.waiters.delete(done); res.off("close", done); resolve(); };
    const timer = setTimeout(done, ms);
    job.waiters.add(done);
    res.on("close", done);
  });
}

// Checks and counts a new question; on refusal it sends the reply and returns null.
function admit(req: Request, res: Response): { s: Session; question: string; history: Turn[] } | null {
  const s = (req as any).t1 as Session;
  const question = String(req.body?.question ?? "").trim().slice(0, 2000);
  if (question.length < 2) { res.status(400).json({ error: "Type a question." }); return null; }
  if (!nsncEnabled()) { res.status(503).json({ error: "NSNC is not set up yet. Ask the admin to add the AI key." }); return null; }
  const today = istToday();
  const d = daily.get(s.outletId);
  if (d && d.day === today && d.n >= DAILY_CAP) { res.status(429).json({ error: "Today's NSNC question limit is reached. Try again tomorrow." }); return null; }
  daily.set(s.outletId, { day: today, n: d && d.day === today ? d.n + 1 : 1 });
  return { s, question, history: cleanHistory(req.body?.history) };
}

const GONE = { error: "This answer is no longer available. Please ask again." };
function ownJob(req: Request): Job | undefined {
  const s = (req as any).t1 as Session;
  const job = jobs.get(String(req.params.id || ""));
  return job && job.uid === s.uid && job.outletId === s.outletId ? job : undefined;
}

// ── Routes ───────────────────────────────────────────────────────────────────
router.get("/:code/status", withOutlet, withAccountant, (_req: Request, res: Response) => {
  res.json({ enabled: nsncEnabled() });
});

router.post("/:code/jobs", withOutlet, withAccountant, askLimit, (req: Request, res: Response) => {
  const a = admit(req, res);
  if (!a) return;
  res.status(202).json(view(startJob(a.s, a.question, a.history)));
});

router.get("/:code/jobs/:id", withOutlet, withAccountant, pollLimit, async (req: Request, res: Response) => {
  const job = ownJob(req);
  if (!job) return res.status(404).json(GONE);
  const since = Number(req.query.v);
  if (job.status === "working" && Number.isFinite(since) && since >= job.v) await nextChange(job, POLL_WAIT_MS, res);
  if (res.writableEnded || res.destroyed) return; // the screen went away meanwhile
  res.json(view(job));
});

router.delete("/:code/jobs/:id", withOutlet, withAccountant, (req: Request, res: Response) => {
  const job = ownJob(req);
  if (!job) return res.status(404).json(GONE);
  stopJob(job, "Stopped.");
  res.json(view(job));
});

// Older one-request form: same job, answered when it is done.
router.post("/:code/ask", withOutlet, withAccountant, askLimit, async (req: Request, res: Response) => {
  const a = admit(req, res);
  if (!a) return;
  const job = startJob(a.s, a.question, a.history);
  let gone = false;
  res.on("close", () => {
    if (res.writableEnded) return;
    gone = true;
    stopJob(job, "Stopped: the connection was closed."); // nobody is waiting for it any more
  });
  while (job.status === "working" && !gone) await nextChange(job, 30_000, res);
  if (gone) return;
  if (job.status === "done") return res.json({ answer: job.answer, sources: job.sources, model: job.model });
  res.status(job.code || 500).json({ error: job.error });
});

export default router;
