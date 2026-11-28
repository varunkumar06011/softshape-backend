// ─────────────────────────────────────────────────────────────────────────────
// salesSignal.ts — tells admin screens, at once, that an outlet's sales changed
// ─────────────────────────────────────────────────────────────────────────────
// Emits "sales:updated" { restaurantId, at } after a bill, refund, walk-in sale
// or expense is saved. It goes to the outlet's room and to the organization's
// room ("org:<organizationId>"), which owner/admin/manager sockets join, so an
// "All outlets" dashboard hears every outlet. The payload carries no figures:
// the screen refetches its own (permission-checked) reports.
//
// Calls for the same outlet within DEBOUNCE_MS become one signal, so a burst
// of bills (one edge sync cycle) causes one refresh. Never throws.
// ─────────────────────────────────────────────────────────────────────────────

import type { NextFunction, Request, Response } from "express";
import { getIo } from "../socket";
import { resolveTenantContext } from "./tenantContext";
import logger from "./logger";

export const SALES_UPDATED = "sales:updated";
const DEBOUNCE_MS = 300;

/** Roles whose sockets also join their organization's room. */
export const ORG_ROOM_ROLES = new Set(["OWNER", "ADMIN", "MANAGER"]);
export const orgRoom = (organizationId: string) => `org:${organizationId}`;

/**
 * Socket "join" helper: an owner/admin/manager socket also joins its
 * organization's room. `decoded` is the verified token and `outletId` the
 * outlet room it was just allowed into; the organization comes from the token,
 * or else from that outlet. Never throws.
 */
export async function joinOrgRoomIfAllowed(
  socket: { join(room: string): unknown },
  decoded: { role?: unknown; organizationId?: unknown } | null | undefined,
  outletId: string,
): Promise<void> {
  if (!ORG_ROOM_ROLES.has(String(decoded?.role || "").toUpperCase())) return;
  try {
    const fromToken = typeof decoded?.organizationId === "string" ? decoded.organizationId : "";
    const organizationId = fromToken || (await resolveTenantContext(outletId)).organizationId;
    if (organizationId) socket.join(orgRoom(organizationId));
  } catch { /* outlet lookup failed — the outlet room still works */ }
}

const pending = new Map<string, ReturnType<typeof setTimeout>>();

export function notifySalesChanged(restaurantId: string | null | undefined): void {
  if (!restaurantId || pending.has(restaurantId)) return;
  pending.set(restaurantId, setTimeout(() => {
    pending.delete(restaurantId);
    void emitSalesUpdated(restaurantId);
  }, DEBOUNCE_MS));
}

async function emitSalesUpdated(restaurantId: string): Promise<void> {
  try {
    const io = getIo();
    const organizationId = await resolveTenantContext(restaurantId)
      .then((ctx) => ctx.organizationId)
      .catch(() => undefined);
    const target = organizationId ? io.to(restaurantId).to(orgRoom(organizationId)) : io.to(restaurantId);
    target.emit(SALES_UPDATED, { restaurantId, at: Date.now() });
  } catch (err: any) {
    logger.debug(`[SalesSignal] skipped for ${restaurantId}: ${err?.message || err}`);
  }
}

// Write routes that never change sales or expenses (e.g. reprinting a voucher).
const QUIET_PATHS = [/\/print$/, /^\/trigger-edge-reconcile$/];

/** Middleware: after a successful write (non-GET, 2xx), signal the signed-in outlet. */
export function signalSalesOnSuccess(req: Request, res: Response, next: NextFunction): void {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS" || QUIET_PATHS.some((re) => re.test(req.path))) {
    next();
    return;
  }
  res.on("finish", () => {
    if (res.statusCode < 200 || res.statusCode >= 300) return;
    const user = (req as any).user;
    notifySalesChanged(user?.activeRestaurantId ?? user?.restaurantId);
  });
  next();
}

/** For tests. */
export function _resetSalesSignal(): void {
  for (const t of pending.values()) clearTimeout(t);
  pending.clear();
}
