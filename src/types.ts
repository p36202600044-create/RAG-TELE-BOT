export interface Env {
  // Cloudflare Workers AI binding
  AI?: any;

  // Cloudflare Vectorize Index binding
  VECTOR_INDEX?: any;

  // Cloudflare D1 binding for editable stock data
  DB?: D1Database;

  // Environment variables / Secrets
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_SECRET_TOKEN?: string;
  TELEGRAM_ADMIN_IDS?: string;
  DEFAULT_MODEL?: string;
  EMBEDDING_MODEL?: string;

  // Dashboard (HTTP Basic Auth) credentials
  ADMIN_USER?: string;
  ADMIN_PASSWORD?: string;
}

export interface TelegramInlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
}

export interface TelegramInlineKeyboardMarkup {
  inline_keyboard: TelegramInlineKeyboardButton[][];
}

export interface TelegramUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface TelegramChat {
  id: number;
  type: string;
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
}

export interface TelegramPhotoSize {
  file_id: string;
  file_unique_id: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TelegramDocument {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  date: number;
  text?: string;
  caption?: string;
  /** Sizes of an uploaded photo, smallest first. Used for custom casing artwork. */
  photo?: TelegramPhotoSize[];
  /** Image sent as a file instead of a photo. */
  document?: TelegramDocument;
  reply_to_message?: TelegramMessage;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface StockItem {
  model: string;
  senin_stock: number;
  change: number;
  total_stock: number;
  status: string;
  updated_at?: string;
}

export interface StockMap {
  [model: string]: StockItem;
}

export interface StockMutation {
  id: number;
  model: string;
  delta: number;
  previous_stock: number;
  new_stock: number;
  note: string;
  actor: string;
  created_at: string;
}

export interface StockSummary {
  totalModels: number;
  totalUnits: number;
  readyModels: number;
  lowModels: number;
  outModels: number;
  lastUpdated: string | null;
}

export interface ProductItem {
  id: string;
  sku: string;
  name: string;
  motif?: string;
  motifId?: string;
  custom?: boolean;
  brand: string;
  cover: string;
  vars: string[];
}

export interface RagDocument {
  id: string;
  type: "stock_overview" | "stock_item" | "product";
  title: string;
  text: string;
  metadata?: Record<string, any>;
}

export interface RagTrace {
  stockSource: "d1" | "snapshot";
  stockModels: number;
  stockUnits: number;
  vectorUsed: boolean;
  vectorMatches: number;
  productMatches: number;
  uniqueMotifsTotal?: number;
  contextDocs: number;
  generatedBy: "workers-ai" | "fallback" | "catalog";
}

export interface SelectableProduct {
  id: string;
  sku: string;
  motif: string;
  motifId?: string;
  name: string;
  brand: string;
  brands?: string[];
  skus?: string[];
  listingsCount?: number;
  variantsCount?: number;
  cover?: string;
  compatibleStockModels: string[];
}

export interface CatalogPageResult {
  mode: "all" | "search";
  brand: string;
  query: string;
  page: number;
  pageSize: number;
  totalPages: number;
  totalMotifs: number;
  totalListings: number;
  items: SelectableProduct[];
}

export interface ProductOrder {
  id: string;
  channel: "telegram" | "web";
  chat_id: string;
  actor: string;
  product_id: string;
  product_sku: string;
  product_motif: string;
  product_cover: string;
  model: string;
  quantity: number;
  note: string;
  customer_name: string;
  contact: string;
  address: string;
  /** Set when the customer supplied their own artwork (custom casing). */
  design_id: string;
  /** What the customer wants done with that artwork. */
  design_brief: string;
  status: "pending" | "confirmed" | "cancelled";
  previous_stock: number | null;
  new_stock: number | null;
  created_at: string;
  confirmed_at: string | null;
}

/** Customer-supplied artwork for a custom casing order. */
export interface CustomDesign {
  id: string;
  order_id: string;
  source: "web" | "telegram";
  file_name: string;
  mime_type: string;
  byte_size: number;
  /** Web uploads: inline data URL. Empty for Telegram uploads. */
  data_url: string;
  /** Telegram uploads: file_id to fetch the photo from Telegram. */
  telegram_file_id: string;
  created_at: string;
}

export interface RagResponse {
  answer: string;
  topProductPhoto?: string;
  matchedProducts?: SelectableProduct[];
  matchedStocks?: StockItem[];
  catalog?: CatalogPageResult;
  sources: Array<{
    id: string;
    title: string;
    type: string;
    score?: number;
  }>;
  trace?: RagTrace;
}
