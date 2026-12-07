import {
  CatalogPageResult,
  ProductOrder,
  SelectableProduct,
  StockItem,
  StockMap,
  TelegramInlineKeyboardButton,
  TelegramInlineKeyboardMarkup,
} from "./types";
import { resolveStockModel, summariseStock } from "./stock";
import { brandDisplayLabel, canonicalCatalogQuery, stockLabel } from "./rag";

/**
 * Message builders, inline keyboards, and command parsers for the Telegram bot.
 *
 * Keeping them here (instead of inline in the webhook handler) makes the exact
 * customer-facing text testable without calling the Telegram API. All messages
 * are HTML parse-mode safe and intentionally emoji-free.
 */

export function escapeHtml(value: unknown): string {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fitCallbackData(data: string): string {
  // Telegram strictly enforces <= 64 UTF-8 bytes for callback_data.
  return data.length <= 64 ? data : data.slice(0, 64);
}

export function welcomeMessage(): string {
  return (
    `<b>Halo Kak! Selamat datang di Bot Flazzstore.</b>\n\n` +
    `Saya asisten virtual RAG Flazzstore yang siap membantu Kakak seputar:\n` +
    `• <b>Cek &amp; kelola stok casing iPhone</b> — iPhone 7 Plus hingga iPhone 18\n` +
    `• <b>Katalog 1.100+ desain casing</b> — iPhone, Samsung Galaxy (Z Flip, Z Fold, S Series), dan lainnya\n` +
    `• <b>Pilih produk, konfirmasi pesanan, dan ambil stok langsung dari D1</b>\n\n` +
    `<i>Contoh pertanyaan &amp; perintah:</i>\n` +
    `• "Tampilkan semua variasi motif"\n` +
    `• "Ada casing motif Japan Girl untuk iPhone 16?"\n` +
    `• "Stok casing iPhone 15 Pro Max ada berapa?"\n` +
    `• <code>/motif</code> atau <code>/motif iphone</code> — lihat seluruh variasi motif\n` +
    `• <code>/pilih IP-JPNGIRLART-0001 | iPhone 16 | 1</code> — pilih &amp; konfirmasi produk\n` +
    `• <code>/custom iPhone 16</code> — casing custom: kirim foto desainmu sendiri\n` +
    `• <code>/tambah iPhone 15 Pro 5 restock</code> — tambah stok\n` +
    `• <code>/kurang iPhone 15 Pro 2 terjual</code> — kurangi stok\n\n` +
    `Ketik /motif untuk katalog lengkap, /stok untuk ringkasan stok, atau /help untuk panduan.`
  );
}

export function helpMessage(_origin: string): string {
  return (
    `<b>Panduan Bot Flazzstore</b>\n\n` +
    `<b>Cek &amp; Kelola Stok</b>\n` +
    `• /stok — ringkasan stok casing iPhone terbaru\n` +
    `• /stok iPhone 15 Pro — cek tipe tertentu + tombol cepat +/- stok\n` +
    `• <code>/tambah iPhone 15 Pro 5 restock</code> — tambah stok gudang\n` +
    `• <code>/kurang iPhone 15 Pro 2 terjual</code> — kurangi stok gudang\n` +
    `• <code>/setstok iPhone 15 Pro 30 opname</code> — atur stok absolut\n` +
    `• <code>/admin KODE</code> — aktifkan akses admin (kode dari halaman monitor, chat pribadi)\n\n` +
    `<b>Katalog &amp; Pilih Produk</b>\n` +
    `• /motif — daftar seluruh variasi motif unik (berhalaman &amp; kirim semua bertahap)\n` +
    `• <code>/motif iphone</code>, <code>/motif samsung</code>, <code>/motif anime</code> — filter motif\n` +
    `• Cari produk lewat chat biasa, lalu tekan tombol <b>Pilih</b> di bawah balasan bot\n` +
    `• <code>/pilih Japan Girl | iPhone 16 | 1</code> — pilih produk secara langsung\n` +
    `• <code>/custom iPhone 16 1</code> — pesan casing custom, lalu kirim foto desainnya\n` +
    `• <code>/konfirmasi ORD-XXXXXX</code> atau <code>/batal ORD-XXXXXX</code>\n\n` +
    `<b>Prompt Tugas Tahap 1</b>\n` +
    `• /prompts — /restock, /normalisasi, /audit, /extract, /konsistensi\n` +
    `Web Chat &amp; Monitoring: https://rag-tele.vercel.app/`
  );
}

export function promptsMenuMessage(_origin: string): string {
  return (
    `<b>Lima Prompt Tugas — Tahap 1</b>\n\n` +
    `1. /restock — Prioritas restock <i>(zero-shot)</i>\n` +
    `2. /normalisasi — Normalisasi variasi "Tipe Hp" <i>(few-shot)</i>\n` +
    `3. /audit — Audit judul &amp; variasi terhadap stok <i>(chain-of-thought)</i>\n` +
    `4. /extract — Ekstraksi listing ke JSON <i>(structured output)</i>\n` +
    `5. /konsistensi — Audit Total = stok + tambahan <i>(CoT + structured output)</i>\n\n` +
    `<b>Contoh pemakaian:</b>\n` +
    `<code>/restock 20</code>\n` +
    `<code>/normalisasi Iphone 14 Mini, XR, Iphone16 Pro</code>\n` +
    `<code>/audit Judul listing... | Iphone 15, Iphone 14 Mini</code>\n` +
    `<code>/extract IP-JOYFUL-0001</code>\n` +
    `<code>/konsistensi total=48 stok=45 tambahan=2</code>\n\n` +
    `<b>Prompt Lab (browser):</b> https://rag-tele.vercel.app/\n\n` +
    `Tanpa argumen, bot memakai data demo dari katalog/stok saat ini.`
  );
}

export function stockSummaryMessage(stockItems: StockItem[]): string {
  const summary = summariseStock(stockItems);
  const topStocked = stockItems
    .slice()
    .sort((a, b) => b.total_stock - a.total_stock)
    .slice(0, 10);
  const lowStock = stockItems
    .filter((item) => item.total_stock <= 15)
    .slice(0, 6);

  let message =
    `<b>Ringkasan Stok Casing iPhone Flazzstore</b>\n` +
    `Total: <b>${summary.totalUnits} unit</b> dari <b>${summary.totalModels} tipe</b>\n\n` +
    `<b>Stok terbanyak:</b>\n` +
    topStocked
      .map(
        (s) =>
          `• ${escapeHtml(s.model)}: <b>${s.total_stock} unit</b> (${stockLabel(s.total_stock)})`
      )
      .join("\n");

  if (lowStock.length > 0) {
    message +=
      `\n\n<b>Perlu restock (≤15 unit):</b>\n` +
      lowStock
        .map((s) => `• ${escapeHtml(s.model)}: <b>${s.total_stock} unit</b>`)
        .join("\n");
  }

  message +=
    `\n\n<i>Cek atau ubah stok:</i>\n` +
    `• <code>/stok iPhone 15 Pro</code>\n` +
    `• <code>/tambah iPhone 15 Pro 5</code>\n` +
    `• <code>/kurang iPhone 15 Pro 2</code>`;

  return message;
}

export type ParsedStockCommand =
  | { ok: true; model: string; amount: number; note: string }
  | { ok: false; error: string; candidates?: string[] };

/**
 * Parse arguments for /tambah, /kurang, /setstok.
 * Supports:
 *   - "iPhone 15 Pro 5 restock supplier"
 *   - "15 pro max +3"
 *   - "iPhone 14 | 10 | kiriman baru"
 *   - "+5 iPhone 15 Pro" / "-2 iPhone 15 Pro"
 */
export function parseStockCommandArgs(
  rawArgs: string,
  stockMap: StockMap,
  options: { allowZero?: boolean } = {}
): ParsedStockCommand {
  const trimmed = String(rawArgs || "").trim();
  if (!trimmed) {
    return { ok: false, error: "Argumen belum diisi." };
  }

  // Case 1: Pipe-delimited "model | amount | note"
  if (trimmed.includes("|")) {
    const parts = trimmed.split("|").map((p) => p.trim());
    const modelRaw = parts[0] || "";
    const qtyRaw = parts[1] || "";
    const note = parts.slice(2).join(" | ").trim();

    if (!/^[+-]?\d+$/.test(qtyRaw)) {
      return { ok: false, error: "Jumlah stok harus berupa angka bulat." };
    }
    const amount = Math.abs(parseInt(qtyRaw, 10));
    if (!options.allowZero && amount <= 0) {
      return { ok: false, error: "Jumlah perubahan stok harus lebih dari 0." };
    }
    const resolved = resolveStockModel(modelRaw, stockMap);
    if (resolved.kind === "exact") {
      return { ok: true, model: resolved.model, amount, note };
    }
    if (resolved.kind === "ambiguous") {
      return {
        ok: false,
        error: `Tipe "${modelRaw}" cocok dengan beberapa model. Pilih nama yang lebih spesifik.`,
        candidates: resolved.candidates,
      };
    }
    return {
      ok: false,
      error: `Tipe "${modelRaw}" tidak ditemukan di database stok gudang.`,
    };
  }

  const tokens = trimmed.split(/\s+/);

  // Case 2: Leading explicit signed number like "+5 iPhone 15 Pro" or "-2 15 pro max"
  if (tokens.length >= 2 && /^[+-]\d+$/.test(tokens[0])) {
    const amount = Math.abs(parseInt(tokens[0], 10));
    if (!options.allowZero && amount <= 0) {
      return { ok: false, error: "Jumlah perubahan stok harus lebih dari 0." };
    }
    const rest = tokens.slice(1).join(" ");
    // Try longest prefix of rest as model, remainder as note
    for (let i = tokens.length; i >= 2; i--) {
      const candidateModel = tokens.slice(1, i).join(" ");
      const resolved = resolveStockModel(candidateModel, stockMap);
      if (resolved.kind === "exact") {
        const note = tokens.slice(i).join(" ").trim();
        return { ok: true, model: resolved.model, amount, note };
      }
    }
    const fallback = resolveStockModel(rest, stockMap);
    if (fallback.kind === "ambiguous") {
      return {
        ok: false,
        error: `Tipe "${rest}" cocok dengan beberapa model.`,
        candidates: fallback.candidates,
      };
    }
    return {
      ok: false,
      error: `Tipe "${rest}" tidak ditemukan di database stok gudang.`,
    };
  }

  // Case 3: "<model tokens> <integer> [note tokens...]"
  // Scan from longest model prefix so "iPhone 15 Pro Max 5 restock" matches "iPhone 15 Pro Max" + 5 + "restock"
  for (let idx = tokens.length - 1; idx >= 1; idx--) {
    if (!/^[+-]?\d+$/.test(tokens[idx])) continue;
    const modelCandidate = tokens.slice(0, idx).join(" ");
    const resolved = resolveStockModel(modelCandidate, stockMap);
    if (resolved.kind === "exact") {
      const amount = Math.abs(parseInt(tokens[idx], 10));
      if (!options.allowZero && amount <= 0) {
        return { ok: false, error: "Jumlah perubahan stok harus lebih dari 0." };
      }
      const note = tokens.slice(idx + 1).join(" ").trim();
      return { ok: true, model: resolved.model, amount, note };
    }
  }

  // Check if user only typed a valid model without quantity
  const modelOnly = resolveStockModel(trimmed, stockMap);
  if (modelOnly.kind === "exact") {
    return {
      ok: false,
      error: `Jumlah unit untuk ${modelOnly.model} belum diisi. Contoh: /tambah ${modelOnly.model} 5`,
    };
  }
  if (modelOnly.kind === "ambiguous") {
    return {
      ok: false,
      error: `Tipe "${trimmed}" terlalu umum. Sebutkan tipe spesifik dan jumlah unitnya.`,
      candidates: modelOnly.candidates,
    };
  }

  return {
    ok: false,
    error: `Format tidak dikenali atau tipe HP tidak ditemukan di stok gudang.`,
  };
}

export function stockActionUsageMessage(
  mode: "tambah" | "kurang" | "setstok",
  error?: string,
  candidates?: string[]
): string {
  const title =
    mode === "tambah"
      ? "Cara Tambah Stok"
      : mode === "kurang"
      ? "Cara Kurangi Stok"
      : "Cara Atur Stok Absolut";
  const example1 =
    mode === "tambah"
      ? "/tambah iPhone 15 Pro 5 restock supplier"
      : mode === "kurang"
      ? "/kurang iPhone 15 Pro 2 terjual"
      : "/setstok iPhone 15 Pro 30 stok opname";
  const example2 =
    mode === "tambah"
      ? "/tambah iPhone 14 | 10 | kiriman baru"
      : mode === "kurang"
      ? "/kurang iPhone 14 | 1 | pesanan toko"
      : "/setstok iPhone 14 | 25 | audit";

  const lines: string[] = [];
  if (error) {
    lines.push(`<b>Gagal memproses perintah</b>`, escapeHtml(error), "");
  }
  if (candidates && candidates.length > 0) {
    lines.push(
      `<b>Maksud Kakak salah satu dari ini?</b>`,
      ...candidates.map((c) => `• <code>${escapeHtml(c)}</code>`),
      ""
    );
  }
  lines.push(
    `<b>${title}</b>`,
    `<code>${example1}</code>`,
    `<code>${example2}</code>`
  );
  return lines.join("\n");
}

export function stockDetailMessage(item: StockItem): string {
  return (
    `<b>Stok Casing ${escapeHtml(item.model)}</b>\n` +
    `• Tersedia saat ini: <b>${item.total_stock} unit</b> (${stockLabel(item.total_stock)})\n` +
    `• Stok awal minggu: ${item.senin_stock} unit\n` +
    `• Perubahan: ${item.change >= 0 ? "+" : ""}${item.change} unit\n\n` +
    `<i>Gunakan tombol di bawah untuk tambah/kurangi stok atau pesan casing langsung.</i>`
  );
}

export function stockUpdatedMessage(
  item: StockItem,
  delta: number,
  previousStock: number,
  note: string,
  actor: string
): string {
  const actionLabel = delta > 0 ? "Stok Ditambahkan" : "Stok Dikurangi";
  const deltaText = delta > 0 ? `+${delta}` : String(delta);
  const lines = [
    `<b>${actionLabel}</b>`,
    `• Tipe HP: <b>${escapeHtml(item.model)}</b>`,
    `• Perubahan: <b>${deltaText} unit</b>`,
    `• Stok sebelum: ${previousStock} unit`,
    `• Stok sekarang: <b>${item.total_stock} unit</b> (${stockLabel(item.total_stock)})`,
    `• Aktor: <code>${escapeHtml(actor)}</code>`,
  ];
  if (note) {
    lines.push(`• Catatan: ${escapeHtml(note)}`);
  }
  lines.push("", `<i>Perubahan tersimpan di D1 dan langsung sinkron ke web monitoring.</i>`);
  return lines.join("\n");
}

export function stockQuickKeyboard(model: string): TelegramInlineKeyboardMarkup {
  const rows: TelegramInlineKeyboardButton[][] = [
    [
      { text: "-5", callback_data: fitCallbackData(`sa:-5:${model}`) },
      { text: "-1", callback_data: fitCallbackData(`sa:-1:${model}`) },
      { text: "+1", callback_data: fitCallbackData(`sa:+1:${model}`) },
      { text: "+5", callback_data: fitCallbackData(`sa:+5:${model}`) },
    ],
    [
      {
        text: `Ambil / Pesan Casing ${model}`,
        callback_data: fitCallbackData(`pc:${model}`),
      },
    ],
  ];
  return { inline_keyboard: rows };
}

function encodeCatalogQueryToken(query: string): string {
  // Must stay byte-identical to the query the page was built from, otherwise
  // "Berikutnya" would re-query a different result set. canonicalCatalogQuery
  // is applied on both sides (see listCatalogMotifsPage), so this is a no-op
  // re-normalization and the token always round-trips.
  return canonicalCatalogQuery(query);
}

/**
 * Pagination, brand filter, and multi-message full-delivery keyboard for
 * browsing ALL unique motifs from model.xlsx on Telegram.
 */
export function catalogPaginationKeyboard(
  catalog: CatalogPageResult
): TelegramInlineKeyboardMarkup {
  const brandCode = catalog.brand || "all";
  const qTok = encodeCatalogQueryToken(catalog.query);
  const rows: TelegramInlineKeyboardButton[][] = [];

  if (catalog.totalPages > 1) {
    const navRow: TelegramInlineKeyboardButton[] = [];
    if (catalog.page > 1) {
      navRow.push({
        text: "Sebelumnya",
        callback_data: fitCallbackData(`mf:${brandCode}:${catalog.page - 1}:${qTok}`),
      });
    }
    navRow.push({
      text: `Hal ${catalog.page}/${catalog.totalPages}`,
      callback_data: fitCallbackData(`mf:${brandCode}:${catalog.page}:${qTok}`),
    });
    if (catalog.page < catalog.totalPages) {
      navRow.push({
        text: "Berikutnya",
        callback_data: fitCallbackData(`mf:${brandCode}:${catalog.page + 1}:${qTok}`),
      });
    }
    rows.push(navRow);
  }

  // Brand quick filter row
  const brands: Array<[string, string]> = [
    ["all", "Semua"],
    ["iphone", "iPhone"],
    ["samsung", "Samsung"],
    ["google", "Pixel"],
    ["vivo", "Vivo"],
  ];
  rows.push(
    brands.map(([code, label]) => ({
      text: brandCode === code ? `[${label}]` : label,
      callback_data: fitCallbackData(`mf:${code}:1:${qTok}`),
    }))
  );

  // Allow sending ALL unique motifs sequentially across multiple Telegram messages
  if (catalog.totalPages > 1) {
    rows.push([
      {
        text: `Kirim Semua (${catalog.totalMotifs} Motif) Bertahap`,
        callback_data: fitCallbackData(`mfa:${brandCode}:0:${qTok}`),
      },
    ]);
  }

  return { inline_keyboard: rows };
}

/**
 * Split the complete deduplicated motif list into Telegram-safe message chunks
 * (<= maxChars each) so ZERO motifs are dropped due to the 4096-char limit.
 */
export function buildAllMotifChunks(
  motifs: SelectableProduct[],
  brand: string = "",
  query: string = "",
  maxChars: number = 3750
): string[] {
  const scopeParts: string[] = [];
  if (query) scopeParts.push(`"${escapeHtml(query)}"`);
  if (brand) scopeParts.push(brandDisplayLabel(brand));
  const scopeLabel = scopeParts.length > 0 ? ` — ${scopeParts.join(" · ")}` : "";

  if (motifs.length === 0) {
    return [`<b>Daftar Motif${scopeLabel}</b>\nTidak ada motif yang cocok.`];
  }

  const lines = motifs.map((item, idx) => {
    const skuPart = item.sku ? ` — <code>${escapeHtml(item.sku)}</code>` : "";
    const brandText = item.brand || "-";
    return `${idx + 1}. <b>${escapeHtml(item.motif)}</b>${skuPart} (${escapeHtml(brandText)})`;
  });

  const bodyChunks: string[] = [];
  let current = "";
  const bodyLimit = Math.max(1000, maxChars - 180);

  for (const line of lines) {
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length > bodyLimit) {
      if (current) bodyChunks.push(current);
      current = line;
    } else {
      current = candidate;
    }
  }
  if (current) bodyChunks.push(current);

  const totalParts = bodyChunks.length;
  return bodyChunks.map((body, idx) => {
    const header =
      `<b>Seluruh Variasi Motif${scopeLabel} (Bagian ${idx + 1}/${totalParts})</b>\n` +
      `Total: <b>${motifs.length} motif unik</b> tanpa duplikasi\n\n`;
    return `${header}${body}`;
  });
}

/**
 * Attach contextual action buttons beneath a normal RAG chat answer:
 * - Catalog pagination + full multi-message delivery when browsing all/many motifs
 * - "Pilih: <Motif>" for matched catalog products (up to 6 unique motifs)
 * - Quick +/- stock buttons when user queried a specific single iPhone model
 */
export function ragReplyKeyboard(
  matchedProducts: SelectableProduct[] = [],
  matchedStocks: StockItem[] = [],
  catalog?: CatalogPageResult
): TelegramInlineKeyboardMarkup | undefined {
  if (catalog && (catalog.mode === "all" || catalog.totalPages > 1)) {
    return catalogPaginationKeyboard(catalog);
  }

  const rows: TelegramInlineKeyboardButton[][] = [];
  const defaultModel = matchedStocks.length === 1 ? matchedStocks[0].model : "";

  for (const prod of matchedProducts.slice(0, 6)) {
    const labelMotif = prod.motif.length > 26 ? `${prod.motif.slice(0, 25)}...` : prod.motif;
    const skuSuffix = prod.sku ? ` (${prod.sku})` : "";
    const withModel = defaultModel ? `pp:${prod.id}:${defaultModel}` : `pp:${prod.id}`;
    const callbackData = withModel.length <= 64 ? withModel : `pp:${prod.id}`;
    rows.push([
      {
        text: `Pilih: ${labelMotif}${skuSuffix}`.slice(0, 56),
        callback_data: fitCallbackData(callbackData),
      },
    ]);
  }

  if (matchedStocks.length === 1) {
    const model = matchedStocks[0].model;
    if (rows.length === 0) {
      rows.push([
        {
          text: `Pesan Casing Custom (${model})`,
          callback_data: fitCallbackData(`pc:${model}`),
        },
      ]);
    }
    rows.push([
      { text: `-1 ${model}`, callback_data: fitCallbackData(`sa:-1:${model}`) },
      { text: `+1 ${model}`, callback_data: fitCallbackData(`sa:+1:${model}`) },
    ]);
  }

  return rows.length > 0 ? { inline_keyboard: rows } : undefined;
}

export function orderModelPickerMessage(
  order: ProductOrder,
  totalModels: number
): string {
  const skuPart = order.product_sku ? `\n• SKU: <code>${escapeHtml(order.product_sku)}</code>` : "";
  return (
    `<b>Pilih Tipe HP untuk Pesanan</b>\n` +
    `• ID Pesanan: <code>${escapeHtml(order.id)}</code>\n` +
    `• Produk: <b>${escapeHtml(order.product_motif)}</b>${skuPart}\n\n` +
    `Silakan pilih tipe iPhone yang tersedia di stok gudang (${totalModels} tipe) di bawah ini:`
  );
}

export function orderModelPickerKeyboard(
  order: ProductOrder,
  models: string[],
  stockMap: StockMap,
  page: number = 0
): TelegramInlineKeyboardMarkup {
  const pageSize = 8;
  const totalPages = Math.max(1, Math.ceil(models.length / pageSize));
  const safePage = Math.max(0, Math.min(totalPages - 1, page));
  const slice = models.slice(safePage * pageSize, (safePage + 1) * pageSize);

  const rows: TelegramInlineKeyboardButton[][] = [];
  for (let i = 0; i < slice.length; i += 2) {
    const row: TelegramInlineKeyboardButton[] = [];
    for (const model of slice.slice(i, i + 2)) {
      const units = stockMap[model]?.total_stock ?? 0;
      const shortName = model.replace(/^iPhone\s+/i, "iP ");
      row.push({
        text: `${shortName} (${units})`,
        callback_data: fitCallbackData(`om:${order.id}:${model}`),
      });
    }
    rows.push(row);
  }

  if (totalPages > 1) {
    const navRow: TelegramInlineKeyboardButton[] = [];
    if (safePage > 0) {
      navRow.push({
        text: "Sebelumnya",
        callback_data: fitCallbackData(`oc:${order.id}:${safePage - 1}`),
      });
    }
    navRow.push({
      text: `Hal ${safePage + 1}/${totalPages}`,
      callback_data: fitCallbackData(`oc:${order.id}:${safePage}`),
    });
    if (safePage < totalPages - 1) {
      navRow.push({
        text: "Berikutnya",
        callback_data: fitCallbackData(`oc:${order.id}:${safePage + 1}`),
      });
    }
    rows.push(navRow);
  }

  rows.push([{ text: "Batalkan", callback_data: fitCallbackData(`no:${order.id}`) }]);
  return { inline_keyboard: rows };
}

export function orderConfirmationMessage(
  order: ProductOrder,
  stockItem: StockItem | null
): string {
  const skuPart = order.product_sku
    ? `\n• SKU: <code>${escapeHtml(order.product_sku)}</code>`
    : "";
  const available = stockItem ? stockItem.total_stock : 0;
  const after = Math.max(0, available - order.quantity);
  const enough = available >= order.quantity;
  const warning = enough
    ? `• Estimasi sisa stok: <b>${after} unit</b>`
    : `• <b>Peringatan:</b> stok tersisa ${available} unit (tidak cukup untuk ${order.quantity} unit)`;

  return (
    `<b>Konfirmasi Pilihan Produk</b>\n\n` +
    `• ID Pesanan: <code>${escapeHtml(order.id)}</code>\n` +
    `• Produk: <b>${escapeHtml(order.product_motif)}</b>${skuPart}\n` +
    `• Tipe HP: <b>${escapeHtml(order.model || "Belum dipilih")}</b>\n` +
    `• Jumlah diambil: <b>${order.quantity} unit</b>\n` +
    `• Stok gudang saat ini: <b>${available} unit</b> (${stockLabel(available)})\n` +
    `${warning}\n` +
    customDesignLines(order) +
    `\nTekan <b>Konfirmasi &amp; Ambil Stok</b> untuk mengurangi stok gudang, atau ketik <code>/konfirmasi ${escapeHtml(order.id)}</code>.`
  );
}

export function orderConfirmationKeyboard(
  order: ProductOrder
): TelegramInlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "-1 Qty", callback_data: fitCallbackData(`oq:${order.id}:-1`) },
        { text: `Qty: ${order.quantity}`, callback_data: fitCallbackData(`oq:${order.id}:0`) },
        { text: "+1 Qty", callback_data: fitCallbackData(`oq:${order.id}:+1`) },
      ],
      [
        { text: "Ganti Tipe HP", callback_data: fitCallbackData(`oc:${order.id}:0`) },
      ],
      [
        { text: "Konfirmasi & Ambil Stok", callback_data: fitCallbackData(`ok:${order.id}`) },
        { text: "Batal", callback_data: fitCallbackData(`no:${order.id}`) },
      ],
    ],
  };
}

export function orderConfirmedReceiptMessage(
  order: ProductOrder,
  stockItem: StockItem
): string {
  const skuPart = order.product_sku
    ? `\n• SKU: <code>${escapeHtml(order.product_sku)}</code>`
    : "";
  const prev = order.previous_stock ?? stockItem.total_stock + order.quantity;
  return (
    `<b>Pesanan Dikonfirmasi &amp; Stok Diambil</b>\n\n` +
    `• ID Pesanan: <code>${escapeHtml(order.id)}</code>\n` +
    `• Produk: <b>${escapeHtml(order.product_motif)}</b>${skuPart}\n` +
    `• Tipe HP: <b>${escapeHtml(order.model)}</b>\n` +
    `• Jumlah diambil: <b>-${order.quantity} unit</b>\n` +
    `• Stok sebelum: ${prev} unit\n` +
    `• Sisa stok sekarang: <b>${stockItem.total_stock} unit</b> (${stockLabel(stockItem.total_stock)})\n` +
    `• Kanal: ${order.channel === "telegram" ? "Telegram" : "Web"}\n` +
    buyerLines(order) +
    `\n<i>Data stok D1, web monitoring, dan bot Telegram telah diperbarui otomatis.</i>`
  );
}

function buyerLines(order: ProductOrder): string {
  if (!order.customer_name && !order.contact && !order.address && !order.design_brief) return "";
  return (
    `\n<b>Data Pembeli</b>\n` +
    (order.customer_name ? `• Nama: ${escapeHtml(order.customer_name)}\n` : "") +
    (order.contact ? `• Kontak: <code>${escapeHtml(order.contact)}</code>\n` : "") +
    (order.address ? `• Alamat: ${escapeHtml(order.address)}\n` : "") +
    (order.note ? `• Catatan: ${escapeHtml(order.note)}\n` : "") +
    customDesignLines(order)
  );
}

/** Artwork details, shown only for custom casing orders. */
export function customDesignLines(order: ProductOrder): string {
  if (!order.design_id && !order.design_brief) return "";
  return (
    `• <b>Casing Custom</b> — desain dikirim pelanggan\n` +
    (order.design_brief ? `• Keterangan desain: ${escapeHtml(order.design_brief)}\n` : "") +
    (order.design_id ? `• ID desain: <code>${escapeHtml(order.design_id)}</code>\n` : "")
  );
}

/** Step 1 of the Telegram custom flow: ask for the artwork. */
export function customAskDesignMessage(order: ProductOrder): string {
  return (
    `<b>Casing Custom — Kirim Gambar Desain</b>\n\n` +
    `• ID Pesanan: <code>${escapeHtml(order.id)}</code>\n` +
    `• Tipe HP: <b>${escapeHtml(order.model || "Belum dipilih")}</b>\n` +
    `• Jumlah: <b>${order.quantity} unit</b>\n\n` +
    `Sekarang <b>kirim foto atau gambar desainnya</b> ke chat ini (PNG, JPG, atau WebP, maksimal 3 MB).\n` +
    `Tulis keterangan desain di <b>caption</b> foto, misal: "gambar di tengah, tepi hitam".\n\n` +
    `Setelah gambar masuk, saya kirim konfirmasi pesanannya.`
  );
}

/** Step 2 of the Telegram custom flow: artwork received. */
export function customDesignSavedMessage(order: ProductOrder): string {
  return (
    `<b>Gambar desain diterima.</b>\n\n` +
    `• ID Pesanan: <code>${escapeHtml(order.id)}</code>\n` +
    customDesignLines(order) +
    `\nLanjut pilih tipe HP dan jumlah di pesan konfirmasi di bawah.`
  );
}

/** Reply when a photo arrives but no custom order is waiting for it. */
export function customDesignNoOrderMessage(): string {
  return (
    `Gambarnya sudah saya terima, tapi belum ada pesanan custom yang menunggu desain.\n\n` +
    `Ketik <code>/custom</code> dulu untuk membuka pesanan casing custom, lalu kirim ulang gambarnya.`
  );
}

export function webOrderAdminMessage(order: ProductOrder, stockItem: StockItem): string {
  const skuPart = order.product_sku ? ` (<code>${escapeHtml(order.product_sku)}</code>)` : "";
  return (
    `🛒 <b>Pesanan Web Baru - Menunggu Persetujuan</b>\n\n` +
    `• ID Pesanan: <code>${escapeHtml(order.id)}</code>\n` +
    `• Produk: <b>${escapeHtml(order.product_motif)}</b>${skuPart}\n` +
    `• Tipe HP: <b>${escapeHtml(order.model)}</b> × ${order.quantity}\n` +
    `• Stok saat ini: ${stockItem.total_stock} unit\n` +
    buyerLines(order) +
    `\nStok baru dipotong setelah kamu tekan <b>Setujui</b>.\n` +
    `Semua pesanan: https://rag-tele.vercel.app/monitor#pesanan`
  );
}

export function lowStockAlertMessage(model: string, total: number): string {
  return (
    (total <= 0
      ? `🚨 <b>Stok Habis: ${escapeHtml(model)}</b>\n\n`
      : `⚠️ <b>Stok Hampir Habis: ${escapeHtml(model)}</b>\n\n`) +
    `Sisa sekarang: <b>${total} unit</b>.\nTambah stok langsung dengan tombol di bawah atau <code>/tambah ${escapeHtml(model)} 10</code>.`
  );
}

export function restockKeyboard(model: string): TelegramInlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "+5", callback_data: fitCallbackData(`sa:+5:${model}`) },
        { text: "+10", callback_data: fitCallbackData(`sa:+10:${model}`) },
        { text: "+20", callback_data: fitCallbackData(`sa:+20:${model}`) },
      ],
    ],
  };
}

export function webOrderAdminKeyboard(order: ProductOrder): TelegramInlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: "Setujui & Ambil Stok", callback_data: fitCallbackData(`ok:${order.id}`) },
        { text: "Tolak", callback_data: fitCallbackData(`no:${order.id}`) },
      ],
    ],
  };
}

export function orderCancelledMessage(order: ProductOrder): string {
  return (
    `<b>Pesanan Dibatalkan</b>\n` +
    `• ID Pesanan: <code>${escapeHtml(order.id)}</code>\n` +
    `• Produk: ${escapeHtml(order.product_motif)}\n\n` +
    `Stok gudang tidak berubah.`
  );
}
