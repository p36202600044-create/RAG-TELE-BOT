import knowledgeBase from "../data/knowledge_base_compact.json";
import {
  Env,
  ProductOrder,
  StockItem,
  StockMap,
  StockMutation,
  StockSummary,
} from "./types";

interface CompactKB {
  stock: StockMap;
  products: unknown[];
}

const kb = knowledgeBase as unknown as CompactKB;

/**
 * Original stock snapshot from the PDF/JSON import. Used as the seed for the
 * D1 stock table and as a graceful fallback when D1 is not configured.
 */
export const seedStock: StockMap = kb.stock;

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS stock_items (
    model TEXT PRIMARY KEY,
    senin_stock INTEGER NOT NULL DEFAULT 0,
    total_stock INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'Stok Banyak / Ready',
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS stock_mutations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    model TEXT NOT NULL,
    delta INTEGER NOT NULL,
    previous_stock INTEGER NOT NULL,
    new_stock INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    actor TEXT NOT NULL DEFAULT 'admin',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_stock_mutations_model ON stock_mutations (model)`,
  `CREATE INDEX IF NOT EXISTS idx_stock_mutations_created ON stock_mutations (created_at)`,
  `CREATE TABLE IF NOT EXISTS product_orders (
    id TEXT PRIMARY KEY,
    channel TEXT NOT NULL DEFAULT 'web',
    chat_id TEXT NOT NULL DEFAULT '',
    actor TEXT NOT NULL DEFAULT 'pelanggan',
    product_id TEXT NOT NULL DEFAULT '',
    product_sku TEXT NOT NULL DEFAULT '',
    product_motif TEXT NOT NULL DEFAULT '',
    product_cover TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    quantity INTEGER NOT NULL DEFAULT 1,
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    previous_stock INTEGER,
    new_stock INTEGER,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    confirmed_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_product_orders_status ON product_orders (status)`,
  `CREATE INDEX IF NOT EXISTS idx_product_orders_created ON product_orders (created_at)`,
];

// Columns added after product_orders shipped; ALTER fails harmlessly once they exist.
const ORDER_CONTACT_COLUMNS = ["customer_name", "contact", "address"];

let schemaReady = false;

/**
 * Derive the display status from the number of available units.
 * Thresholds mirror the labels used in the original warehouse PDF.
 */
export function statusForStock(total: number): string {
  if (total <= 0) return "Habis";
  if (total <= 5) return "Stok Sangat Terbatas (Hampir Habis)";
  if (total <= 15) return "Stok Terbatas";
  if (total <= 30) return "Stok Sedang";
  return "Stok Banyak / Ready";
}

export function isLowStock(total: number): boolean {
  return total <= 15;
}

function cloneSeedStock(): StockMap {
  const map: StockMap = {};
  for (const [model, item] of Object.entries(seedStock)) {
    map[model] = { ...item, change: item.total_stock - item.senin_stock };
  }
  return map;
}

/**
 * Create the D1 tables and seed the initial 35 iPhone models if the table is
 * empty. Safe to call on every request: DDL is idempotent and seeding uses
 * INSERT OR IGNORE.
 */
export async function ensureStockDb(env: Env): Promise<boolean> {
  if (!env.DB) return false;
  if (schemaReady) return true;

  try {
    for (const sql of SCHEMA_STATEMENTS) {
      await env.DB.prepare(sql).run();
    }
    for (const col of ORDER_CONTACT_COLUMNS) {
      await env.DB.prepare(
        `ALTER TABLE product_orders ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`
      ).run().catch(() => {});
    }

    const countRow = await env.DB
      .prepare("SELECT COUNT(*) AS count FROM stock_items")
      .first<{ count: number }>();

    if (!countRow || Number(countRow.count) === 0) {
      const now = new Date().toISOString();
      const statements = Object.values(seedStock).map((item) =>
        env.DB!.prepare(
          `INSERT OR IGNORE INTO stock_items
             (model, senin_stock, total_stock, status, updated_at)
           VALUES (?, ?, ?, ?, ?)`
        ).bind(
          item.model,
          item.senin_stock,
          item.total_stock,
          item.status || statusForStock(item.total_stock),
          now
        )
      );
      if (statements.length > 0) {
        await env.DB.batch(statements);
      }
    }

    schemaReady = true;
    return true;
  } catch (err) {
    console.error("Failed to initialise stock database:", err);
    return false;
  }
}

function rowToStockItem(row: any): StockItem {
  const total = Number(row.total_stock) || 0;
  const initial = Number(row.senin_stock) || 0;
  return {
    model: String(row.model),
    senin_stock: initial,
    change: total - initial,
    total_stock: total,
    status: String(row.status || statusForStock(total)),
    updated_at: row.updated_at ? String(row.updated_at) : undefined,
  };
}

/**
 * Read the current stock map. Falls back to the bundled snapshot if D1 is not
 * bound (for example on a fresh clone before `wrangler d1 create`).
 */
export async function getStockMap(env: Env): Promise<StockMap> {
  if (!(await ensureStockDb(env))) return cloneSeedStock();

  try {
    const result = await env.DB!.prepare(
      `SELECT model, senin_stock, total_stock, status, updated_at
         FROM stock_items
        ORDER BY total_stock ASC, model ASC`
    ).all<any>();

    const rows = result.results || [];
    if (rows.length === 0) return cloneSeedStock();

    const map: StockMap = {};
    for (const row of rows) {
      const item = rowToStockItem(row);
      map[item.model] = item;
    }
    return map;
  } catch (err) {
    console.error("Failed to read stock from D1, using bundled snapshot:", err);
    return cloneSeedStock();
  }
}

export async function listStock(env: Env): Promise<StockItem[]> {
  const map = await getStockMap(env);
  return Object.values(map).sort((a, b) => {
    if (a.total_stock !== b.total_stock) return a.total_stock - b.total_stock;
    return a.model.localeCompare(b.model);
  });
}

export function summariseStock(items: StockItem[]): StockSummary {
  let totalUnits = 0;
  let lowModels = 0;
  let outModels = 0;
  let readyModels = 0;
  let lastUpdated: string | null = null;

  for (const item of items) {
    totalUnits += item.total_stock;
    if (item.total_stock <= 0) outModels++;
    else if (isLowStock(item.total_stock)) lowModels++;
    else readyModels++;

    if (item.updated_at && (!lastUpdated || item.updated_at > lastUpdated)) {
      lastUpdated = item.updated_at;
    }
  }

  return {
    totalModels: items.length,
    totalUnits,
    readyModels,
    lowModels,
    outModels,
    lastUpdated,
  };
}

export async function getStockSummary(env: Env): Promise<StockSummary> {
  return summariseStock(await listStock(env));
}

export interface AdjustStockInput {
  delta?: number;
  setStock?: number;
  note?: string;
  actor?: string;
  preventNegative?: boolean;
}

/**
 * Apply a stock movement. Supports both relative (`delta`) and absolute
 * (`setStock`) updates. Every change is written to stock_mutations so the
 * dashboard can show an audit trail.
 */
export async function adjustStock(
  env: Env,
  model: string,
  input: AdjustStockInput
): Promise<{ item: StockItem; mutation: StockMutation | null } | null> {
  if (!(await ensureStockDb(env))) {
    throw new Error("Database stok (D1) belum dikonfigurasi.");
  }

  const currentRow = await env.DB!.prepare(
    `SELECT model, senin_stock, total_stock, status, updated_at
       FROM stock_items
      WHERE model = ?`
  ).bind(model).first<any>();

  if (!currentRow) return null;

  const current = rowToStockItem(currentRow);
  let nextStock: number;

  if (typeof input.setStock === "number" && Number.isFinite(input.setStock)) {
    nextStock = Math.max(0, Math.round(input.setStock));
  } else {
    const delta = Number(input.delta);
    if (!Number.isFinite(delta) || delta === 0) {
      throw new Error("Isi jumlah perubahan stok atau stok akhir.");
    }
    const roundedDelta = Math.round(delta);
    if (input.preventNegative && current.total_stock + roundedDelta < 0) {
      throw new Error(
        `Stok ${model} tidak mencukupi (tersisa ${current.total_stock} unit, diminta kurangi ${Math.abs(roundedDelta)} unit).`
      );
    }
    nextStock = Math.max(0, current.total_stock + roundedDelta);
  }

  if (nextStock === current.total_stock) {
    return { item: current, mutation: null };
  }

  const actualDelta = nextStock - current.total_stock;
  const status = statusForStock(nextStock);
  const now = new Date().toISOString();
  const note = (input.note || "").trim().slice(0, 240);
  const actor = (input.actor || "admin").trim().slice(0, 80) || "admin";

  if (input.preventNegative && actualDelta < 0) {
    const res = await env.DB!.prepare(
      `UPDATE stock_items
          SET total_stock = ?, status = ?, updated_at = ?
        WHERE model = ? AND total_stock >= ?`
    )
      .bind(nextStock, status, now, model, Math.abs(actualDelta))
      .run();

    if (!res.meta || Number(res.meta.changes || 0) === 0) {
      throw new Error(`Stok ${model} berubah atau tidak mencukupi. Silakan coba lagi.`);
    }

    await env.DB!.prepare(
      `INSERT INTO stock_mutations
         (model, delta, previous_stock, new_stock, note, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(model, actualDelta, current.total_stock, nextStock, note, actor, now)
      .run();
  } else {
    await env.DB!.batch([
      env.DB!.prepare(
        `UPDATE stock_items
            SET total_stock = ?, status = ?, updated_at = ?
          WHERE model = ?`
      ).bind(nextStock, status, now, model),
      env.DB!.prepare(
        `INSERT INTO stock_mutations
           (model, delta, previous_stock, new_stock, note, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).bind(model, actualDelta, current.total_stock, nextStock, note, actor, now),
    ]);
  }

  const updated: StockItem = {
    model,
    senin_stock: current.senin_stock,
    change: nextStock - current.senin_stock,
    total_stock: nextStock,
    status,
    updated_at: now,
  };

  return {
    item: updated,
    mutation: {
      id: 0,
      model,
      delta: actualDelta,
      previous_stock: current.total_stock,
      new_stock: nextStock,
      note,
      actor,
      created_at: now,
    },
  };
}

export async function addStockModel(
  env: Env,
  model: string,
  totalStock: number,
  actor: string
): Promise<{ item: StockItem } | { error: string }> {
  if (!(await ensureStockDb(env))) {
    throw new Error("Database stok (D1) belum dikonfigurasi.");
  }

  const cleanModel = model.trim().replace(/\s+/g, " ").slice(0, 80);
  if (cleanModel.length < 2) return { error: "Nama tipe minimal 2 karakter." };

  const exists = await env.DB!.prepare(
    "SELECT model FROM stock_items WHERE lower(model) = lower(?)"
  ).bind(cleanModel).first<any>();
  if (exists) return { error: "Tipe iPhone tersebut sudah ada." };

  const total = Math.max(0, Math.round(totalStock));
  const now = new Date().toISOString();
  const status = statusForStock(total);

  await env.DB!.prepare(
    `INSERT INTO stock_items
       (model, senin_stock, total_stock, status, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  ).bind(cleanModel, total, total, status, now).run();

  await env.DB!.prepare(
    `INSERT INTO stock_mutations
       (model, delta, previous_stock, new_stock, note, actor, created_at)
     VALUES (?, ?, 0, ?, ?, ?, ?)`
  ).bind(cleanModel, total, total, "Tipe baru ditambahkan", actor.slice(0, 80), now).run();

  return {
    item: {
      model: cleanModel,
      senin_stock: total,
      change: 0,
      total_stock: total,
      status,
      updated_at: now,
    },
  };
}

export async function getStockHistory(
  env: Env,
  model?: string,
  limit: number = 30
): Promise<StockMutation[]> {
  if (!(await ensureStockDb(env))) return [];

  const safeLimit = Math.min(200, Math.max(1, Math.round(limit)));
  try {
    const stmt = model
      ? env.DB!.prepare(
          `SELECT id, model, delta, previous_stock, new_stock, note, actor, created_at
             FROM stock_mutations
            WHERE model = ?
            ORDER BY id DESC
            LIMIT ?`
        ).bind(model, safeLimit)
      : env.DB!.prepare(
          `SELECT id, model, delta, previous_stock, new_stock, note, actor, created_at
             FROM stock_mutations
            ORDER BY id DESC
            LIMIT ?`
        ).bind(safeLimit);

    const result = await stmt.all<any>();
    return (result.results || []).map((row) => ({
      id: Number(row.id),
      model: String(row.model),
      delta: Number(row.delta),
      previous_stock: Number(row.previous_stock),
      new_stock: Number(row.new_stock),
      note: String(row.note || ""),
      actor: String(row.actor || "admin"),
      created_at: String(row.created_at),
    }));
  } catch (err) {
    console.error("Failed to read stock history:", err);
    return [];
  }
}

/**
 * Normalize a model string for reliable matching against D1 stock_items.
 */
function normalizeModelKey(text: string): string {
  return String(text || "")
    .toLowerCase()
    .replace(/\biphone(?=\d|x)/g, "iphone ")
    .replace(/\b(\d{1,2})\s*pm\b/g, "$1 pro max")
    .replace(/\bmagsafe\b/g, "magsf")
    .replace(/[\/\-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildModelAliases(model: string): string[] {
  const norm = normalizeModelKey(model);
  const aliases = new Set<string>([norm]);
  const withoutIphone = norm.replace(/^iphone\s+/, "").trim();
  if (withoutIphone) aliases.add(withoutIphone);

  // Support slash-combined canonical entries like "iPhone 12/12 Pro", "iPhone X / XS", "iPhone 16e / 17e"
  if (model.includes("/")) {
    const rawParts = model
      .replace(/^iphone\s*/i, "")
      .split("/")
      .map((part) => normalizeModelKey(part))
      .filter(Boolean);
    for (const part of rawParts) {
      aliases.add(part);
      aliases.add(`iphone ${part}`);
    }
  }

  return Array.from(aliases);
}

export type StockModelResolution =
  | { kind: "exact"; model: string }
  | { kind: "ambiguous"; candidates: string[] }
  | { kind: "none" };

/**
 * Resolve a user-provided model name (e.g. "15 pro max", "iphone 12", "xr", "16e")
 * to an exact canonical model key in stockMap.
 */
export function resolveStockModel(
  input: string,
  stockMap: StockMap
): StockModelResolution {
  const normInput = normalizeModelKey(input);
  if (!normInput) return { kind: "none" };

  const models = Object.keys(stockMap);
  const exactMap = new Map<string, string>();
  for (const model of models) {
    for (const alias of buildModelAliases(model)) {
      if (!exactMap.has(alias)) {
        exactMap.set(alias, model);
      }
    }
  }

  const direct = exactMap.get(normInput) || exactMap.get(`iphone ${normInput}`);
  if (direct) return { kind: "exact", model: direct };

  // Substring fallback only when no exact match exists
  const candidates = models.filter((model) => {
    const mNorm = normalizeModelKey(model);
    return mNorm.includes(normInput) || normInput.includes(mNorm);
  });

  if (candidates.length === 1) {
    return { kind: "exact", model: candidates[0] };
  }
  if (candidates.length > 1) {
    return { kind: "ambiguous", candidates: candidates.slice(0, 8) };
  }
  return { kind: "none" };
}

/**
 * Map a catalog product's raw Shopee variation labels to canonical stock_items
 * models that exist in D1.
 */
export function mapProductVarsToStockModels(
  vars: string[],
  stockMap: StockMap
): string[] {
  const seen = new Set<string>();
  const matched: string[] = [];

  for (const rawVar of vars || []) {
    if (!rawVar || /^type\s*hp\s*lain/i.test(rawVar.trim())) continue;
    const res = resolveStockModel(rawVar, stockMap);
    if (res.kind === "exact" && !seen.has(res.model)) {
      seen.add(res.model);
      matched.push(res.model);
    }
  }

  return matched;
}

function generateOrderId(): string {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let suffix = "";
  for (const b of bytes) {
    suffix += alphabet[b % alphabet.length];
  }
  return `ORD-${suffix}`;
}

function rowToOrder(row: any): ProductOrder {
  return {
    id: String(row.id),
    channel: row.channel === "telegram" ? "telegram" : "web",
    chat_id: String(row.chat_id || ""),
    actor: String(row.actor || "pelanggan"),
    product_id: String(row.product_id || ""),
    product_sku: String(row.product_sku || ""),
    product_motif: String(row.product_motif || ""),
    product_cover: String(row.product_cover || ""),
    model: String(row.model || ""),
    quantity: Number(row.quantity) || 1,
    note: String(row.note || ""),
    customer_name: String(row.customer_name || ""),
    contact: String(row.contact || ""),
    address: String(row.address || ""),
    status:
      row.status === "confirmed" || row.status === "cancelled"
        ? row.status
        : "pending",
    previous_stock:
      row.previous_stock !== null && row.previous_stock !== undefined
        ? Number(row.previous_stock)
        : null,
    new_stock:
      row.new_stock !== null && row.new_stock !== undefined
        ? Number(row.new_stock)
        : null,
    created_at: String(row.created_at || ""),
    confirmed_at: row.confirmed_at ? String(row.confirmed_at) : null,
  };
}

export interface CreateOrderInput {
  channel: "telegram" | "web";
  chatId?: string;
  actor?: string;
  productId?: string;
  productSku?: string;
  productMotif: string;
  productCover?: string;
  model?: string;
  quantity?: number;
  note?: string;
  customerName?: string;
  contact?: string;
  address?: string;
}

export async function createPendingOrder(
  env: Env,
  input: CreateOrderInput
): Promise<ProductOrder> {
  if (!(await ensureStockDb(env))) {
    throw new Error("Database stok (D1) belum dikonfigurasi.");
  }

  const id = generateOrderId();
  const now = new Date().toISOString();
  const qty = Math.max(1, Math.min(999, Math.round(Number(input.quantity) || 1)));
  const actor = (input.actor || (input.channel === "telegram" ? "tg-user" : "web-user"))
    .trim()
    .slice(0, 80);
  const motif = (input.productMotif || "Casing Custom").trim().slice(0, 120);
  const sku = (input.productSku || "").trim().slice(0, 60);
  const productId = (input.productId || "").trim().slice(0, 60);
  const cover = (input.productCover || "").trim().slice(0, 500);
  const model = (input.model || "").trim().slice(0, 80);
  const note = (input.note || "").trim().slice(0, 200);
  const chatId = String(input.chatId || "").trim().slice(0, 60);
  const customerName = (input.customerName || "").trim().slice(0, 80);
  const contact = (input.contact || "").trim().slice(0, 120);
  const address = (input.address || "").trim().slice(0, 500);

  await env.DB!.prepare(
    `INSERT INTO product_orders
       (id, channel, chat_id, actor, product_id, product_sku, product_motif, product_cover, model, quantity, note, customer_name, contact, address, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
  )
    .bind(id, input.channel, chatId, actor, productId, sku, motif, cover, model, qty, note, customerName, contact, address, now)
    .run();

  return {
    id,
    channel: input.channel,
    chat_id: chatId,
    actor,
    product_id: productId,
    product_sku: sku,
    product_motif: motif,
    product_cover: cover,
    model,
    quantity: qty,
    note,
    customer_name: customerName,
    contact,
    address,
    status: "pending",
    previous_stock: null,
    new_stock: null,
    created_at: now,
    confirmed_at: null,
  };
}

export async function getOrder(
  env: Env,
  orderId: string
): Promise<ProductOrder | null> {
  if (!(await ensureStockDb(env))) return null;
  const row = await env.DB!.prepare(
    `SELECT * FROM product_orders WHERE id = ?`
  )
    .bind(orderId.trim())
    .first<any>();
  return row ? rowToOrder(row) : null;
}

export async function updatePendingOrder(
  env: Env,
  orderId: string,
  patch: { model?: string; quantity?: number; note?: string }
): Promise<ProductOrder | null> {
  if (!(await ensureStockDb(env))) {
    throw new Error("Database stok (D1) belum dikonfigurasi.");
  }

  const existing = await getOrder(env, orderId);
  if (!existing || existing.status !== "pending") return existing;

  const nextModel =
    patch.model !== undefined ? patch.model.trim().slice(0, 80) : existing.model;
  const nextQty =
    patch.quantity !== undefined
      ? Math.max(1, Math.min(999, Math.round(patch.quantity)))
      : existing.quantity;
  const nextNote =
    patch.note !== undefined ? patch.note.trim().slice(0, 200) : existing.note;

  await env.DB!.prepare(
    `UPDATE product_orders
        SET model = ?, quantity = ?, note = ?
      WHERE id = ? AND status = 'pending'`
  )
    .bind(nextModel, nextQty, nextNote, existing.id)
    .run();

  return {
    ...existing,
    model: nextModel,
    quantity: nextQty,
    note: nextNote,
  };
}

export async function cancelOrder(
  env: Env,
  orderId: string
): Promise<ProductOrder | null> {
  if (!(await ensureStockDb(env))) return null;
  const existing = await getOrder(env, orderId);
  if (!existing) return null;
  if (existing.status !== "pending") return existing;

  await env.DB!.prepare(
    `UPDATE product_orders SET status = 'cancelled' WHERE id = ? AND status = 'pending'`
  )
    .bind(existing.id)
    .run();

  return { ...existing, status: "cancelled" };
}

export type ConfirmOrderResult =
  | {
      ok: true;
      order: ProductOrder;
      item: StockItem;
      mutation: StockMutation;
    }
  | {
      ok: false;
      error: string;
      alreadyConfirmed?: boolean;
      order?: ProductOrder;
    };

/**
 * Atomically confirm a pending product order and deduct the chosen quantity
 * from D1 stock_items, writing a full audit record into stock_mutations.
 */
export async function confirmOrderAndDeductStock(
  env: Env,
  orderId: string,
  overrides?: { model?: string; quantity?: number; note?: string; actor?: string }
): Promise<ConfirmOrderResult> {
  if (!(await ensureStockDb(env))) {
    return { ok: false, error: "Database stok (D1) belum dikonfigurasi." };
  }

  const order = await getOrder(env, orderId);
  if (!order) {
    return { ok: false, error: "Pesanan tidak ditemukan atau sudah kedaluwarsa." };
  }
  if (order.status === "confirmed") {
    return {
      ok: false,
      error: `Pesanan ${order.id} sudah dikonfirmasi sebelumnya.`,
      alreadyConfirmed: true,
      order,
    };
  }
  if (order.status === "cancelled") {
    return { ok: false, error: `Pesanan ${order.id} sudah dibatalkan.`, order };
  }

  const finalModel = (overrides?.model || order.model || "").trim();
  if (!finalModel) {
    return { ok: false, error: "Silakan pilih tipe HP terlebih dahulu sebelum konfirmasi." };
  }

  const qty = Math.max(
    1,
    Math.min(999, Math.round(Number(overrides?.quantity ?? order.quantity) || 1))
  );
  const note = (overrides?.note ?? order.note ?? "").trim().slice(0, 200);
  const actor = (overrides?.actor || order.actor || "pelanggan").trim().slice(0, 80);

  const stockRow = await env.DB!.prepare(
    `SELECT model, senin_stock, total_stock, status, updated_at
       FROM stock_items
      WHERE model = ?`
  )
    .bind(finalModel)
    .first<any>();

  if (!stockRow) {
    return {
      ok: false,
      error: `Tipe "${finalModel}" tidak ditemukan di database stok gudang.`,
    };
  }

  const currentStock = rowToStockItem(stockRow);
  if (currentStock.total_stock < qty) {
    return {
      ok: false,
      error: `Stok ${finalModel} tidak mencukupi. Tersisa ${currentStock.total_stock} unit, sedangkan diminta ${qty} unit.`,
    };
  }

  // Claim the pending order first so double-clicks cannot deduct twice
  const now = new Date().toISOString();
  const nextStock = currentStock.total_stock - qty;
  const nextStatus = statusForStock(nextStock);

  const claimRes = await env.DB!.prepare(
    `UPDATE product_orders
        SET status = 'confirmed',
            model = ?,
            quantity = ?,
            note = ?,
            actor = ?,
            previous_stock = ?,
            new_stock = ?,
            confirmed_at = ?
      WHERE id = ? AND status = 'pending'`
  )
    .bind(finalModel, qty, note, actor, currentStock.total_stock, nextStock, now, order.id)
    .run();

  if (!claimRes.meta || Number(claimRes.meta.changes || 0) === 0) {
    const latest = await getOrder(env, order.id);
    return {
      ok: false,
      error: `Pesanan ${order.id} sudah diproses sebelumnya.`,
      alreadyConfirmed: latest?.status === "confirmed",
      order: latest || undefined,
    };
  }

  const deductRes = await env.DB!.prepare(
    `UPDATE stock_items
        SET total_stock = total_stock - ?,
            status = ?,
            updated_at = ?
      WHERE model = ? AND total_stock >= ?`
  )
    .bind(qty, nextStatus, now, finalModel, qty)
    .run();

  if (!deductRes.meta || Number(deductRes.meta.changes || 0) === 0) {
    // Roll back order claim if stock was concurrently depleted
    await env.DB!.prepare(
      `UPDATE product_orders
          SET status = 'pending', previous_stock = NULL, new_stock = NULL, confirmed_at = NULL
        WHERE id = ?`
    )
      .bind(order.id)
      .run();
    return {
      ok: false,
      error: `Stok ${finalModel} baru saja berubah dan tidak mencukupi. Silakan cek stok kembali.`,
    };
  }

  // Re-read authoritative stock value after atomic decrement
  const updatedRow = await env.DB!.prepare(
    `SELECT model, senin_stock, total_stock, status, updated_at
       FROM stock_items
      WHERE model = ?`
  )
    .bind(finalModel)
    .first<any>();

  const updatedItem = updatedRow
    ? rowToStockItem(updatedRow)
    : {
        ...currentStock,
        total_stock: nextStock,
        change: nextStock - currentStock.senin_stock,
        status: nextStatus,
        updated_at: now,
      };

  const finalNewStock = updatedItem.total_stock;
  const finalPrevStock = finalNewStock + qty;

  // Keep derived status & order audit values completely accurate if concurrent change happened
  const exactStatus = statusForStock(finalNewStock);
  if (exactStatus !== updatedItem.status) {
    updatedItem.status = exactStatus;
    await env.DB!.prepare(`UPDATE stock_items SET status = ? WHERE model = ?`)
      .bind(exactStatus, finalModel)
      .run();
  }
  if (finalPrevStock !== currentStock.total_stock || finalNewStock !== nextStock) {
    await env.DB!.prepare(
      `UPDATE product_orders SET previous_stock = ?, new_stock = ? WHERE id = ?`
    )
      .bind(finalPrevStock, finalNewStock, order.id)
      .run();
  }

  const channelLabel = order.channel === "telegram" ? "Telegram" : "Web";
  const skuPart = order.product_sku ? ` (${order.product_sku})` : "";
  const extraNote = note ? ` - ${note}` : "";
  const mutationNote = `Pesanan ${order.id} [${channelLabel}]: ${order.product_motif}${skuPart} x${qty}${extraNote}`.slice(
    0,
    240
  );

  await env.DB!.prepare(
    `INSERT INTO stock_mutations
       (model, delta, previous_stock, new_stock, note, actor, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(finalModel, -qty, finalPrevStock, finalNewStock, mutationNote, actor, now)
    .run();

  const confirmedOrder: ProductOrder = {
    ...order,
    model: finalModel,
    quantity: qty,
    note,
    actor,
    status: "confirmed",
    previous_stock: finalPrevStock,
    new_stock: finalNewStock,
    confirmed_at: now,
  };

  return {
    ok: true,
    order: confirmedOrder,
    item: updatedItem,
    mutation: {
      id: 0,
      model: finalModel,
      delta: -qty,
      previous_stock: finalPrevStock,
      new_stock: finalNewStock,
      note: mutationNote,
      actor,
      created_at: now,
    },
  };
}

export async function createAndConfirmOrder(
  env: Env,
  input: CreateOrderInput
): Promise<ConfirmOrderResult> {
  try {
    const pending = await createPendingOrder(env, input);
    const result = await confirmOrderAndDeductStock(env, pending.id);
    if (!result.ok && !result.alreadyConfirmed) {
      await cancelOrder(env, pending.id);
    }
    return result;
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) };
  }
}

export async function listRecentOrders(
  env: Env,
  limit: number = 30
): Promise<ProductOrder[]> {
  if (!(await ensureStockDb(env))) return [];
  const safeLimit = Math.min(200, Math.max(1, Math.round(limit)));
  try {
    const res = await env.DB!.prepare(
      `SELECT * FROM product_orders ORDER BY created_at DESC LIMIT ?`
    )
      .bind(safeLimit)
      .all<any>();
    return (res.results || []).map(rowToOrder);
  } catch (err) {
    console.error("Failed to list recent orders:", err);
    return [];
  }
}
