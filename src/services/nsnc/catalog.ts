// ─────────────────────────────────────────────────────────────────────────────
// NSNC catalog — the tables the NSNC assistant may READ, and how each one is
// scoped to the asking business. Nothing outside this list is reachable, and
// sensitive columns (passwords, hashes, tokens, keys, contact details) are never
// exposed even inside an allowed table.
// ─────────────────────────────────────────────────────────────────────────────

import { Prisma } from "@prisma/client";

/** How a table is tied to an outlet: a column on the row, or a column on a parent row. */
export type Scope = { field: string } | { via: string; field: string };

export interface TableDef {
  model: string;          // Prisma model name
  scope: Scope;
  about: string;          // meaning of the data, for the assistant
  dateField?: string;     // main date column (for coverage)
}

export const TABLES: Record<string, TableDef> = {
  bills: {
    model: "Transaction", scope: { field: "restaurantId" }, dateField: "paidAt",
    about: "POS bills (payments). A real sale = status COMPLETED. Filter dates on paidAt (txnDate has mixed formats). grandTotal = bill total incl. GST; amount = amount collected; subtotal = before tax; discountAmount; cashAmount/cardAmount/upiAmount/otherAmount = payment split; method CASH|CARD|UPI|MIXED|OTHER|PENDING; tipAmount; platform DINE_IN|BAR_MENU; sectionId → sections; tableNumber.",
  },
  orders: {
    model: "Order", scope: { field: "restaurantId" }, dateField: "createdAt",
    about: "Table orders. status PAID = billed, CANCELLED = cancelled; isDeleted true = deleted (exclude). totalAmount; createdAt = opened; paidAt = billed.",
  },
  order_items: {
    model: "OrderItem", scope: { via: "order", field: "restaurantId" },
    about: "Item lines of orders: name, quantity, price (= unit price), menuType FOOD|LIQUOR, menuItemId → menu_items. Sold lines = removedFromBill false AND order.status PAID AND order.isDeleted false; filter dates on order.paidAt. cancelledQuantity = qty cancelled after KOT (kitchen waste / cancellations).",
  },
  menu_items: {
    model: "MenuItem", scope: { field: "restaurantId" },
    about: "Menu: name, basePrice, isAvailable, isDeleted (true = removed from menu), isVeg, menuType FOOD|LIQUOR, categoryId → menu_categories.",
  },
  menu_categories: { model: "Category", scope: { field: "restaurantId" }, about: "Menu categories (name, isActive)." },
  recipes: {
    model: "MenuItemRecipe", scope: { field: "restaurantId" },
    about: "Recipes: quantity of kitchen ingredient ingredientId (→ kitchen_items) used for 1 unit of menuItemId (→ menu_items).",
  },
  kots: { model: "Kot", scope: { field: "restaurantId" }, dateField: "counterDate", about: "Kitchen order tickets: kotNumber, counterDate (YYYY-MM-DD), tableId, orderId." },
  staff: {
    model: "Employee", scope: { field: "restaurantId" },
    about: "Staff: name, role, designation, workerCategory, baseSalary (monthly ₹), isActive, joinDate.",
  },
  attendance: {
    model: "Attendance", scope: { field: "restaurantId" }, dateField: "date",
    about: "Staff attendance per day: employeeId → staff, date YYYY-MM-DD, status PRESENT|ABSENT|HALF_DAY.",
  },
  payroll: {
    model: "PayrollRecord", scope: { field: "restaurantId" }, dateField: "monthYear",
    about: "Monthly payroll per employee: monthYear YYYY-MM, baseSalary, absentDays, presentDays, otAmount, advanceAmount, netPayable, paidAmount, status PENDING|PARTIAL|PAID.",
  },
  expenses: {
    model: "Expenditure", scope: { field: "restaurantId" }, dateField: "expenditureDate",
    about: "Expenses paid out: expenditureDate YYYY-MM-DD, amount, status ACTIVE (valid) | UNVERIFIED (entered, not yet verified) | VOIDED (cancelled — always exclude); entryType EXPENSE|LIABILITY; paidToType STAFF|OTHER|MAINTENANCE; paidToName; category (free text); narration; paymentMethod; employeeId → staff; ledgerCategoryId → ledger_categories.",
  },
  ledger_categories: { model: "LedgerCategory", scope: { field: "restaurantId" }, about: "Account heads for expenses / purchases (name, entryType)." },
  other_outlet_sales: { model: "AdditionalOutletSale", scope: { field: "restaurantId" }, dateField: "saleDate", about: "Extra sales entered by hand: saleDate, category, outletName, revenue." },
  x_reports: {
    model: "XReport", scope: { field: "restaurantId" }, dateField: "reportDate",
    about: "Daily cash closing (X report): reportDate, totalSales, cash/card/upi/otherAmount, expenditureAmount, cashExpenditures, expectedCash, cashFromNotes (cash counted), tips.",
  },
  balance_sheets: {
    model: "DailyBalanceSheet", scope: { field: "restaurantId" }, dateField: "reportDate",
    about: "Daily balance sheet: reportDate, openingBalance, wing sales (…Computed, …Override — the override wins when set), swiggySale, zomatoSale, cash/card/upi/otherCollected, totalExpenditures, cashExpenditures, liquorConsumption, closingBalance, status DRAFT|SUBMITTED.",
  },
  bank_collections: { model: "BankCollection", scope: { via: "dailyBalanceSheet", field: "restaurantId" }, about: "Bank deposits listed on a balance sheet (bankName, amount)." },
  kitchen_items: {
    model: "KitchenInventoryItem", scope: { field: "restaurantId" },
    about: "Kitchen raw-material stock (POS kitchen inventory): name, unit, category, currentStock, reorderLevel, price (= cost per unit), isActive.",
  },
  kitchen_moves: {
    model: "KitchenInventoryTransaction", scope: { field: "restaurantId" }, dateField: "transactionDate",
    about: "Kitchen stock movements: itemId → kitchen_items, type RECIPE_CONSUMPTION (auto-deducted by recipes when dishes sell; quantityChange negative) | PURCHASE; transactionDate.",
  },
  kitchen_daily: {
    model: "InventoryDailyEntry", scope: { field: "restaurantId" }, dateField: "entryDate",
    about: "Kitchen stock per item per day: entryDate, itemId → kitchen_items, openingStock, addedStock, consumedStock, closingStock.",
  },
  cogs: { model: "DailyCogsEntry", scope: { field: "restaurantId" }, dateField: "date", about: "Cost of goods consumed per kitchen item per day: consumedQty, unitCostAtConsumption, cogsAmount." },
  daily_purchases: {
    model: "DailyPurchaseEntry", scope: { field: "restaurantId" }, dateField: "date",
    about: "Kitchen purchases per item per day: date, itemName, quantity, unit, unitPrice, totalPrice, previousPrice, priceChange, vendorId → vendors, paymentStatus PENDING|DONE.",
  },
  vendors: { model: "Vendor", scope: { field: "restaurantId" }, about: "Suppliers: name, outstandingBalance (₹ we owe), writtenOffAmount, isActive." },
  vendor_ledger: { model: "VendorDailyEntry", scope: { field: "restaurantId" }, dateField: "date", about: "Vendor ledger per day: vendorId → vendors, openingBalance, purchases, payments, closingBalance." },
  purchase_orders: { model: "PurchaseOrder", scope: { field: "restaurantId" }, dateField: "orderDate", about: "Purchase orders: poNumber, vendorId, status, orderDate, totalAmount, amountPaid." },
  purchase_order_items: { model: "PurchaseOrderItem", scope: { via: "purchaseOrder", field: "restaurantId" }, about: "Lines of purchase orders: name, quantity, unit, unitCost, lineTotal." },
  liquor_items: {
    model: "BarInventoryItem", scope: { field: "restaurantId" },
    about: "Bar / liquor stock: name, brand, category, bottleSizeMl, currentStockMl, reorderLevelBottles, purchaseRate (per bottle), sellingPricePerMl, isActive.",
  },
  liquor_daily: {
    model: "BarDailyRecord", scope: { field: "restaurantId" }, dateField: "date",
    about: "Bar stock per item per day (ml): openingMl, purchasedMl, acSaleMl, nonAcSaleMl, wastageMl, adjustmentMl, systemClosingMl, physicalClosingMl, varianceMl (physical − system; negative = missing stock), acRevenue, nonAcRevenue, totalRevenue, consumptionCost, profit, profitPercent.",
  },
  liquor_moves: { model: "BarInventoryMovement", scope: { field: "restaurantId" }, dateField: "date", about: "Bar stock movements (ml): date, movementType, quantityMl, unitCost, source." },
  sections: { model: "Section", scope: { field: "restaurantId" }, about: "Dining sections / areas (name, venueId)." },
  venues: { model: "Venue", scope: { field: "restaurantId" }, about: "Venues (AC / non-AC / bar / parcel …): name, venueType." },
  store_items: { model: "StoreItem", scope: { field: "outletId" }, about: "Store portal items: name, unit. Prefer the store_stock tool for stock and consumption." },
  store_entries: {
    model: "StoreEntry", scope: { field: "outletId" }, dateField: "date",
    about: "Store portal ledger: itemId → store_items, type OPENING|PURCHASE|ISSUE|ADJUST|REVERSAL, date YYYY-MM-DD, qty signed (+ in, − out) in the item's unit, rate (₹ per unit), dept (kitchen that received an ISSUE), supplier, reverses (id of the entry a REVERSAL cancels). Prefer the store_stock tool.",
  },
};

// Lookups for id columns that have no Prisma relation (shown as names in results).
export const EXTRA_REFS: Record<string, Record<string, string>> = {
  StoreEntry: { itemId: "StoreItem" },
};

// Never exposed, whatever the table.
const SENSITIVE = /(password|hash|token|secret|apikey|api_key|otp|idempotency|fingerprint|phone|email|address|image|deviceid|lastrequestid|paymentreference)/i;
const NUMERIC = new Set(["Int", "Float", "Decimal", "BigInt"]);

export interface FieldMeta { name: string; type: string; isEnum: boolean; numeric: boolean; isDate: boolean }
export interface RelMeta { name: string; target: string; fromField?: string }
export interface ModelMeta { name: string; delegate: string; fields: Map<string, FieldMeta>; rels: Map<string, RelMeta>; hasName: boolean }

const ALLOWED_MODELS = new Set([...Object.values(TABLES).map((t) => t.model)]);
const metaCache = new Map<string, ModelMeta>();

export function modelMeta(model: string): ModelMeta {
  const hit = metaCache.get(model);
  if (hit) return hit;
  const m = Prisma.dmmf.datamodel.models.find((x) => x.name === model);
  if (!m) throw new Error(`Unknown model ${model}`);
  const fields = new Map<string, FieldMeta>();
  const rels = new Map<string, RelMeta>();
  for (const f of m.fields) {
    if (f.isList || SENSITIVE.test(f.name)) continue;
    if (f.kind === "scalar" || f.kind === "enum") {
      if (f.type === "Json" || f.type === "Bytes") continue;
      fields.set(f.name, { name: f.name, type: f.type, isEnum: f.kind === "enum", numeric: NUMERIC.has(f.type), isDate: f.type === "DateTime" });
    } else if (f.kind === "object" && ALLOWED_MODELS.has(f.type)) {
      const from = (f.relationFromFields || [])[0];
      rels.set(f.name, { name: f.name, target: f.type, fromField: from });
    }
  }
  const meta: ModelMeta = {
    name: model,
    delegate: model.charAt(0).toLowerCase() + model.slice(1),
    fields,
    rels,
    hasName: fields.has("name"),
  };
  metaCache.set(model, meta);
  return meta;
}

/** The table list given to the assistant: meaning + readable columns + joinable parents. */
export function catalogText(): string {
  const byModel = new Map(Object.entries(TABLES).map(([k, v]) => [v.model, k]));
  const lines: string[] = [];
  for (const [name, t] of Object.entries(TABLES)) {
    const meta = modelMeta(t.model);
    const cols = [...meta.fields.values()]
      .filter((f) => !["updatedAt", "restaurantId", "outletId"].includes(f.name))
      .map((f) => `${f.name}:${f.isEnum ? "text" : f.type === "DateTime" ? "datetime" : f.numeric ? "number" : f.type === "Boolean" ? "bool" : "text"}`)
      .join(", ");
    const joins = [...meta.rels.values()].filter((r) => byModel.has(r.target)).map((r) => `${r.name}.* → ${byModel.get(r.target)}`).join(", ");
    lines.push(`• ${name}: ${t.about}\n  columns: ${cols}${joins ? `\n  parent columns usable as "<parent>.<column>": ${joins}` : ""}`);
  }
  return lines.join("\n");
}
