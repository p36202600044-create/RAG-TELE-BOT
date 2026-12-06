import stock from "../data/stock_iphone.json";
import { ProductOrder, StockItem, StockMap, TelegramInlineKeyboardMarkup } from "../src/types";
import {
  welcomeMessage,
  helpMessage,
  promptsMenuMessage,
  stockSummaryMessage,
  stockActionUsageMessage,
  stockDetailMessage,
  stockUpdatedMessage,
  stockQuickKeyboard,
  ragReplyKeyboard,
  orderModelPickerMessage,
  orderModelPickerKeyboard,
  orderConfirmationMessage,
  orderConfirmationKeyboard,
  orderConfirmedReceiptMessage,
  orderCancelledMessage,
  parseStockCommandArgs,
} from "../src/telegram-text";
import { resolveStockModel } from "../src/stock";
import { findMatchingStock, findProductByIdOrSku, toSelectableProduct } from "../src/rag";

const EMOJI = /[\u{1F000}-\u{1FAFF}\u2600-\u27BF]/gu;
const ALLOWED_TAGS = /<\/?(b|i|u|s|code|pre|a)(\s[^>]*)?>/g;
const TELEGRAM_LIMIT = 4096;

let failures = 0;

function check(name: string, text: string) {
  const problems: string[] = [];

  const emoji = text.match(EMOJI) || [];
  if (emoji.length > 0) problems.push(`emoji: ${emoji.join(" ")}`);

  if (text.length > TELEGRAM_LIMIT) {
    problems.push(`terlalu panjang: ${text.length} karakter`);
  }

  const opening = (text.match(/<b>/g) || []).length;
  const closing = (text.match(/<\/b>/g) || []).length;
  if (opening !== closing) problems.push(`tag <b> tidak seimbang (${opening}/${closing})`);

  const openI = (text.match(/<i>/g) || []).length;
  const closeI = (text.match(/<\/i>/g) || []).length;
  if (openI !== closeI) problems.push(`tag <i> tidak seimbang (${openI}/${closeI})`);

  const openCode = (text.match(/<code>/g) || []).length;
  const closeCode = (text.match(/<\/code>/g) || []).length;
  if (openCode !== closeCode) {
    problems.push(`tag <code> tidak seimbang (${openCode}/${closeCode})`);
  }

  const stripped = text.replace(ALLOWED_TAGS, "");
  if (/[<>]/.test(stripped)) problems.push("ada karakter < atau > di luar tag yang diizinkan");

  if (problems.length > 0) {
    failures += 1;
    console.error(`GAGAL  ${name}`);
    for (const problem of problems) console.error(`  - ${problem}`);
  } else {
    console.log(`LULUS  ${name} (${text.length} karakter, 0 emoji)`);
  }
}

function checkKeyboard(name: string, kb: TelegramInlineKeyboardMarkup | undefined) {
  if (!kb || !kb.inline_keyboard.length) {
    failures += 1;
    console.error(`GAGAL  keyboard ${name}: kosong`);
    return;
  }
  const encoder = new TextEncoder();
  let bad = 0;
  for (const row of kb.inline_keyboard) {
    for (const btn of row) {
      if (btn.callback_data) {
        const bytes = encoder.encode(btn.callback_data).length;
        if (bytes > 64) {
          bad += 1;
          console.error(`GAGAL  keyboard ${name}: callback_data > 64 byte (${bytes}): ${btn.callback_data}`);
        }
      }
    }
  }
  if (bad > 0) {
    failures += bad;
  } else {
    console.log(`LULUS  keyboard ${name} (${kb.inline_keyboard.length} baris, <= 64 byte)`);
  }
}

function assertEq(name: string, actual: unknown, expected: unknown) {
  if (actual === expected) {
    console.log(`LULUS  ${name}`);
  } else {
    failures += 1;
    console.error(`GAGAL  ${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

const stockMap = stock as unknown as StockMap;
const items = Object.values(stockMap);
const sampleItem: StockItem = stockMap["iPhone 15 Pro"] || items[0];
const sampleOrder: ProductOrder = {
  id: "ORD-7K4M2P",
  channel: "telegram",
  chat_id: "12345",
  actor: "tg:@tester",
  product_id: "58163236694",
  product_sku: "IP-JPNGIRLART-0001",
  product_motif: "Japan Girl",
  product_cover: "",
  model: "iPhone 15 Pro",
  quantity: 2,
  note: "",
  customer_name: "",
  contact: "",
  address: "",
  status: "pending",
  previous_stock: 42,
  new_stock: 40,
  created_at: new Date().toISOString(),
  confirmed_at: null,
};

const messages: Array<[string, string]> = [
  ["/start", welcomeMessage()],
  ["/help", helpMessage("https://rag-tele-shofiyan.workers.dev")],
  ["/prompts", promptsMenuMessage("https://rag-tele-shofiyan.workers.dev")],
  ["/stok", stockSummaryMessage(items)],
  ["/tambah usage", stockActionUsageMessage("tambah", "Jumlah belum diisi", ["iPhone 15", "iPhone 15 Pro"])],
  ["/kurang usage", stockActionUsageMessage("kurang")],
  ["/setstok usage", stockActionUsageMessage("setstok")],
  ["stock detail", stockDetailMessage(sampleItem)],
  ["stock updated +", stockUpdatedMessage(sampleItem, 5, sampleItem.total_stock - 5, "Restock <supplier> & cek", "tg:@admin")],
  ["stock updated -", stockUpdatedMessage(sampleItem, -2, sampleItem.total_stock + 2, "Terjual offline", "tg:@admin")],
  ["order model picker", orderModelPickerMessage(sampleOrder, items.length)],
  ["order confirmation", orderConfirmationMessage(sampleOrder, sampleItem)],
  ["order confirmed receipt", orderConfirmedReceiptMessage(sampleOrder, sampleItem)],
  ["order cancelled", orderCancelledMessage(sampleOrder)],
];

for (const [name, text] of messages) check(name, text);

const sampleProd = findProductByIdOrSku("IP-JPNGIRLART-0001");
const selectable = sampleProd ? [toSelectableProduct(sampleProd, stockMap)] : [];
checkKeyboard("stockQuickKeyboard (longest model)", stockQuickKeyboard("iPhone 17 Pro Max MAGSF"));
checkKeyboard("ragReplyKeyboard", ragReplyKeyboard(selectable, [stockMap["iPhone 17 Pro Max MAGSF"]]));
checkKeyboard("orderModelPickerKeyboard", orderModelPickerKeyboard(sampleOrder, Object.keys(stockMap), stockMap, 0));
checkKeyboard("orderConfirmationKeyboard", orderConfirmationKeyboard(sampleOrder));

// Model resolution & stock command parser tests
const r1 = resolveStockModel("15 pro max", stockMap);
assertEq("resolve 15 pro max", r1.kind === "exact" ? r1.model : "", "iPhone 15 Pro Max");
const r2 = resolveStockModel("iPhone 12", stockMap);
assertEq("resolve iPhone 12 -> 12/12 Pro", r2.kind === "exact" ? r2.model : "", "iPhone 12/12 Pro");
const r3 = resolveStockModel("XR", stockMap);
assertEq("resolve XR", r3.kind === "exact" ? r3.model : "", "iPhone XR");
const r4 = resolveStockModel("Iphone16 Pro", stockMap);
assertEq("resolve Iphone16 Pro", r4.kind === "exact" ? r4.model : "", "iPhone 16 Pro");

const p1 = parseStockCommandArgs("iPhone 15 Pro 5 restock supplier", stockMap);
assertEq("parse /tambah iPhone 15 Pro 5 restock", p1.ok ? `${p1.model}|${p1.amount}|${p1.note}` : "", "iPhone 15 Pro|5|restock supplier");
const p2 = parseStockCommandArgs("+3 14 pro max kiriman", stockMap);
assertEq("parse +3 14 pro max", p2.ok ? `${p2.model}|${p2.amount}|${p2.note}` : "", "iPhone 14 Pro Max|3|kiriman");
const p3 = parseStockCommandArgs("iPhone 16 | 10 | opname", stockMap);
assertEq("parse pipe format", p3.ok ? `${p3.model}|${p3.amount}|${p3.note}` : "", "iPhone 16|10|opname");

const m1 = findMatchingStock("Stok iPhone 15 Pro Max", stockMap);
assertEq("findMatchingStock exact single 15 Pro Max", m1.map((s) => s.model).join(","), "iPhone 15 Pro Max");
const m2 = findMatchingStock("Berapa stok iPhone 11 dan 13?", stockMap);
assertEq("findMatchingStock two models (11 & 13)", m2.map((s) => s.model).sort().join(","), "iPhone 11,iPhone 13");

if (failures > 0) {
  console.error(`\n${failures} pemeriksaan gagal.`);
  process.exit(1);
}

console.log(`\nSEMUA PEMERIKSAAN TELEGRAM & PARSER LULUS.`);
