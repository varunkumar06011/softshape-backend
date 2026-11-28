// ─────────────────────────────────────────────────────────────────────────────
// agent.test.ts — NSNC agent loop with Gemini (fetch) and the data tools faked:
// reads of one round run together (at most 3 at a time) and keep their order,
// progress is reported, a stop ends a running Gemini call at once, and the time
// limit helpers behave. No network, no database.
// ─────────────────────────────────────────────────────────────────────────────

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const t = vi.hoisted(() => ({ ran: [] as string[], running: 0, maxRunning: 0 }));

vi.mock("../../lib/logger", () => ({ default: { info: () => {}, warn: () => {}, error: () => {} } }));
vi.mock("./tools", () => {
  class ToolError extends Error {}
  return {
    ToolError,
    TOOL_DECLARATIONS: [],
    TOOL_LABEL: { sales_summary: "POS sales", store_stock: "Store portal", t1_reports: "T1 daily reports", item_sales: "Item-wise sales" },
    runTool: async (name: string, args: any) => {
      t.ran.push(name);
      t.running++;
      t.maxRunning = Math.max(t.maxRunning, t.running);
      try {
        await new Promise((r) => setTimeout(r, 30));
        return { tool: name, args };
      } finally {
        t.running--;
      }
    },
  };
});

import { askNsnc, mapLimit, NsncError, withDeadline } from "./agent";
import { ToolError } from "./tools";

const ctx = { outlets: [{ id: "o1", name: "V Grand", code: "VGR" }], homeOutletId: "o1", today: "2026-11-28" };
const reply = (parts: any[]) => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { role: "model", parts } }] }) });
const realFetch = globalThis.fetch;

beforeEach(() => {
  process.env.GEMINI_API_KEY = "test-key";
  t.ran = []; t.running = 0; t.maxRunning = 0;
});
afterEach(() => { globalThis.fetch = realFetch; });

describe("NSNC agent", () => {
  it("reads a round's data together, in order, and reports progress", async () => {
    const bodies: any[] = [];
    const urls: string[] = [];
    globalThis.fetch = vi.fn(async (url: any, init: any) => {
      urls.push(String(url));
      bodies.push(JSON.parse(init.body));
      if (bodies.length === 1) {
        return reply(["sales_summary", "store_stock", "t1_reports", "item_sales"].map((name, i) => ({ functionCall: { name, id: `c${i}`, args: { from: "2026-11-01" } } })));
      }
      return reply([{ text: "Sales were **₹1,000**." }]);
    }) as any;

    const stages: string[] = [];
    const r = await askNsnc(ctx, "sales this month?", [], { onStage: (s) => stages.push(s) });

    expect(r.answer).toBe("Sales were **₹1,000**.");
    expect(t.maxRunning).toBeGreaterThan(1); // together…
    expect(t.maxRunning).toBeLessThanOrEqual(3); // …but never more than 3 at once
    expect(r.sources.map((s) => s.tool)).toEqual(["sales_summary", "store_stock", "t1_reports", "item_sales"]);
    const back = bodies[1].contents.at(-1).parts.map((p: any) => [p.functionResponse.name, p.functionResponse.id]);
    expect(back).toEqual([["sales_summary", "c0"], ["store_stock", "c1"], ["t1_reports", "c2"], ["item_sales", "c3"]]);
    expect(stages[0]).toBe("Understanding your question");
    expect(stages).toContain("Reading POS sales, Store portal, T1 daily reports, Item-wise sales");
    expect(urls.every((u) => !u.includes("test-key"))).toBe(true); // key only in the header
  });

  it("stops a running Gemini call at once when asked to", async () => {
    const fetchMock = vi.fn((_url: any, init: any) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }));
    globalThis.fetch = fetchMock as any;
    const ctl = new AbortController();
    const p = askNsnc(ctx, "how can I increase sales?", [], { signal: ctl.signal });
    setTimeout(() => ctl.abort(new NsncError(409, "Stopped because you asked a new question.")), 20);
    const started = Date.now();
    await expect(p).rejects.toMatchObject({ status: 409, message: "Stopped because you asked a new question." });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(1); // no fallback model call after a stop
  });

  it("does not start when already stopped", async () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as any;
    const ctl = new AbortController();
    ctl.abort();
    await expect(askNsnc(ctx, "eggs?", [], { signal: ctl.signal })).rejects.toMatchObject({ status: 409 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("time limit helpers", () => {
  it("withDeadline gives up at the deadline with a tool error", async () => {
    const never = new Promise(() => {});
    await expect(withDeadline(never, Date.now() + 30)).rejects.toBeInstanceOf(ToolError);
    await expect(withDeadline(Promise.resolve(7), Date.now() + 1_000)).resolves.toBe(7);
  });

  it("withDeadline stops waiting when the signal aborts", async () => {
    const ctl = new AbortController();
    const p = withDeadline(new Promise(() => {}), Date.now() + 60_000, ctl.signal);
    ctl.abort(new NsncError(409, "Stopped."));
    await expect(p).rejects.toMatchObject({ status: 409, message: "Stopped." });
  });

  it("mapLimit keeps order and the limit", async () => {
    let running = 0;
    let peak = 0;
    const out = await mapLimit([5, 1, 4, 2, 3], 2, async (n) => {
      running++; peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, n * 5));
      running--;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30]);
    expect(peak).toBe(2);
  });
});
