// ─────────────────────────────────────────────────────────────────────────────
// salesSignal.test.ts — "sales:updated" goes to the outlet and its organization
// once per burst, carries no figures, and the route middleware only fires after
// a successful write.
// ─────────────────────────────────────────────────────────────────────────────

import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const sent = vi.hoisted(() => ({ emits: [] as Array<{ rooms: string[]; event: string; payload: any }> }));

vi.mock("../socket", () => ({
  getIo: () => {
    const chain = (rooms: string[]): any => ({
      to: (room: string) => chain([...rooms, room]),
      emit: (event: string, payload: any) => { sent.emits.push({ rooms, event, payload }); },
    });
    return { to: (room: string) => chain([room]) };
  },
}));
vi.mock("./tenantContext", () => ({
  resolveTenantContext: async (id: string) => (id === "lonely" ? { organizationId: undefined } : { organizationId: "org1" }),
}));

import { joinOrgRoomIfAllowed, notifySalesChanged, signalSalesOnSuccess, _resetSalesSignal } from "./salesSignal";

const settle = () => new Promise((r) => setTimeout(r, 400)); // past the 300 ms debounce

beforeEach(() => { sent.emits = []; _resetSalesSignal(); });

describe("notifySalesChanged", () => {
  it("tells the outlet and its organization, once per burst, with no figures", async () => {
    notifySalesChanged("r1");
    notifySalesChanged("r1");
    notifySalesChanged("r1");
    await settle();
    expect(sent.emits).toHaveLength(1);
    expect(sent.emits[0].rooms).toEqual(["r1", "org:org1"]);
    expect(sent.emits[0].event).toBe("sales:updated");
    expect(Object.keys(sent.emits[0].payload).sort()).toEqual(["at", "restaurantId"]);
    expect(sent.emits[0].payload.restaurantId).toBe("r1");
  });

  it("signals each outlet separately and skips a missing id", async () => {
    notifySalesChanged("r1");
    notifySalesChanged("r2");
    notifySalesChanged(null);
    notifySalesChanged(undefined);
    await settle();
    expect(sent.emits.map((e) => e.payload.restaurantId).sort()).toEqual(["r1", "r2"]);
  });

  it("still tells the outlet when it has no organization", async () => {
    notifySalesChanged("lonely");
    await settle();
    expect(sent.emits[0].rooms).toEqual(["lonely"]);
  });
});

describe("joinOrgRoomIfAllowed", () => {
  const joined = async (decoded: any) => {
    const rooms: string[] = [];
    await joinOrgRoomIfAllowed({ join: (r: string) => { rooms.push(r); } }, decoded, "r1");
    return rooms;
  };

  it("owners, admins and managers join their organization's room", async () => {
    expect(await joined({ role: "OWNER", organizationId: "orgT" })).toEqual(["org:orgT"]); // from the token
    expect(await joined({ role: "ADMIN" })).toEqual(["org:org1"]); // else from the outlet
    expect(await joined({ role: "manager" })).toEqual(["org:org1"]);
  });

  it("cashiers, captains and kitchen screens do not", async () => {
    for (const role of ["CASHIER", "CAPTAIN", "KITCHEN", "WORKER", undefined]) {
      expect(await joined({ role, organizationId: "orgT" })).toEqual([]);
    }
  });
});

describe("signalSalesOnSuccess", () => {
  const app = express();
  app.use((req: any, _res, next) => { req.user = { restaurantId: "home", activeRestaurantId: "r7" }; next(); });
  app.use(signalSalesOnSuccess);
  app.post("/ok", (_req, res) => { res.json({ ok: true }); });
  app.post("/bad", (_req, res) => { res.status(400).json({ error: "no" }); });
  app.get("/read", (_req, res) => { res.json({ ok: true }); });
  app.post("/:id/print", (_req, res) => { res.json({ ok: true }); });

  it("fires after a successful write, for the outlet in use", async () => {
    await request(app).post("/ok");
    await settle();
    expect(sent.emits.map((e) => e.payload.restaurantId)).toEqual(["r7"]);
  });

  it("stays quiet for reads, failures and reprints", async () => {
    await request(app).get("/read");
    await request(app).post("/bad");
    await request(app).post("/x1/print");
    await settle();
    expect(sent.emits).toHaveLength(0);
  });
});
