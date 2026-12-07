import {
  Env,
  ProductOrder,
  StockMap,
  TelegramMessage,
  TelegramUpdate,
  TelegramUser,
} from "./types";
import { TelegramBot } from "./telegram";
import {
  adminChatIds,
  createAdminInvite,
  envAdminIds,
  isTelegramAdmin,
  listDbAdmins,
  MAX_FAILS_GLOBAL,
  redeemAdminInvite,
  removeDbAdmin,
} from "./tg-admin";
import {
  processRagQuery,
  getAllRagDocuments,
  syncStockVectors,
  findMatchingStock,
  findProductByIdOrSku,
  searchProducts,
  productMotif,
  listCatalogMotifsPage,
  getAllCatalogMotifs,
  getTotalUniqueMotifCount,
  formatCatalogPageAnswer,
  normalizeBrandFilter,
  extractMotifTokens,
} from "./rag";
import {
  welcomeMessage,
  helpMessage,
  promptsMenuMessage,
  stockSummaryMessage,
  parseStockCommandArgs,
  stockActionUsageMessage,
  stockDetailMessage,
  stockUpdatedMessage,
  stockQuickKeyboard,
  ragReplyKeyboard,
  catalogPaginationKeyboard,
  buildAllMotifChunks,
  orderModelPickerMessage,
  orderModelPickerKeyboard,
  orderConfirmationMessage,
  orderConfirmationKeyboard,
  orderConfirmedReceiptMessage,
  orderCancelledMessage,
  customAskDesignMessage,
  customDesignSavedMessage,
  customDesignNoOrderMessage,
  webOrderAdminMessage,
  webOrderAdminKeyboard,
  lowStockAlertMessage,
  restockKeyboard,
  escapeHtml,
} from "./telegram-text";
import {
  adjustStock,
  addStockModel,
  cancelOrder,
  confirmOrderAndDeductStock,
  createPendingOrder,
  ensureStockDb,
  getOrder,
  getStockHistory,
  getStockMap,
  listRecentOrders,
  listStock,
  mapProductVarsToStockModels,
  resolveStockModel,
  summariseStock,
  updatePendingOrder,
  saveCustomDesign,
  getCustomDesign,
  findCustomOrderAwaitingDesign,
  attachDesignToOrder,
  CUSTOM_MOTIF_LABEL,
  MAX_DESIGN_BYTES,
  ALLOWED_DESIGN_MIME,
} from "./stock";
import indexHtml from "../web/index.html";
import monitorHtml from "../web/monitor.html";
import promptLabHtml from "../web/prompts.html";
import agentUiCss from "../web/assets/agent-ui.css";
// @ts-ignore - Wrangler imports this file as a text asset.
import agentUiJs from "../web/assets/agent-ui.js";
import {
  PROMPT_ENTRIES,
  PromptId,
  runPrompt,
} from "./prompts";
import knowledgeBase from "../data/knowledge_base_compact.json";

function json(data: unknown, status: number = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
}

interface AdminCheck {
  ok: boolean;
  actor: string;
  response?: Response;
}

/**
 * Protect the monitoring dashboard and stock mutations with HTTP Basic Auth.
 * When ADMIN_PASSWORD is not configured, only local development (localhost /
 * 127.0.0.1) is allowed. Production requires the ADMIN_PASSWORD secret.
 */
function checkAdmin(request: Request, env: Env): AdminCheck {
  const url = new URL(request.url);
  const isLocal =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "::1" ||
    url.hostname.endsWith(".localhost");

  if (!env.ADMIN_PASSWORD) {
    if (isLocal) return { ok: true, actor: "local-dev" };
    return {
      ok: false,
      actor: "",
      response: new Response(
        "Monitoring belum aktif. Set secret ADMIN_PASSWORD terlebih dahulu:\n" +
          "npx wrangler secret put ADMIN_PASSWORD",
        {
          status: 503,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "no-store",
          },
        }
      ),
    };
  }

  const header = request.headers.get("Authorization") || "";
  if (!header.startsWith("Basic ")) {
    return {
      ok: false,
      actor: "",
      response: new Response(JSON.stringify({ error: "Authentication required" }), {
        status: 401,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*",
        },
      }),
    };
  }

  try {
    const decoded = atob(header.slice(6));
    const separator = decoded.indexOf(":");
    const user = separator >= 0 ? decoded.slice(0, separator) : decoded;
    const password = separator >= 0 ? decoded.slice(separator + 1) : "";
    const expectedUser = env.ADMIN_USER || "admin";
    if (user === expectedUser && password === env.ADMIN_PASSWORD) {
      return { ok: true, actor: user };
    }
  } catch {
    // fall through to 401
  }

  return {
    ok: false,
    actor: "",
    response: new Response(JSON.stringify({ error: "Invalid username or password" }), {
      status: 401,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    }),
  };
}

function telegramActorName(from?: TelegramUser): string {
  if (!from) return "tg-user";
  if (from.username) return `tg:@${from.username}`.slice(0, 80);
  const full = [from.first_name, from.last_name].filter(Boolean).join(" ").trim();
  return `tg:${full || "user"} (${from.id})`.slice(0, 80);
}

// Web orders carry buyer data and deduct stock on approval: only listed admins may act on them.
// Telegram orders: only the chat that created them, or an admin.
async function canActOnOrder(
  env: Env,
  orderId: string,
  from: TelegramUser | undefined,
  chatId: number | string
): Promise<boolean> {
  if (await isTelegramAdmin(from, env)) return true;
  const order = await getOrder(env, orderId);
  if (!order) return true; // later steps answer "not found"
  return order.channel === "telegram" && order.chat_id === String(chatId);
}

// B: tell every admin when a model drops to "almost out" (<=5) or to 0.
function notifyLowStockInBackground(
  ctx: ExecutionContext,
  env: Env,
  model: string,
  previous: number,
  current: number
): void {
  const crossed = (previous > 5 && current <= 5) || (previous > 0 && current === 0);
  if (!crossed || !env.TELEGRAM_BOT_TOKEN) return;
  const bot = new TelegramBot(env.TELEGRAM_BOT_TOKEN);
  ctx.waitUntil(
    adminChatIds(env)
      .then((ids) =>
        Promise.all(
          ids.map((id) =>
            bot.sendMessage(id, lowStockAlertMessage(model, current), {
              parse_mode: "HTML",
              reply_markup: restockKeyboard(model),
            })
          )
        )
      )
      .catch((e) => console.warn("Low stock notify failed:", e))
  );
}

function getOrderSelectableModels(
  order: ProductOrder,
  stockMap: StockMap
): string[] {
  let models: string[] = [];
  if (order.product_id) {
    const product = findProductByIdOrSku(order.product_id);
    if (product && product.vars && product.vars.length > 0) {
      models = mapProductVarsToStockModels(product.vars, stockMap);
    }
  }
  if (models.length === 0) {
    models = Object.keys(stockMap);
  }
  return models.sort((a, b) => {
    const sa = stockMap[a]?.total_stock ?? 0;
    const sb = stockMap[b]?.total_stock ?? 0;
    if ((sa > 0) !== (sb > 0)) return sa > 0 ? -1 : 1;
    return a.localeCompare(b);
  });
}

function syncVectorsInBackground(
  ctx: ExecutionContext,
  env: Env,
  model?: string
): void {
  ctx.waitUntil(
    (async () => {
      try {
        const stockMap = await getStockMap(env);
        await syncStockVectors(env, stockMap, model);
      } catch (err) {
        console.warn("Background Vectorize sync failed:", err);
      }
    })()
  );
}

async function editOrReplyMessage(
  bot: TelegramBot,
  chatId: number | string,
  message: TelegramMessage | undefined,
  text: string,
  replyMarkup?: any
): Promise<void> {
  if (message && message.message_id) {
    if (message.text !== undefined) {
      await bot.editMessageText(chatId, message.message_id, text, {
        parse_mode: "HTML",
        reply_markup: replyMarkup,
      });
      return;
    }
    if (message.caption !== undefined && text.length <= 1000) {
      await bot.editMessageCaption(chatId, message.message_id, text, {
        parse_mode: "HTML",
        reply_markup: replyMarkup,
      });
      return;
    }
  }
  await bot.sendMessage(chatId, text, {
    parse_mode: "HTML",
    reply_markup: replyMarkup,
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // 1. CORS Preflight
    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Telegram-Bot-Api-Secret-Token",
        },
      });
    }

    // 2. Telegram Webhook Endpoint (POST /webhook)
    if (url.pathname === "/webhook" && request.method === "POST") {
      // Without the secret anyone could POST a fake update with an admin's user id.
      if (!env.TELEGRAM_SECRET_TOKEN) {
        console.error("TELEGRAM_SECRET_TOKEN is not configured");
        return new Response("Webhook secret missing", { status: 503 });
      }
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TELEGRAM_SECRET_TOKEN) {
        return new Response("Unauthorized", { status: 403 });
      }

      if (!env.TELEGRAM_BOT_TOKEN) {
        console.error("TELEGRAM_BOT_TOKEN is not configured");
        return new Response("Bot token missing", { status: 500 });
      }

      try {
        const update: TelegramUpdate = await request.json();
        const bot = new TelegramBot(env.TELEGRAM_BOT_TOKEN);

        // 2a. Handle Inline Keyboard Callback Queries
        if (update.callback_query) {
          const cq = update.callback_query;
          const data = String(cq.data || "");
          const chatId = cq.message?.chat.id ?? cq.from.id;
          const actor = telegramActorName(cq.from);

          // Quick stock adjust: sa:<delta>:<model>
          if (data.startsWith("sa:")) {
            if (!(await isTelegramAdmin(cq.from, env))) {
              await bot.answerCallbackQuery(
                cq.id,
                `Akses ubah stok khusus admin (ID Anda: ${cq.from.id}).`,
                true
              );
              return new Response("OK");
            }
            const rest = data.slice(3);
            const sep = rest.indexOf(":");
            const delta = sep >= 0 ? parseInt(rest.slice(0, sep), 10) : 0;
            const model = sep >= 0 ? rest.slice(sep + 1) : "";
            if (!model || !Number.isFinite(delta) || delta === 0) {
              await bot.answerCallbackQuery(cq.id, "Data tombol tidak valid.", true);
              return new Response("OK");
            }

            try {
              const res = await adjustStock(env, model, {
                delta,
                note: "Aksi cepat bot Telegram",
                actor,
                preventNegative: delta < 0,
              });
              if (!res) {
                await bot.answerCallbackQuery(cq.id, "Tipe tidak ditemukan di D1.", true);
                return new Response("OK");
              }
              syncVectorsInBackground(ctx, env, model);
              if (res.mutation) notifyLowStockInBackground(ctx, env, model, res.mutation.previous_stock, res.item.total_stock);
              const deltaStr = delta > 0 ? `+${delta}` : String(delta);
              await bot.answerCallbackQuery(
                cq.id,
                `${model}: ${deltaStr} -> ${res.item.total_stock} unit`
              );
              const prevStock = res.mutation
                ? res.mutation.previous_stock
                : res.item.total_stock;
              const updatedText = stockUpdatedMessage(
                res.item,
                res.mutation ? res.mutation.delta : 0,
                prevStock,
                "Aksi cepat bot Telegram",
                actor
              );
              const isStockCard = Boolean(
                cq.message?.text &&
                  /^(Stok Casing|Stok Ditambahkan|Stok Dikurangi)/.test(cq.message.text)
              );
              if (isStockCard) {
                await editOrReplyMessage(
                  bot,
                  chatId,
                  cq.message,
                  updatedText,
                  stockQuickKeyboard(model)
                );
              } else {
                await bot.sendMessage(chatId, updatedText, {
                  parse_mode: "HTML",
                  reply_markup: stockQuickKeyboard(model),
                });
              }
            } catch (adjErr: any) {
              await bot.answerCallbackQuery(
                cq.id,
                String(adjErr?.message || "Gagal memperbarui stok."),
                true
              );
            }
            return new Response("OK");
          }

          // Pick product from RAG result: pp:<productId>[:<defaultModel>]
          if (data.startsWith("pp:")) {
            const rest = data.slice(3);
            const sep = rest.indexOf(":");
            const productId = sep >= 0 ? rest.slice(0, sep) : rest;
            const rawDefaultModel = sep >= 0 ? rest.slice(sep + 1) : "";
            const product = findProductByIdOrSku(productId);
            if (!product) {
              await bot.answerCallbackQuery(cq.id, "Produk tidak ditemukan di katalog.", true);
              return new Response("OK");
            }

            const stockMap = await getStockMap(env);
            const defaultModel =
              rawDefaultModel && stockMap[rawDefaultModel] ? rawDefaultModel : "";
            const order = await createPendingOrder(env, {
              channel: "telegram",
              chatId: String(chatId),
              actor,
              productId: product.id,
              productSku: product.sku,
              productMotif: productMotif(product.name),
              productCover: product.cover,
              model: defaultModel,
              quantity: 1,
            });

            await bot.answerCallbackQuery(cq.id, `Produk dipilih: ${order.product_motif}`);
            if (order.model && stockMap[order.model]) {
              await bot.sendMessage(
                chatId,
                orderConfirmationMessage(order, stockMap[order.model]),
                {
                  parse_mode: "HTML",
                  reply_markup: orderConfirmationKeyboard(order),
                }
              );
            } else {
              const models = getOrderSelectableModels(order, stockMap);
              await bot.sendMessage(
                chatId,
                orderModelPickerMessage(order, models.length),
                {
                  parse_mode: "HTML",
                  reply_markup: orderModelPickerKeyboard(order, models, stockMap, 0),
                }
              );
            }
            return new Response("OK");
          }

          // Pick custom casing for a specific stock model: pc:<model>
          if (data.startsWith("pc:")) {
            const model = data.slice(3);
            const stockMap = await getStockMap(env);
            if (!stockMap[model]) {
              await bot.answerCallbackQuery(cq.id, "Tipe tidak ditemukan di D1.", true);
              return new Response("OK");
            }
            const order = await createPendingOrder(env, {
              channel: "telegram",
              chatId: String(chatId),
              actor,
              productMotif: CUSTOM_MOTIF_LABEL,
              model,
              quantity: 1,
            });
            await bot.answerCallbackQuery(cq.id, `Casing custom untuk ${model}`);
            // The artwork must arrive before confirmation, so ask for the photo
            // first; the pending order row (empty design_id) is the flow state.
            await bot.sendMessage(chatId, customAskDesignMessage(order), {
              parse_mode: "HTML",
            });
            return new Response("OK");
          }

          // Select model for pending order: om:<orderId>:<model>
          if (data.startsWith("om:")) {
            const rest = data.slice(3);
            const sep = rest.indexOf(":");
            const orderId = sep >= 0 ? rest.slice(0, sep) : "";
            const model = sep >= 0 ? rest.slice(sep + 1) : "";
            const stockMap = await getStockMap(env);
            if (!orderId || !model || !stockMap[model]) {
              await bot.answerCallbackQuery(cq.id, "Tipe HP tidak valid.", true);
              return new Response("OK");
            }
            const updated = await updatePendingOrder(env, orderId, { model });
            if (!updated || updated.status !== "pending") {
              await bot.answerCallbackQuery(cq.id, "Pesanan sudah diproses atau tidak ditemukan.", true);
              return new Response("OK");
            }
            await bot.answerCallbackQuery(cq.id, `Tipe dipilih: ${model}`);
            await editOrReplyMessage(
              bot,
              chatId,
              cq.message,
              orderConfirmationMessage(updated, stockMap[model]),
              orderConfirmationKeyboard(updated)
            );
            return new Response("OK");
          }

          // Change / paginate model picker for pending order: oc:<orderId>:<page>
          if (data.startsWith("oc:")) {
            const parts = data.split(":");
            const orderId = parts[1] || "";
            const page = Math.max(0, parseInt(parts[2] || "0", 10) || 0);
            const order = await getOrder(env, orderId);
            if (!order || order.status !== "pending") {
              await bot.answerCallbackQuery(cq.id, "Pesanan tidak aktif.", true);
              return new Response("OK");
            }
            const stockMap = await getStockMap(env);
            const models = getOrderSelectableModels(order, stockMap);
            await bot.answerCallbackQuery(cq.id);
            await editOrReplyMessage(
              bot,
              chatId,
              cq.message,
              orderModelPickerMessage(order, models.length),
              orderModelPickerKeyboard(order, models, stockMap, page)
            );
            return new Response("OK");
          }

          // Change quantity for pending order: oq:<orderId>:<delta>
          if (data.startsWith("oq:")) {
            const parts = data.split(":");
            const orderId = parts[1] || "";
            const delta = parseInt(parts[2] || "0", 10) || 0;
            if (delta === 0) {
              await bot.answerCallbackQuery(cq.id, "Gunakan tombol -1 atau +1 Qty.");
              return new Response("OK");
            }
            const order = await getOrder(env, orderId);
            if (!order || order.status !== "pending") {
              await bot.answerCallbackQuery(cq.id, "Pesanan tidak aktif.", true);
              return new Response("OK");
            }
            const stockMap = await getStockMap(env);
            const avail = order.model ? stockMap[order.model]?.total_stock ?? 0 : 99;
            const maxQty = Math.max(1, avail);
            const nextQty = Math.max(1, Math.min(maxQty, order.quantity + delta));
            const updated = await updatePendingOrder(env, orderId, { quantity: nextQty });
            if (!updated) {
              await bot.answerCallbackQuery(cq.id, "Gagal mengubah jumlah.", true);
              return new Response("OK");
            }
            await bot.answerCallbackQuery(cq.id, `Jumlah: ${updated.quantity} unit`);
            await editOrReplyMessage(
              bot,
              chatId,
              cq.message,
              orderConfirmationMessage(updated, updated.model ? stockMap[updated.model] || null : null),
              orderConfirmationKeyboard(updated)
            );
            return new Response("OK");
          }

          // Confirm order & deduct stock: ok:<orderId>
          if (data.startsWith("ok:")) {
            const orderId = data.slice(3);
            if (!(await canActOnOrder(env, orderId, cq.from, chatId))) {
              await bot.answerCallbackQuery(cq.id, "Pesanan ini hanya bisa diproses pemesan atau admin.", true);
              return new Response("OK");
            }
            const res = await confirmOrderAndDeductStock(env, orderId, { actor });
            if (!res.ok) {
              await bot.answerCallbackQuery(cq.id, res.error, true);
              return new Response("OK");
            }
            syncVectorsInBackground(ctx, env, res.item.model);
            notifyLowStockInBackground(ctx, env, res.item.model, res.mutation.previous_stock, res.item.total_stock);
            await bot.answerCallbackQuery(
              cq.id,
              `Terkonfirmasi! Stok ${res.item.model} tersisa ${res.item.total_stock} unit.`
            );
            await editOrReplyMessage(
              bot,
              chatId,
              cq.message,
              orderConfirmedReceiptMessage(res.order, res.item)
            );
            return new Response("OK");
          }

          // Paginate motif catalog: mf:<brand>:<page>:<qTok>
          if (data.startsWith("mf:")) {
            const parts = data.split(":");
            const rawBrand = parts[1] || "all";
            const page = Math.max(1, parseInt(parts[2] || "1", 10) || 1);
            const qTok = parts.slice(3).join(":").trim();
            const brand = normalizeBrandFilter(rawBrand);
            const stockMap = await getStockMap(env);
            const catalog = listCatalogMotifsPage({
              brand,
              query: qTok,
              page,
              pageSize: 25,
              stockMap,
              mode: qTok ? "search" : "all",
            });
            await bot.answerCallbackQuery(
              cq.id,
              `Halaman ${catalog.page}/${catalog.totalPages} (${catalog.totalMotifs} motif)`
            );
            await editOrReplyMessage(
              bot,
              chatId,
              cq.message,
              formatCatalogPageAnswer(catalog, [], { isTelegram: true }),
              catalogPaginationKeyboard(catalog)
            );
            return new Response("OK");
          }

          // Multi-message full motif delivery: mfa:<brand>:<startChunk>:<qTok>
          if (data.startsWith("mfa:")) {
            const parts = data.split(":");
            const rawBrand = parts[1] || "all";
            const startChunk = Math.max(0, parseInt(parts[2] || "0", 10) || 0);
            const qTok = parts.slice(3).join(":").trim();
            const brand = normalizeBrandFilter(rawBrand);
            const stockMap = await getStockMap(env);
            const allMotifs = getAllCatalogMotifs({ brand, query: qTok, stockMap });
            const chunks = buildAllMotifChunks(allMotifs, brand, qTok, 3750);

            if (startChunk >= chunks.length) {
              await bot.answerCallbackQuery(cq.id, "Seluruh motif sudah dikirim.");
              return new Response("OK");
            }

            // Send up to 10 sequential messages per click to stay well inside
            // Worker subrequest & Telegram rate limits, with a continue button if more remain.
            const MAX_MSGS_PER_BATCH = 10;
            const endChunk = Math.min(chunks.length, startChunk + MAX_MSGS_PER_BATCH);
            await bot.answerCallbackQuery(
              cq.id,
              `Mengirim bagian ${startChunk + 1}-${endChunk} dari ${chunks.length}...`
            );

            for (let i = startChunk; i < endChunk; i++) {
              const isBatchEnd = i === endChunk - 1;
              const hasMore = endChunk < chunks.length;
              const nextMarkup =
                isBatchEnd && hasMore
                  ? {
                      inline_keyboard: [
                        [
                          {
                            text: `Lanjut Kirim Bagian ${endChunk + 1}-${chunks.length}`,
                            callback_data: `mfa:${rawBrand}:${endChunk}:${qTok}`.slice(0, 64),
                          },
                        ],
                      ],
                    }
                  : undefined;

              await bot.sendMessage(chatId, chunks[i], {
                parse_mode: "HTML",
                reply_markup: nextMarkup,
              });
            }
            return new Response("OK");
          }

          // Cancel order: no:<orderId>
          if (data.startsWith("no:")) {
            const orderId = data.slice(3);
            if (!(await canActOnOrder(env, orderId, cq.from, chatId))) {
              await bot.answerCallbackQuery(cq.id, "Pesanan ini hanya bisa diproses pemesan atau admin.", true);
              return new Response("OK");
            }
            const cancelled = await cancelOrder(env, orderId);
            if (cancelled && cancelled.status !== "cancelled") {
              await bot.answerCallbackQuery(cq.id, `Pesanan sudah ${cancelled.status}, tidak bisa dibatalkan.`, true);
              return new Response("OK");
            }
            await bot.answerCallbackQuery(cq.id, "Pesanan dibatalkan.");
            if (cancelled) {
              await editOrReplyMessage(
                bot,
                chatId,
                cq.message,
                orderCancelledMessage(cancelled)
              );
            }
            return new Response("OK");
          }

          await bot.answerCallbackQuery(cq.id);
          return new Response("OK");
        }

        // 2b. Handle Text Messages & Slash Commands
        const message = update.message || update.edited_message;

        // 2b-0. Custom casing artwork. A photo (or an image sent as a file)
        // attaches itself to the pending custom order of this chat, because a
        // Worker cannot hold session state between updates.
        if (message && (message.photo?.length || message.document)) {
          const chatId = message.chat.id;
          const docMime = String(message.document?.mime_type || "").toLowerCase();
          const isImageDoc = message.document && ALLOWED_DESIGN_MIME.includes(docMime);
          if (message.photo?.length || isImageDoc) {
            const order = await findCustomOrderAwaitingDesign(env, chatId);
            if (!order) {
              await bot.sendMessage(chatId, customDesignNoOrderMessage(), { parse_mode: "HTML" });
              return new Response("OK");
            }

            // Telegram photos arrive smallest-first; the last entry is the
            // highest resolution, which is what the printer needs.
            const largest = message.photo?.length
              ? message.photo[message.photo.length - 1]
              : null;
            const design = await saveCustomDesign(env, {
              source: "telegram",
              fileName: message.document?.file_name || "desain-telegram.jpg",
              mimeType: isImageDoc ? docMime : "image/jpeg",
              byteSize: largest?.file_size || message.document?.file_size || 0,
              telegramFileId: largest?.file_id || message.document!.file_id,
            });

            const caption = String(message.caption || "").trim().slice(0, 500);
            const withBrief =
              caption.length >= 5
                ? (await updatePendingOrder(env, order.id, { designBrief: caption })) || order
                : order;
            const attached = (await attachDesignToOrder(env, withBrief.id, design.id)) || {
              ...withBrief,
              design_id: design.id,
            };

            const stockMap = await getStockMap(env);
            await bot.sendMessage(chatId, customDesignSavedMessage(attached), {
              parse_mode: "HTML",
            });
            if (attached.model && stockMap[attached.model]) {
              await bot.sendMessage(
                chatId,
                orderConfirmationMessage(attached, stockMap[attached.model]),
                { parse_mode: "HTML", reply_markup: orderConfirmationKeyboard(attached) }
              );
            } else {
              const models = getOrderSelectableModels(attached, stockMap);
              await bot.sendMessage(chatId, orderModelPickerMessage(attached, models.length), {
                parse_mode: "HTML",
                reply_markup: orderModelPickerKeyboard(attached, models, stockMap, 0),
              });
            }
            return new Response("OK");
          }
        }

        if (message && message.text) {
          const chatId = message.chat.id;
          const actor = telegramActorName(message.from);
          const rawQuery = message.text.trim();
          const commandMatch = rawQuery.match(/^(\/[a-zA-Z0-9_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/);
          const command = commandMatch ? commandMatch[1].toLowerCase() : "";
          const commandArgs = commandMatch && commandMatch[2] ? commandMatch[2].trim() : "";
          let query = rawQuery;

          // Handle Telegram Slash Commands
          // A: become a Telegram admin with a one-time code from the admin page.
          if (command === "/admin") {
            ctx.waitUntil(bot.deleteMessage(chatId, message.message_id));
            if (message.chat.type !== "private" || !message.from) {
              await bot.sendMessage(chatId, "Kode admin hanya bisa dipakai di chat pribadi dengan bot.");
              return new Response("OK");
            }
            if (await isTelegramAdmin(message.from, env)) {
              await bot.sendMessage(chatId, "Kamu sudah terdaftar sebagai admin.");
              return new Response("OK");
            }
            if (!commandArgs) {
              await bot.sendMessage(
                chatId,
                "Kirim <code>/admin KODE</code>. Kode dibuat di halaman admin (Admin Telegram → Buat kode), berlaku 10 menit, sekali pakai.",
                { parse_mode: "HTML" }
              );
              return new Response("OK");
            }
            const res = await redeemAdminInvite(env, message.from, commandArgs);
            if (res.ok) {
              await bot.sendMessage(
                chatId,
                "✅ <b>Akses admin aktif.</b>\nKamu sekarang bisa /tambah, /kurang, /setstok, menyetujui pesanan web, dan menerima notifikasi stok menipis.",
                { parse_mode: "HTML" }
              );
              const others = (await adminChatIds(env)).filter((id) => id !== String(message.from!.id));
              ctx.waitUntil(
                Promise.all(
                  others.map((id) =>
                    bot.sendMessage(id, `ℹ️ Admin baru ditambahkan: ${escapeHtml(telegramActorName(message.from))}`, { parse_mode: "HTML" })
                  )
                )
              );
              return new Response("OK");
            }
            const reply =
              res.reason === "locked"
                ? "⛔ Terlalu banyak percobaan gagal. Akun ini dikunci 1 jam."
                : res.reason === "closed"
                ? "⛔ Login admin sedang ditutup sementara karena banyak percobaan gagal. Coba lagi nanti."
                : res.failsLeft > 0
                ? `Kode salah atau kedaluwarsa. Sisa percobaan: ${res.failsLeft}.`
                : "⛔ Kode salah. Akun ini dikunci 1 jam.";
            await bot.sendMessage(chatId, reply);
            if (res.justClosed) {
              const ids = await adminChatIds(env);
              ctx.waitUntil(
                Promise.all(
                  ids.map((id) =>
                    bot.sendMessage(id, `🚨 ${MAX_FAILS_GLOBAL} percobaan kode admin gagal dalam 1 jam. Login admin bot ditutup sementara.`)
                  )
                )
              );
            }
            return new Response("OK");
          }

          if (command === "/start") {
            await bot.sendMessage(chatId, welcomeMessage(), { parse_mode: "HTML" });
            return new Response("OK");
          }

          if (command === "/help") {
            await bot.sendMessage(chatId, helpMessage(url.origin), { parse_mode: "HTML" });
            return new Response("OK");
          }

          const promptCommands: Record<string, PromptId> = {
            "/restock": "restock",
            "/normalisasi": "normalisasi",
            "/audit": "audit",
            "/extract": "extract",
            "/konsistensi": "konsistensi",
          };

          if (command === "/prompts" || command === "/prompt") {
            await bot.sendMessage(chatId, promptsMenuMessage(url.origin), {
              parse_mode: "HTML",
            });
            return new Response("OK");
          }

          if (promptCommands[command]) {
            ctx.waitUntil(bot.sendChatAction(chatId, "typing"));
            const stockMap = await getStockMap(env);
            const result = runPrompt(promptCommands[command], commandArgs, stockMap);
            if (result) {
              await bot.sendMessage(chatId, result.text, { parse_mode: "HTML" });
            } else {
              await bot.sendMessage(chatId, "Prompt tidak ditemukan.");
            }
            return new Response("OK");
          }

          // Stock add / subtract / set commands
          const isAddCmd = command === "/tambah" || command === "/addstok" || command === "/masuk";
          const isSubCmd = command === "/kurang" || command === "/ambil" || command === "/keluar";
          const isSetCmd = command === "/setstok";
          const isShorthandStockDelta =
            (command === "/stok" || command === "/stock") && /^[+-]\d+\s+/.test(commandArgs);

          if (isAddCmd || isSubCmd || isSetCmd || isShorthandStockDelta) {
            if (!(await isTelegramAdmin(message.from, env))) {
              await bot.sendMessage(
                chatId,
                `<b>Akses ditolak</b>\nPerubahan stok langsung hanya untuk admin terdaftar (ID Telegram Anda: <code>${message.from?.id ?? "-"}</code>).`,
                { parse_mode: "HTML" }
              );
              return new Response("OK");
            }

            const mode: "tambah" | "kurang" | "setstok" = isSetCmd
              ? "setstok"
              : isSubCmd || (isShorthandStockDelta && commandArgs.startsWith("-"))
              ? "kurang"
              : "tambah";

            if (!commandArgs) {
              await bot.sendMessage(chatId, stockActionUsageMessage(mode), {
                parse_mode: "HTML",
              });
              return new Response("OK");
            }

            const stockMap = await getStockMap(env);
            const parsed = parseStockCommandArgs(commandArgs, stockMap, {
              allowZero: mode === "setstok",
            });
            if (!parsed.ok) {
              await bot.sendMessage(
                chatId,
                stockActionUsageMessage(mode, parsed.error, parsed.candidates),
                { parse_mode: "HTML" }
              );
              return new Response("OK");
            }

            try {
              const defaultNote =
                mode === "tambah"
                  ? "Tambah stok via Telegram"
                  : mode === "kurang"
                  ? "Kurangi stok via Telegram"
                  : "Atur stok via Telegram";
              const res = await adjustStock(env, parsed.model, {
                delta:
                  mode === "tambah"
                    ? parsed.amount
                    : mode === "kurang"
                    ? -parsed.amount
                    : undefined,
                setStock: mode === "setstok" ? parsed.amount : undefined,
                note: parsed.note || defaultNote,
                actor,
                preventNegative: mode === "kurang",
              });

              if (!res) {
                await bot.sendMessage(
                  chatId,
                  `Tipe <b>${escapeHtml(parsed.model)}</b> tidak ditemukan di database D1.`,
                  { parse_mode: "HTML" }
                );
                return new Response("OK");
              }

              syncVectorsInBackground(ctx, env, parsed.model);
              if (res.mutation) notifyLowStockInBackground(ctx, env, parsed.model, res.mutation.previous_stock, res.item.total_stock);
              const prevStock = res.mutation
                ? res.mutation.previous_stock
                : res.item.total_stock;
              const delta = res.mutation ? res.mutation.delta : 0;
              await bot.sendMessage(
                chatId,
                stockUpdatedMessage(
                  res.item,
                  delta,
                  prevStock,
                  parsed.note || defaultNote,
                  actor
                ),
                {
                  parse_mode: "HTML",
                  reply_markup: stockQuickKeyboard(parsed.model),
                }
              );
            } catch (adjErr: any) {
              await bot.sendMessage(
                chatId,
                `<b>Gagal mengubah stok</b>\n${escapeHtml(adjErr?.message || adjErr)}`,
                { parse_mode: "HTML" }
              );
            }
            return new Response("OK");
          }

          // Custom casing order: /custom [tipe HP] [jumlah]
          if (command === "/custom") {
            const stockMap = await getStockMap(env);
            const qtyMatch = commandArgs.match(/(?:^|\s)(\d{1,3})\s*$/);
            const customQty = qtyMatch ? Math.max(1, Math.min(999, parseInt(qtyMatch[1], 10))) : 1;
            const modelText = qtyMatch
              ? commandArgs.slice(0, qtyMatch.index!).trim()
              : commandArgs.trim();
            let customModel = "";
            if (modelText) {
              const r = resolveStockModel(modelText, stockMap);
              if (r.kind === "exact") customModel = r.model;
            }

            const order = await createPendingOrder(env, {
              channel: "telegram",
              chatId: String(chatId),
              actor,
              productMotif: CUSTOM_MOTIF_LABEL,
              model: customModel,
              quantity: customQty,
            });
            await bot.sendMessage(chatId, customAskDesignMessage(order), { parse_mode: "HTML" });
            return new Response("OK");
          }

          // Product selection command: /pilih <sku/motif> | <tipe HP> | [qty]
          if (command === "/pilih" || command === "/pesan" || command === "/order") {
            if (!commandArgs) {
              await bot.sendMessage(
                chatId,
                `<b>Cara Pilih &amp; Konfirmasi Produk</b>\n\n` +
                  `Ketik nama motif/SKU beserta tipe HP:\n` +
                  `<code>/pilih IP-JPNGIRLART-0001 | iPhone 16 | 1</code>\n` +
                  `<code>/pilih Japan Girl | iPhone 15 Pro</code>\n` +
                  `Mau pakai gambar sendiri? Pakai <code>/custom iPhone 14 Pro 2</code>\n\n` +
                  `Atau cari motif lewat chat biasa, lalu tekan tombol <b>Pilih</b> di bawah balasan bot.`,
                { parse_mode: "HTML" }
              );
              return new Response("OK");
            }

            const stockMap = await getStockMap(env);
            let productPart = "";
            let modelPart = "";
            let qty = 1;

            if (commandArgs.includes("|")) {
              const parts = commandArgs.split("|").map((p) => p.trim());
              productPart = parts[0] || "";
              modelPart = parts[1] || "";
              if (parts[2] && /^\d+$/.test(parts[2])) {
                qty = Math.max(1, parseInt(parts[2], 10));
              }
            } else {
              const matchedModels = findMatchingStock(commandArgs, stockMap);
              if (matchedModels.length > 0) {
                modelPart = matchedModels[0].model;
              }
              productPart = commandArgs;
            }

            let resolvedModel = "";
            if (modelPart) {
              const r = resolveStockModel(modelPart, stockMap);
              if (r.kind === "exact") resolvedModel = r.model;
            }

            const isCustomReq = /\b(custom|polos|desain\s+sendiri)\b/i.test(productPart);
            const directProduct = findProductByIdOrSku(productPart);
            // Only search when the user actually named a motif. Without this
            // guard "/pilih iPhone 16" scored on the device words alone and
            // silently picked an unrelated motif for the customer.
            const hasMotifWords = extractMotifTokens(productPart).length > 0;
            const searchedProducts = directProduct
              ? [{ product: directProduct, score: 100 }]
              : hasMotifWords && !isCustomReq
              ? searchProducts(productPart, 1)
              : [];
            const picked = searchedProducts[0]?.product || null;

            if (!picked && !isCustomReq) {
              await bot.sendMessage(
                chatId,
                (hasMotifWords
                  ? `Produk <b>${escapeHtml(productPart)}</b> tidak ditemukan di katalog.\n`
                  : `Kakak belum menyebut motifnya, jadi saya tidak mau salah pilih.\n`) +
                  `Sebutkan motif atau SKU-nya, misal:\n` +
                  `<code>/pilih Japan Girl | ${escapeHtml(resolvedModel || modelPart || "iPhone 16")}</code>\n` +
                  `<code>/custom ${escapeHtml(resolvedModel || modelPart || "iPhone 16")}</code> — kirim gambar sendiri\n\n` +
                  `Atau ketik /motif untuk melihat seluruh pilihan motif, lalu tekan tombol <b>Pilih</b>.`,
                { parse_mode: "HTML" }
              );
              return new Response("OK");
            }

            const order = await createPendingOrder(env, {
              channel: "telegram",
              chatId: String(chatId),
              actor,
              productId: picked?.id || "",
              productSku: picked?.sku || "",
              productMotif: picked ? productMotif(picked.name) : CUSTOM_MOTIF_LABEL,
              productCover: picked?.cover || "",
              model: resolvedModel,
              quantity: qty,
            });

            // Custom casing has no catalog motif, so the artwork has to come
            // first: ask for the photo instead of jumping to confirmation.
            if (!picked) {
              await bot.sendMessage(chatId, customAskDesignMessage(order), { parse_mode: "HTML" });
              return new Response("OK");
            }

            if (order.model && stockMap[order.model]) {
              await bot.sendMessage(
                chatId,
                orderConfirmationMessage(order, stockMap[order.model]),
                {
                  parse_mode: "HTML",
                  reply_markup: orderConfirmationKeyboard(order),
                }
              );
            } else {
              const models = getOrderSelectableModels(order, stockMap);
              await bot.sendMessage(
                chatId,
                orderModelPickerMessage(order, models.length),
                {
                  parse_mode: "HTML",
                  reply_markup: orderModelPickerKeyboard(order, models, stockMap, 0),
                }
              );
            }
            return new Response("OK");
          }

          // Text fallback: /konfirmasi <orderId>
          if (command === "/konfirmasi" || command === "/confirm") {
            const orderId = commandArgs.split(/\s+/)[0] || "";
            if (!orderId) {
              await bot.sendMessage(
                chatId,
                `Sertakan ID pesanan, contoh: <code>/konfirmasi ORD-XXXXXX</code>`,
                { parse_mode: "HTML" }
              );
              return new Response("OK");
            }
            if (!(await canActOnOrder(env, orderId, message.from, chatId))) {
              await bot.sendMessage(chatId, "Pesanan ini hanya bisa dikonfirmasi pemesan atau admin.");
              return new Response("OK");
            }
            const res = await confirmOrderAndDeductStock(env, orderId, { actor });
            if (!res.ok) {
              await bot.sendMessage(
                chatId,
                `<b>Konfirmasi gagal</b>\n${escapeHtml(res.error)}`,
                { parse_mode: "HTML" }
              );
              return new Response("OK");
            }
            syncVectorsInBackground(ctx, env, res.item.model);
            notifyLowStockInBackground(ctx, env, res.item.model, res.mutation.previous_stock, res.item.total_stock);
            await bot.sendMessage(
              chatId,
              orderConfirmedReceiptMessage(res.order, res.item),
              { parse_mode: "HTML" }
            );
            return new Response("OK");
          }

          // Text fallback: /batal <orderId>
          if (command === "/batal" || command === "/cancel") {
            const orderId = commandArgs.split(/\s+/)[0] || "";
            if (!orderId) {
              await bot.sendMessage(
                chatId,
                `Sertakan ID pesanan, contoh: <code>/batal ORD-XXXXXX</code>`,
                { parse_mode: "HTML" }
              );
              return new Response("OK");
            }
            if (!(await canActOnOrder(env, orderId, message.from, chatId))) {
              await bot.sendMessage(chatId, "Pesanan ini hanya bisa dibatalkan pemesan atau admin.");
              return new Response("OK");
            }
            const cancelled = await cancelOrder(env, orderId);
            if (!cancelled) {
              await bot.sendMessage(
                chatId,
                `Pesanan <code>${escapeHtml(orderId)}</code> tidak ditemukan.`,
                { parse_mode: "HTML" }
              );
              return new Response("OK");
            }
            if (cancelled.status !== "cancelled") {
              await bot.sendMessage(chatId, `Pesanan ${cancelled.id} sudah ${cancelled.status}, tidak bisa dibatalkan.`);
              return new Response("OK");
            }
            await bot.sendMessage(chatId, orderCancelledMessage(cancelled), {
              parse_mode: "HTML",
            });
            return new Response("OK");
          }

          if (command === "/motif" || command === "/katalog" || command === "/motifs") {
            const stockMap = await getStockMap(env);
            const brand = normalizeBrandFilter(commandArgs);
            const remainingQuery = brand
              ? extractMotifTokens(commandArgs).join(" ")
              : commandArgs === "semua" || commandArgs === "all"
              ? ""
              : extractMotifTokens(commandArgs).join(" ");
            const catalog = listCatalogMotifsPage({
              brand,
              query: remainingQuery,
              page: 1,
              pageSize: 25,
              stockMap,
              mode: remainingQuery ? "search" : "all",
            });
            await bot.sendLongMessage(
              chatId,
              formatCatalogPageAnswer(catalog, [], { isTelegram: true }),
              {
                parse_mode: "HTML",
                reply_markup: catalogPaginationKeyboard(catalog),
              }
            );
            return new Response("OK");
          }

          if ((command === "/stok" || command === "/stock") && commandArgs) {
            const stockMap = await getStockMap(env);
            const resolved = resolveStockModel(commandArgs, stockMap);
            if (resolved.kind === "exact") {
              const item = stockMap[resolved.model];
              await bot.sendMessage(chatId, stockDetailMessage(item), {
                parse_mode: "HTML",
                reply_markup: stockQuickKeyboard(item.model),
              });
              return new Response("OK");
            }
            // Otherwise behave like a normal RAG question.
            query = `stok ${commandArgs}`;
          } else if (command === "/stok" || command === "/stock") {
            const stockItems = await listStock(env);
            await bot.sendMessage(chatId, stockSummaryMessage(stockItems), {
              parse_mode: "HTML",
            });
            return new Response("OK");
          }

          // Send typing indicator
          ctx.waitUntil(bot.sendChatAction(chatId, "typing"));

          // Process RAG Query (unified engine shared with Website)
          const ragResult = await processRagQuery(query, env, [], {
            isTelegram: true,
            catalogPageSize: 25,
          });
          const replyMarkup = ragReplyKeyboard(
            ragResult.matchedProducts,
            ragResult.matchedStocks,
            ragResult.catalog
          );

          // If top product has a photo URL, send photo with caption. Telegram caps
          // photo captions at 1024 chars, so long answers go via multi-message sendLongMessage.
          if (
            ragResult.topProductPhoto &&
            ragResult.topProductPhoto.startsWith("http") &&
            ragResult.answer.length <= 1000
          ) {
            await bot.sendPhoto(chatId, ragResult.topProductPhoto, ragResult.answer, {
              parse_mode: "HTML",
              reply_markup: replyMarkup,
            });
          } else {
            if (ragResult.topProductPhoto && ragResult.topProductPhoto.startsWith("http")) {
              await bot.sendPhoto(chatId, ragResult.topProductPhoto);
            }
            await bot.sendLongMessage(chatId, ragResult.answer, {
              parse_mode: "HTML",
              reply_markup: replyMarkup,
            });
          }
        }

        return new Response("OK", { status: 200 });
      } catch (err: any) {
        console.error("Webhook processing error:", err);
        return new Response("Internal Error", { status: 500 });
      }
    }

    // 3. REST API Endpoint (POST /api/chat) for testing queries
    if (url.pathname === "/api/chat" && request.method === "POST") {
      try {
        const body: any = await request.json();
        const query = (body.query || "").trim();
        if (!query) {
          return json({ error: "query is required" }, 400);
        }

        const history = Array.isArray(body.history) ? body.history : [];
        const catalogPage =
          typeof body.page === "number" && body.page >= 1 ? Math.round(body.page) : 1;
        const catalogPageSize =
          typeof body.pageSize === "number" && body.pageSize >= 1
            ? Math.min(200, Math.round(body.pageSize))
            : 20;
        const result = await processRagQuery(query, env, history, {
          catalogPage,
          catalogPageSize,
          isTelegram: false,
        });
        return json({ ok: true, query, ...result });
      } catch (err: any) {
        return json({ error: err.message }, 500);
      }
    }

    // 3b. Unified Motif Catalog API (GET /api/motifs) — shared by Website pagination & full listing
    if (url.pathname === "/api/motifs" && request.method === "GET") {
      try {
        const brand = normalizeBrandFilter(url.searchParams.get("brand") || "");
        const q = (url.searchParams.get("q") || "").trim();
        const allFlag = url.searchParams.get("all") === "1" || url.searchParams.get("all") === "true";
        const stockMap = await getStockMap(env);

        if (allFlag) {
          // The full list is ~400 KB and ~24 ms of CPU to build, and the
          // "Tampilkan Semua" button is one click away, so serve repeats from
          // the edge cache. Keyed on brand+q; 5 min is well under how often
          // the catalog (model.xlsx) actually changes.
          const cache = (caches as any).default;
          const cacheKey = new Request(
            `https://catalog.internal/motifs?brand=${encodeURIComponent(brand)}&q=${encodeURIComponent(q)}`,
            { method: "GET" }
          );
          const hit = cache ? await cache.match(cacheKey) : undefined;
          if (hit) return hit;

          const items = getAllCatalogMotifs({ brand, query: q, stockMap });
          const res = json({
            ok: true,
            mode: q ? "search" : "all",
            brand,
            query: q,
            page: 1,
            pageSize: items.length,
            totalPages: 1,
            totalMotifs: items.length,
            totalListings: (knowledgeBase as any).products.length,
            items,
          });
          res.headers.set("Cache-Control", "public, max-age=300");
          if (cache) ctx.waitUntil(cache.put(cacheKey, res.clone()));
          return res;
        }

        const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
        const pageSize = Math.min(
          200,
          Math.max(1, parseInt(url.searchParams.get("pageSize") || "24", 10) || 24)
        );
        const catalog = listCatalogMotifsPage({
          brand,
          query: q,
          page,
          pageSize,
          stockMap,
          mode: q ? "search" : "all",
        });
        return json({ ok: true, ...catalog });
      } catch (err: any) {
        return json({ ok: false, error: err.message }, 500);
      }
    }

    // 4. Prompt Lab API (Tahap 1)
    if (url.pathname === "/api/prompts" && request.method === "GET") {
      return json({ ok: true, entries: PROMPT_ENTRIES });
    }

    if (url.pathname === "/api/prompts/run" && request.method === "POST") {
      try {
        const body: any = await request.json();
        const id = String(body.id || "").trim();
        const input = typeof body.input === "string" ? body.input : "";
        const entry = PROMPT_ENTRIES.find((item) => item.id === id);
        if (!entry) {
          return json({ error: "Prompt tidak ditemukan. Gunakan id: restock, normalisasi, audit, extract, konsistensi." }, 400);
        }

        const stockMap = await getStockMap(env);
        const result = runPrompt(id, input, stockMap);
        if (!result) return json({ error: "Prompt gagal dijalankan." }, 500);

        return json({
          ok: true,
          id: result.entry.id,
          title: result.entry.title,
          technique: result.entry.technique,
          text: result.text,
          data: result.data,
        });
      } catch (err: any) {
        return json({ error: err.message }, 500);
      }
    }

    // 5. Sync documents into Cloudflare Vectorize (POST /api/sync-vectorize)
    if (url.pathname === "/api/sync-vectorize" && request.method === "POST") {
      const admin = checkAdmin(request, env);
      if (!admin.ok) return admin.response!;

      if (!env.VECTOR_INDEX || !env.AI) {
        return json(
          {
            error:
              "VECTOR_INDEX atau Workers AI binding tidak ditemukan di environment Worker.",
          },
          400
        );
      }

      try {
        const body: any = await request.json().catch(() => ({}));
        const batchIndex = typeof body.batchIndex === "number" ? body.batchIndex : 0;
        const batchSize = Math.min(
          100,
          Math.max(1, typeof body.batchSize === "number" ? body.batchSize : 25)
        );

        const stockMap = await getStockMap(env);
        const allDocs = getAllRagDocuments(stockMap);
        const totalDocs = allDocs.length;
        const totalBatches = Math.ceil(totalDocs / batchSize);

        const start = batchIndex * batchSize;
        const batch = allDocs.slice(start, start + batchSize);

        if (batch.length === 0) {
          return json({ ok: true, done: true, totalDocs, totalBatches });
        }

        const embeddingModel = env.EMBEDDING_MODEL || "@cf/baai/bge-m3";
        const texts = batch.map((d) => `${d.title}: ${d.text}`);
        const embedRes: any = await env.AI.run(embeddingModel, { text: texts });
        const vectorsData = embedRes.data || embedRes;

        const vectors = batch.map((doc, idx) => ({
          id: doc.id,
          values: vectorsData[idx],
          metadata: {
            type: doc.type,
            title: doc.title,
            text: doc.text.slice(0, 1000),
            ...doc.metadata,
          },
        }));

        await env.VECTOR_INDEX.upsert(vectors);

        return json({
          ok: true,
          batchIndex,
          totalBatches,
          count: vectors.length,
          totalDocs,
          done: batchIndex + 1 >= totalBatches,
        });
      } catch (err: any) {
        return json({ error: err.message }, 500);
      }
    }

    // 5. Metadata / Stats Endpoint (GET /api/stats)
    if (url.pathname === "/api/stats") {
      const stockItems = await listStock(env);
      const summary = summariseStock(stockItems);
      const stats = {
        totalStockModels: summary.totalModels,
        totalStockUnits: summary.totalUnits,
        lowStockModels: summary.lowModels,
        outOfStockModels: summary.outModels,
        totalProducts: (knowledgeBase as any).products.length,
        totalUniqueMotifs: getTotalUniqueMotifCount(),
        totalRagDocuments:
          summary.totalModels + 1 + (knowledgeBase as any).products.length,
        promptCount: PROMPT_ENTRIES.length,
        modelsSupported: [
          "iPhone 18 / 17 / 16 / 15 / 14 / 13 / 12 / 11 / X / XR / 7 Plus",
          "Samsung Galaxy Z Flip & Fold",
          "Samsung Galaxy S20 - S26 Ultra / Plus",
          "Vivo & Xiaomi/Redmi",
        ],
        hasWorkersAI: Boolean(env.AI),
        hasVectorize: Boolean(env.VECTOR_INDEX),
        hasDatabase: Boolean(env.DB),
        hasTelegramBotToken: Boolean(env.TELEGRAM_BOT_TOKEN),
      };
      return json(stats);
    }

    // 6. Stock API for the monitoring dashboard (admin only)
    if (url.pathname === "/api/stocks" && request.method === "GET") {
      const admin = checkAdmin(request, env);
      if (!admin.ok) return admin.response!;

      const dbReady = await ensureStockDb(env);
      const items = await listStock(env);
      return json({
        ok: true,
        source: dbReady ? "d1" : "seed",
        summary: summariseStock(items),
        items,
      });
    }

    if (url.pathname === "/api/stocks" && request.method === "POST") {
      const admin = checkAdmin(request, env);
      if (!admin.ok) return admin.response!;

      try {
        const body: any = await request.json();
        const model = typeof body.model === "string" ? body.model.trim() : "";
        const totalStock = Number(body.total_stock);

        if (!model) return json({ error: "Nama tipe wajib diisi." }, 400);
        if (!Number.isFinite(totalStock) || totalStock < 0) {
          return json({ error: "Stok awal harus berupa angka ≥ 0." }, 400);
        }

        const result = await addStockModel(env, model, totalStock, admin.actor);
        if ("error" in result) return json({ error: result.error }, 409);

        let vectorSynced = false;
        try {
          const stockMap = await getStockMap(env);
          vectorSynced = await syncStockVectors(env, stockMap, result.item.model);
        } catch (syncErr) {
          console.warn("Vector sync after add failed:", syncErr);
        }

        return json({ ok: true, item: result.item, vectorSynced });
      } catch (err: any) {
        return json({ error: err.message }, 500);
      }
    }

    if (url.pathname === "/api/stocks/adjust" && request.method === "POST") {
      const admin = checkAdmin(request, env);
      if (!admin.ok) return admin.response!;

      try {
        const body: any = await request.json();
        const model = typeof body.model === "string" ? body.model.trim() : "";
        if (!model) return json({ error: "Model wajib diisi." }, 400);

        const hasDelta = body.delta !== undefined && body.delta !== null;
        const hasSetStock = body.setStock !== undefined && body.setStock !== null;
        if (!hasDelta && !hasSetStock) {
          return json({ error: "Isi delta atau setStock." }, 400);
        }

        const result = await adjustStock(env, model, {
          delta: hasDelta ? Number(body.delta) : undefined,
          setStock: hasSetStock ? Number(body.setStock) : undefined,
          note: typeof body.note === "string" ? body.note : "",
          actor: admin.actor,
        });

        if (!result) return json({ error: "Tipe iPhone tidak ditemukan." }, 404);
        if (result.mutation) {
          notifyLowStockInBackground(ctx, env, model, result.mutation.previous_stock, result.item.total_stock);
        }

        let vectorSynced = false;
        try {
          const stockMap = await getStockMap(env);
          vectorSynced = await syncStockVectors(env, stockMap, model);
        } catch (syncErr) {
          console.warn("Vector sync after stock adjustment failed:", syncErr);
        }

        const items = await listStock(env);
        return json({
          ok: true,
          item: result.item,
          mutation: result.mutation,
          summary: summariseStock(items),
          vectorSynced,
        });
      } catch (err: any) {
        const message = String(err.message || err);
        const status = /tidak ditemukan|wajib|angka|delta/i.test(message) ? 400 : 500;
        return json({ error: message }, status);
      }
    }

    if (url.pathname === "/api/stocks/history" && request.method === "GET") {
      const admin = checkAdmin(request, env);
      if (!admin.ok) return admin.response!;

      const model = url.searchParams.get("model") || undefined;
      const limit = Number(url.searchParams.get("limit") || 30);
      const items = await getStockHistory(env, model, limit);
      return json({ ok: true, items });
    }

    // 6b. Public live stock availability for Web Chat product confirmation
    if (url.pathname === "/api/stocks/public" && request.method === "GET") {
      const dbReady = await ensureStockDb(env);
      const items = await listStock(env);
      return json({
        ok: true,
        source: dbReady ? "d1" : "seed",
        summary: summariseStock(items),
        items: items.map((item) => ({
          model: item.model,
          total_stock: item.total_stock,
          status: item.status,
          updated_at: item.updated_at,
        })),
      });
    }

    // 6c. Product confirmation & stock deduction from Web Chat
    // 6b-1. Customer uploads their own artwork for a custom casing (public).
    // Stored first, then attached to the order on checkout, so the preview can
    // be shown before the buyer commits.
    if (url.pathname === "/api/custom-designs" && request.method === "POST") {
      try {
        const form = await request.formData();
        // Workers' FormData yields a File-like Blob; duck-type it because the
        // Workers types do not expose `File` as a value.
        const file = form.get("design") as unknown as
          | { name?: string; type?: string; size: number; arrayBuffer(): Promise<ArrayBuffer> }
          | null;
        if (!file || typeof file !== "object" || typeof file.arrayBuffer !== "function" || !file.size) {
          return json({ ok: false, error: "Pilih file gambar desain terlebih dahulu." }, 400);
        }
        const mime = String(file.type || "").toLowerCase();
        if (!ALLOWED_DESIGN_MIME.includes(mime)) {
          return json({ ok: false, error: "Format gambar harus PNG, JPG, atau WebP." }, 400);
        }
        if (file.size > MAX_DESIGN_BYTES) {
          return json(
            {
              ok: false,
              error: `Ukuran gambar maksimal ${Math.round(MAX_DESIGN_BYTES / (1024 * 1024))} MB. File kamu ${(file.size / (1024 * 1024)).toFixed(1)} MB.`,
            },
            413
          );
        }

        const bytes = new Uint8Array(await file.arrayBuffer());
        let binary = "";
        for (let i = 0; i < bytes.length; i += 8192) {
          binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        }
        const dataUrl = `data:${mime};base64,${btoa(binary)}`;

        const design = await saveCustomDesign(env, {
          source: "web",
          fileName: file.name || "desain",
          mimeType: mime,
          byteSize: file.size,
          dataUrl,
        });

        return json({
          ok: true,
          design: {
            id: design.id,
            file_name: design.file_name,
            mime_type: design.mime_type,
            byte_size: design.byte_size,
            preview_url: `/api/custom-designs/${design.id}`,
          },
        });
      } catch (err: any) {
        return json({ ok: false, error: String(err?.message || err) }, 400);
      }
    }

    // 6b-2. Serve an uploaded design image (used by the buyer preview and the
    // admin monitor). Ids are 10 random chars, so they are unguessable links.
    const designMatch = url.pathname.match(/^\/api\/custom-designs\/([A-Za-z0-9_]+)$/);
    if (designMatch && request.method === "GET") {
      const design = await getCustomDesign(env, designMatch[1]);
      if (!design) {
        return new Response("Not Found", { status: 404 });
      }
      // Telegram artwork lives on Telegram's CDN behind a short-lived path, so
      // proxy it instead of duplicating the bytes into D1.
      if (!design.data_url && design.telegram_file_id) {
        if (!env.TELEGRAM_BOT_TOKEN) return new Response("Not Found", { status: 404 });
        const fileUrl = await new TelegramBot(env.TELEGRAM_BOT_TOKEN).getFileUrl(
          design.telegram_file_id
        );
        if (!fileUrl) return new Response("Not Found", { status: 404 });
        const upstream = await fetch(fileUrl);
        if (!upstream.ok) return new Response("Not Found", { status: 404 });
        return new Response(upstream.body, {
          headers: {
            "Content-Type": upstream.headers.get("Content-Type") || design.mime_type || "image/jpeg",
            "Cache-Control": "private, max-age=600",
            "Content-Disposition": `inline; filename="${design.file_name || "desain"}"`,
          },
        });
      }
      if (!design.data_url) {
        return new Response("Not Found", { status: 404 });
      }
      const comma = design.data_url.indexOf(",");
      const binary = atob(design.data_url.slice(comma + 1));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new Response(bytes, {
        headers: {
          "Content-Type": design.mime_type || "image/png",
          "Cache-Control": "private, max-age=3600",
          "Content-Disposition": `inline; filename="${design.file_name || "desain"}"`,
        },
      });
    }

    if (url.pathname === "/api/orders/confirm" && request.method === "POST") {
      try {
        const body: any = await request.json();
        const rawModel = typeof body.model === "string" ? body.model.trim() : "";
        const quantity = Math.round(Number(body.quantity ?? 1));
        if (!rawModel) {
          return json({ ok: false, error: "Pilih tipe HP terlebih dahulu." }, 400);
        }
        if (!Number.isFinite(quantity) || quantity < 1 || quantity > 999) {
          return json({ ok: false, error: "Jumlah unit harus berupa angka minimal 1." }, 400);
        }

        const stockMap = await getStockMap(env);
        const resolved = resolveStockModel(rawModel, stockMap);
        if (resolved.kind !== "exact") {
          return json(
            {
              ok: false,
              error: `Tipe "${rawModel}" tidak ditemukan di database stok gudang.`,
            },
            400
          );
        }

        const productId = typeof body.productId === "string" ? body.productId.trim() : "";
        const productSku = typeof body.productSku === "string" ? body.productSku.trim() : "";
        const catalogProduct =
          findProductByIdOrSku(productId) || findProductByIdOrSku(productSku);

        // Custom casing: the buyer sends their own artwork instead of picking a
        // catalog motif, so the design must exist and the brief is required.
        const isCustom = body.isCustom === true || body.isCustom === "true";
        const designId = typeof body.designId === "string" ? body.designId.trim() : "";
        const designBrief =
          typeof body.designBrief === "string" ? body.designBrief.trim().slice(0, 500) : "";
        let design = null;
        if (isCustom) {
          if (!designId) {
            return json({ ok: false, error: "Unggah gambar desain kamu terlebih dahulu." }, 400);
          }
          design = await getCustomDesign(env, designId);
          if (!design) {
            return json(
              { ok: false, error: "Gambar desain tidak ditemukan. Coba unggah ulang." },
              400
            );
          }
          if (design.order_id) {
            return json(
              { ok: false, error: "Gambar desain ini sudah dipakai di pesanan lain. Unggah ulang." },
              409
            );
          }
          if (designBrief.length < 5) {
            return json(
              { ok: false, error: "Tulis keterangan desain, misal posisi gambar atau warna tepi." },
              400
            );
          }
        }

        const motif = isCustom
          ? CUSTOM_MOTIF_LABEL
          : (typeof body.productMotif === "string" && body.productMotif.trim()) ||
            (catalogProduct ? productMotif(catalogProduct.name) : "Casing Custom / Polos");
        const customerName =
          typeof body.customerName === "string" ? body.customerName.trim().slice(0, 60) : "";
        const contact = typeof body.contact === "string" ? body.contact.trim().slice(0, 120) : "";
        const address = typeof body.address === "string" ? body.address.trim().slice(0, 500) : "";
        const note = typeof body.note === "string" ? body.note.trim().slice(0, 200) : "";
        const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact);
        const isPhone = /^\+?\d{9,15}$/.test(contact.replace(/[\s.-]/g, ""));
        if (customerName.length < 2) {
          return json({ ok: false, error: "Isi nama penerima." }, 400);
        }
        if (!isEmail && !isPhone) {
          return json({ ok: false, error: "Isi nomor WhatsApp atau email yang valid untuk konfirmasi." }, 400);
        }
        if (address.length < 10) {
          return json({ ok: false, error: "Isi alamat pengiriman lengkap (jalan, kota, kode pos)." }, 400);
        }

        const stockItem = stockMap[resolved.model];
        if (!stockItem || stockItem.total_stock < quantity) {
          return json(
            { ok: false, error: `Stok ${resolved.model} tidak mencukupi (tersisa ${stockItem?.total_stock ?? 0} unit).` },
            409
          );
        }

        // Web orders wait for admin approval; stock is deducted only on approve.
        const order = await createPendingOrder(env, {
          channel: "web",
          actor: `web:${customerName}`,
          customerName,
          contact,
          address,
          productId: isCustom ? "" : catalogProduct?.id || productId,
          productSku: isCustom ? "" : catalogProduct?.sku || productSku,
          productMotif: motif,
          productCover: isCustom ? "" : catalogProduct?.cover || "",
          model: resolved.model,
          quantity,
          note,
          designId: isCustom ? designId : "",
          designBrief: isCustom ? designBrief : "",
        });

        const adminIds = await adminChatIds(env);
        if (env.TELEGRAM_BOT_TOKEN && adminIds.length > 0) {
          const bot = new TelegramBot(env.TELEGRAM_BOT_TOKEN);
          const text = webOrderAdminMessage(order, stockItem);
          const keyboard = webOrderAdminKeyboard(order);
          // For a custom order the admin needs to see the artwork, so send the
          // uploaded image as a separate photo with an absolute URL.
          const designUrl =
            isCustom && design ? `${url.origin}/api/custom-designs/${design.id}` : "";
          ctx.waitUntil(
            Promise.all(
              adminIds.map(async (id) => {
                try {
                  await bot.sendMessage(id, text, { parse_mode: "HTML", reply_markup: keyboard });
                  if (designUrl) {
                    await bot.sendPhoto(
                      id,
                      designUrl,
                      `Desain pelanggan untuk pesanan ${order.id}`
                    );
                  }
                } catch (e) {
                  console.warn("Admin order notify failed:", id, e);
                }
              })
            )
          );
        }

        return json({ ok: true, order, item: stockItem });
      } catch (err: any) {
        return json({ ok: false, error: String(err?.message || err) }, 500);
      }
    }

    // 6c-2. Admin approves or rejects a pending web order
    const orderAction = url.pathname.match(/^\/api\/orders\/([A-Z0-9-]+)\/(approve|reject)$/);
    if (orderAction && request.method === "POST") {
      const admin = checkAdmin(request, env);
      if (!admin.ok) return admin.response!;
      const [, orderId, action] = orderAction;
      try {
        if (action === "reject") {
          const cancelled = await cancelOrder(env, orderId);
          if (!cancelled) return json({ ok: false, error: "Pesanan tidak ditemukan." }, 404);
          if (cancelled.status !== "cancelled") {
            return json({ ok: false, error: `Pesanan sudah ${cancelled.status}.` }, 409);
          }
          return json({ ok: true, order: cancelled });
        }
        const res = await confirmOrderAndDeductStock(env, orderId, { actor: "admin-web" });
        if (!res.ok) return json({ ok: false, error: res.error }, 409);
        syncVectorsInBackground(ctx, env, res.item.model);
            notifyLowStockInBackground(ctx, env, res.item.model, res.mutation.previous_stock, res.item.total_stock);
        return json({ ok: true, order: res.order, item: res.item });
      } catch (err: any) {
        return json({ ok: false, error: String(err?.message || err) }, 500);
      }
    }

    // 6d. List recent confirmed/pending orders (admin only)
    if (url.pathname === "/api/orders" && request.method === "GET") {
      const admin = checkAdmin(request, env);
      if (!admin.ok) return admin.response!;
      const limit = Number(url.searchParams.get("limit") || 30);
      const items = await listRecentOrders(env, limit);
      return json({ ok: true, items });
    }

    // 6d-2. Telegram admins: list, create a one-time invite code, remove (admin only)
    if (url.pathname.startsWith("/api/telegram-admins")) {
      const admin = checkAdmin(request, env);
      if (!admin.ok) return admin.response!;
      try {
        if (url.pathname === "/api/telegram-admins" && request.method === "GET") {
          return json({ ok: true, fixed: envAdminIds(env), items: await listDbAdmins(env) });
        }
        if (url.pathname === "/api/telegram-admins/invite" && request.method === "POST") {
          return json({ ok: true, ...(await createAdminInvite(env)) });
        }
        const remove = url.pathname.match(/^\/api\/telegram-admins\/(\d+)\/remove$/);
        if (remove && request.method === "POST") {
          const removed = await removeDbAdmin(env, remove[1]);
          return removed ? json({ ok: true }) : json({ ok: false, error: "Admin tidak ditemukan." }, 404);
        }
        return json({ ok: false, error: "Not found" }, 404);
      } catch (err: any) {
        return json({ ok: false, error: String(err?.message || err) }, 500);
      }
    }

    // 6e. Re-register Telegram webhook with callback_query support (admin only)
    if (url.pathname === "/api/telegram/set-webhook" && request.method === "POST") {
      const admin = checkAdmin(request, env);
      if (!admin.ok) return admin.response!;
      if (!env.TELEGRAM_BOT_TOKEN) {
        return json({ ok: false, error: "TELEGRAM_BOT_TOKEN belum dikonfigurasi." }, 400);
      }
      const body: any = await request.json().catch(() => ({}));
      const webhookUrl =
        (typeof body.url === "string" && body.url.trim()) || `${url.origin}/webhook`;
      const bot = new TelegramBot(env.TELEGRAM_BOT_TOKEN);
      const res = await bot.setWebhook(webhookUrl, env.TELEGRAM_SECRET_TOKEN);
      return json({ ok: Boolean(res?.ok), webhookUrl, telegram: res });
    }

    // 7. Shared Agent UI assets (served identically by Cloudflare and Vercel).
    if (url.pathname === "/assets/agent-ui.css" && request.method === "GET") {
      return new Response(agentUiCss, {
        headers: {
          "Content-Type": "text/css; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
        },
      });
    }

    if (url.pathname === "/assets/agent-ui.js" && request.method === "GET") {
      return new Response(agentUiJs, {
        headers: {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
        },
      });
    }

    // 8. Prompt Lab (GET /prompts) — also available on Vercel
    if (url.pathname === "/prompts" && request.method === "GET") {
      return new Response(promptLabHtml, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    // Frontend config. Cloudflare serves the API same-origin, so the base is
    // intentionally empty; Vercel serves a config.js pointing at this Worker.
    if (url.pathname === "/config.js" && request.method === "GET") {
      return new Response(
        `window.FLAZZ_API_BASE = "";\nwindow.FLAZZ_BOT_URL = "https://t.me/ragteleshofiyanbot";\n`,
        {
          headers: {
            "Content-Type": "application/javascript; charset=utf-8",
            "Cache-Control": "no-store",
          },
        }
      );
    }

    // 9. Stock Monitoring Dashboard (GET /monitor)
    // The HTML is public (noindex) and contains no data; the login screen
    // authenticates against the protected /api/stocks endpoints instead.
    // This keeps Cloudflare and Vercel behaviour identical.
    if (url.pathname === "/monitor" && request.method === "GET") {
      return new Response(monitorHtml, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    // 10. RAG Chat UI (GET /)
    if (url.pathname === "/" && request.method === "GET") {
      return new Response(indexHtml, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    return new Response("Not Found", { status: 404 });
  },
};
