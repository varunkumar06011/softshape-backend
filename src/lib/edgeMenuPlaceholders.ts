// ─────────────────────────────────────────────────────────────────────────────
// Edge bills that name menu items the cloud does not have.
//
// A cashier PC can hold menu items that never reached the cloud (added on the
// PC, upload lost). OrderItem.menuItemId and KotItem.menuItemId are foreign
// keys, so before this every bill containing such an item was rejected
// whole — forever, because the PC keeps retrying the same payload. Real case:
// Vgrand Family Restaurant, ~750 bills stuck on the PC from 8 Nov 2026.
//
// Instead, sync-order now saves a hidden placeholder for each unknown item,
// built from the name/price printed on the bill, so the bill is recorded.
// Placeholders:
//   • live in one inactive category per outlet, and are isDeleted/unavailable,
//     so no menu (Admin, POS, captain, QR, bar) lists them; sales reports
//     still count them (by the bill's item name; Food unless LIQUOR);
//   • are never sent to cashier PCs (/api/edge/config and /api/edge/changes
//     exclude them, and updatedAt = epoch keeps them out of "changed since"),
//     so the PC's real item is never overwritten;
//   • are replaced by the real item if the PC uploads it later (its updatedAt
//     is newer than epoch, so the upload's conflict check lets it through).
//     showInMenu keeps its default (true) so the replaced item shows normally;
//     isDeleted/isAvailable already hide the placeholder everywhere.
// Each placeholder is recorded in AuditLog (MENU_ITEM_PLACEHOLDER_CREATED).
// ─────────────────────────────────────────────────────────────────────────────

import { Prisma } from "@prisma/client";

export const PLACEHOLDER_CATEGORY_PREFIX = "edge-placeholder-cat-";
export const PLACEHOLDER_CATEGORY_NAME = "Items billed on cashier PC (not in cloud menu)";
const PLACEHOLDER_DESCRIPTION =
  "Placeholder: this item was on a cashier PC bill but missing from the cloud menu. Created so the bill could be saved.";

export function placeholderCategoryId(restaurantId: string): string {
  return `${PLACEHOLDER_CATEGORY_PREFIX}${restaurantId}`;
}

/** Prisma where-fragment: menu items that are not placeholders. */
export const NOT_PLACEHOLDER_MENU_ITEM = { NOT: { categoryId: { startsWith: PLACEHOLDER_CATEGORY_PREFIX } } };
/** Prisma where-fragment: categories that are not the placeholder category. */
export const NOT_PLACEHOLDER_CATEGORY = { NOT: { id: { startsWith: PLACEHOLDER_CATEGORY_PREFIX } } };

export interface BillLine {
  menuItemId?: string | null;
  name?: string | null;
  price?: unknown;
  menuType?: string | null;
}

/** Order items and KOT items of an edge sync-order payload, as bill lines. */
export function billLinesFromPayload(items: any[], kots: any[]): BillLine[] {
  const toLine = (i: any): BillLine => ({
    menuItemId: i?.menu_item_id || i?.menuItemId || null,
    name: i?.name ?? null,
    price: i?.price,
    menuType: i?.menu_type || i?.menuType || null,
  });
  const lines = (items || []).map(toLine);
  for (const kot of kots || []) {
    for (const ki of kot?.items || []) lines.push(toLine(ki));
  }
  return lines;
}

function cleanName(name: unknown): string {
  const s = typeof name === "string" ? name.trim() : "";
  return (s || "Unknown item").slice(0, 200);
}

function cleanPrice(price: unknown): number {
  const n = Number(price);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : 0;
}

/**
 * Makes sure every menu item a bill refers to exists, creating hidden
 * placeholders for the ones that don't. Must run inside the sync transaction,
 * before order items / KOT items are written. Uses INSERT … ON CONFLICT DO
 * NOTHING (skipDuplicates), so a concurrent sync creating the same id can't
 * abort the transaction. Returns (and records in AuditLog) only the
 * placeholders this call actually inserted.
 */
export async function ensureBillMenuItemsExist(
  tx: any,
  restaurantId: string,
  lines: BillLine[],
): Promise<Array<{ id: string; name: string }>> {
  const byId = new Map<string, BillLine>();
  for (const l of lines) {
    if (l.menuItemId && typeof l.menuItemId === "string" && !byId.has(l.menuItemId)) byId.set(l.menuItemId, l);
  }
  if (byId.size === 0) return [];

  // The foreign key is global (any outlet), so check globally — a raw query is
  // not narrowed to the active outlet the way model queries are.
  const ids = [...byId.keys()];
  const found: Array<{ id: string }> = await tx.$queryRaw(
    Prisma.sql`SELECT "id" FROM "MenuItem" WHERE "id" IN (${Prisma.join(ids)})`,
  );
  const existing = new Set(found.map((r) => r.id));
  const missing = ids.filter((id) => !existing.has(id));
  if (missing.length === 0) return [];

  const categoryId = placeholderCategoryId(restaurantId);
  const category: Prisma.CategoryCreateManyInput = {
    id: categoryId, name: PLACEHOLDER_CATEGORY_NAME, restaurantId, isActive: false, sortOrder: 9999,
  };
  await tx.category.createMany({ data: [category], skipDuplicates: true });

  const now = new Date();
  const created = missing.map((id): Prisma.MenuItemCreateManyInput & { name: string; basePrice: number; menuType: "FOOD" | "LIQUOR" } => {
    const line = byId.get(id)!;
    return {
      id,
      name: cleanName(line.name),
      description: PLACEHOLDER_DESCRIPTION,
      categoryId,
      restaurantId,
      basePrice: cleanPrice(line.price),
      menuType: line.menuType === "LIQUOR" ? "LIQUOR" : "FOOD",
      gstEnabled: line.menuType !== "LIQUOR",
      isAvailable: false,
      isDeleted: true,
      deletedAt: now,
      createdAt: now,
      // Epoch: never "changed since" for edge pulls, and older than any real
      // upload of this item so the upload's conflict check lets it replace us.
      updatedAt: new Date(0),
    };
  });
  // RETURNING gives only the rows inserted here: a concurrent sync that
  // inserted the same id first is skipped, so it is not logged twice.
  const insertedRows: Array<{ id: string }> = await tx.menuItem.createManyAndReturn({
    data: created, skipDuplicates: true, select: { id: true },
  });
  const insertedIds = new Set(insertedRows.map((r) => r.id));
  const inserted = created.filter((m) => insertedIds.has(m.id as string));
  if (inserted.length === 0) return [];

  const audit: Prisma.AuditLogCreateManyInput[] = inserted.map((m) => ({
    restaurantId,
    action: "MENU_ITEM_PLACEHOLDER_CREATED",
    entityType: "MenuItem",
    entityId: m.id,
    metadata: { name: m.name, price: m.basePrice, menuType: m.menuType, source: "edge sync-order" },
  }));
  await tx.auditLog.createMany({ data: audit });

  return inserted.map((m) => ({ id: m.id as string, name: m.name }));
}

// ─── Late bills and stock ────────────────────────────────────────────────────
// A bill that first reaches the cloud long after it was settled (here: the
// month-long backlog above) must not take stock out now: today's stock would
// drop by a month of sales at once. Such bills are saved with both
// stock-deducted flags set (so neither the sync's deduction nor the 5-minute
// retry job touches them) and recorded in AuditLog (LATE_BILL_STOCK_SKIPPED).

export const LATE_BILL_STOCK_CUTOFF_MS = 48 * 60 * 60 * 1000;

export function isLateBill(settledAt: Date | null | undefined, now: number = Date.now()): boolean {
  if (!settledAt || Number.isNaN(settledAt.getTime())) return false;
  return now - settledAt.getTime() > LATE_BILL_STOCK_CUTOFF_MS;
}
