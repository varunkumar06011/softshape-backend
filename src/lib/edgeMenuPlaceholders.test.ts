// edgeMenuPlaceholders.test.ts — hidden placeholders for menu items that a
// cashier PC bill names but the cloud doesn't have, and the late-bill rule.

import { describe, expect, it } from "vitest";
import {
  billLinesFromPayload,
  ensureBillMenuItemsExist,
  isLateBill,
  LATE_BILL_STOCK_CUTOFF_MS,
  placeholderCategoryId,
  PLACEHOLDER_CATEGORY_PREFIX,
} from "./edgeMenuPlaceholders";

function fakeTx(existingIds: string[], insertedElsewhere: string[] = []) {
  const calls: Array<{ model: string; op: string; args: any }> = [];
  const tx: any = {
    $queryRaw: async (q: any) => {
      calls.push({ model: "$raw", op: "queryRaw", args: q });
      return (q.values as string[]).filter((id) => existingIds.includes(id)).map((id) => ({ id }));
    },
  };
  for (const model of ["category", "menuItem", "auditLog"]) {
    tx[model] = { createMany: async (args: any) => { calls.push({ model, op: "createMany", args }); return { count: args.data.length }; } };
  }
  // RETURNING: rows another sync inserted first are skipped (ON CONFLICT DO NOTHING)
  tx.menuItem.createManyAndReturn = async (args: any) => {
    calls.push({ model: "menuItem", op: "createManyAndReturn", args });
    return args.data.filter((d: any) => !insertedElsewhere.includes(d.id)).map((d: any) => ({ id: d.id }));
  };
  return { tx, calls };
}

describe("billLinesFromPayload", () => {
  it("collects order items and KOT items, either naming style", () => {
    const lines = billLinesFromPayload(
      [{ menu_item_id: "a", name: "Biryani", price: 250, menu_type: "FOOD" }],
      [{ items: [{ menuItemId: "b", name: "Beer", price: "180", menuType: "LIQUOR" }] }],
    );
    expect(lines).toEqual([
      { menuItemId: "a", name: "Biryani", price: 250, menuType: "FOOD" },
      { menuItemId: "b", name: "Beer", price: "180", menuType: "LIQUOR" },
    ]);
  });

  it("copes with missing lists", () => {
    expect(billLinesFromPayload(undefined as any, undefined as any)).toEqual([]);
  });
});

describe("ensureBillMenuItemsExist", () => {
  it("does nothing when the bill has no items", async () => {
    const { tx, calls } = fakeTx([]);
    expect(await ensureBillMenuItemsExist(tx, "r1", [])).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("writes nothing when every item exists (in any outlet)", async () => {
    const { tx, calls } = fakeTx(["a", "b"]);
    const made = await ensureBillMenuItemsExist(tx, "r1", [{ menuItemId: "a" }, { menuItemId: "b" }, { menuItemId: "a" }]);
    expect(made).toEqual([]);
    expect(calls.map((c) => c.op)).toEqual(["queryRaw"]);
    expect(calls[0].args.values).toEqual(["a", "b"]); // de-duplicated, one query
  });

  it("creates hidden placeholders only for the missing items", async () => {
    const { tx, calls } = fakeTx(["a"]);
    const made = await ensureBillMenuItemsExist(tx, "r1", [
      { menuItemId: "a", name: "Known", price: 10 },
      { menuItemId: "x", name: "  Mutton Mandi  ", price: "450.5", menuType: "FOOD" },
      { menuItemId: "y", name: "", price: "oops", menuType: "LIQUOR" },
      { menuItemId: "x", name: "dup", price: 1 },
    ]);
    expect(made).toEqual([{ id: "x", name: "Mutton Mandi" }, { id: "y", name: "Unknown item" }]);

    const cat = calls.find((c) => c.model === "category")!;
    expect(cat.args.skipDuplicates).toBe(true);
    expect(cat.args.data[0]).toMatchObject({ id: placeholderCategoryId("r1"), restaurantId: "r1", isActive: false });
    expect(placeholderCategoryId("r1").startsWith(PLACEHOLDER_CATEGORY_PREFIX)).toBe(true);

    const items = calls.find((c) => c.model === "menuItem")!;
    expect(items.args.skipDuplicates).toBe(true);
    expect(items.args.data).toHaveLength(2);
    expect(items.op).toBe("createManyAndReturn");
    expect(items.args.data[0]).toMatchObject({
      id: "x", name: "Mutton Mandi", basePrice: 450.5, menuType: "FOOD", gstEnabled: true,
      categoryId: placeholderCategoryId("r1"), restaurantId: "r1",
      isAvailable: false, isDeleted: true,
    });
    // left at its default (true) so the item shows normally once the PC uploads the real one
    expect(items.args.data[0]).not.toHaveProperty("showInMenu");
    expect(items.args.data[0].updatedAt.getTime()).toBe(0);
    expect(items.args.data[1]).toMatchObject({ id: "y", basePrice: 0, menuType: "LIQUOR", gstEnabled: false });

    const audit = calls.find((c) => c.model === "auditLog")!;
    expect(audit.args.data.map((a: any) => [a.action, a.entityId])).toEqual([
      ["MENU_ITEM_PLACEHOLDER_CREATED", "x"],
      ["MENU_ITEM_PLACEHOLDER_CREATED", "y"],
    ]);
  });

  it("logs and returns only what it inserted when another sync got there first", async () => {
    const { tx, calls } = fakeTx([], ["x"]);
    const made = await ensureBillMenuItemsExist(tx, "r1", [{ menuItemId: "x", name: "A" }, { menuItemId: "y", name: "B" }]);
    expect(made).toEqual([{ id: "y", name: "B" }]);
    expect(calls.find((c) => c.model === "auditLog")!.args.data.map((a: any) => a.entityId)).toEqual(["y"]);
  });

  it("writes no audit entry when another sync inserted all of them", async () => {
    const { tx, calls } = fakeTx([], ["x"]);
    expect(await ensureBillMenuItemsExist(tx, "r1", [{ menuItemId: "x", name: "A" }])).toEqual([]);
    expect(calls.some((c) => c.model === "auditLog")).toBe(false);
  });
});

describe("isLateBill", () => {
  const now = Date.UTC(2026, 11, 11, 9, 0, 0);
  it("is late only past the cutoff", () => {
    expect(isLateBill(new Date(now - LATE_BILL_STOCK_CUTOFF_MS - 1000), now)).toBe(true);
    expect(isLateBill(new Date(now - LATE_BILL_STOCK_CUTOFF_MS + 1000), now)).toBe(false);
    expect(isLateBill(new Date(now - 60_000), now)).toBe(false);
  });
  it("is never late without a valid time", () => {
    expect(isLateBill(null, now)).toBe(false);
    expect(isLateBill(new Date("nope"), now)).toBe(false);
  });
});
