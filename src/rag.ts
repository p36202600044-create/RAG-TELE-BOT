import {
  CatalogPageResult,
  Env,
  ProductItem,
  RagResponse,
  SelectableProduct,
  StockItem,
  StockMap,
} from "./types";
import {
  ensureStockDb,
  getStockMap,
  mapProductVarsToStockModels,
} from "./stock";
import knowledgeBase from "../data/knowledge_base_compact.json";

interface CompactKB {
  stock: Record<string, StockItem>;
  products: ProductItem[];
}

const kb = knowledgeBase as CompactKB;

const STOPWORDS = new Set([
  "casing", "case", "cover", "hybrid", "custom", "hardcase", "softcase",
  "hard", "soft", "premium", "motif", "motifnya", "desain", "design",
  "gambar", "sendiri", "bisa", "boleh", "ada", "apa", "aja", "saja", "yang",
  "untuk", "buat", "harga", "stok", "stock", "ready", "dan", "dengan", "di",
  "ke", "dari", "halo", "kak", "saya", "aku", "mau", "cari", "minta", "lihat",
  "tampilkan", "tunjukan", "tunjukkan", "kasih", "info", "produk", "product",
  "tipe", "type", "hp", "handphone", "phone", "apakah", "berapa", "tersedia",
  "punya", "dijual", "jual", "tanya", "ingin", "pesan", "semua", "seluruh",
  "daftar", "list", "katalog", "catalog", "variasi", "pilihan", "lengkap",
  "terbaru", "rekomendasi", "dong", "tolong", "ya", "nih", "sih", "nya",
  "all", "show", "get", "me", "the", "for", "with", "of",
]);

/**
 * Tokens that describe phone devices/models rather than visual design motifs.
 * Kept in 100% parity with scripts/ingest.py.
 */
const DEVICE_TOKENS = new Set([
  "hybrid", "hybri", "case", "casing", "cover", "hardcase", "softcase",
  "hard", "soft", "custom", "premium", "motif", "motifnya", "desain",
  "design", "gambar", "request", "hp", "handphone", "phone",
  "iphone", "samsung", "galaxy", "google", "pixel", "vivo",
  "iqoo", "oppo", "xiaomi", "redmi", "poco", "realme", "infinix", "oneplus",
  "nokia", "huawei", "note", "tab", "z", "flip", "fold", "ultra", "plus",
  "fe", "edge", "pro", "max", "air", "mini", "duo", "xr", "se", "xl",
  "xs", "x", "lite", "5g", "4g", "zfold", "zflip", "magsf", "magsafe",
]);

const QUERY_SYNONYMS: Record<string, string[]> = {
  bunga: ["flower", "floral", "rose", "sakura", "daisy", "botanical"],
  mawar: ["rose", "floral", "flower"],
  kayu: ["wood", "wooden"],
  kucing: ["cat", "kitten", "kitty", "meow"],
  anjing: ["dog", "puppy", "snoopy", "corgi"],
  beruang: ["bear", "teddy", "panda"],
  bebek: ["duck"],
  naga: ["dragon", "wyvern"],
  harimau: ["tiger"],
  macan: ["tiger", "leopard"],
  tengkorak: ["skull"],
  kupu: ["butterfly"],
  laut: ["sea", "ocean", "wave"],
  ombak: ["wave", "sea"],
  pantai: ["beach", "ocean", "sea", "sunset"],
  gunung: ["mountain"],
  astronot: ["astronaut", "space"],
  angkasa: ["space", "galaxy", "astronaut"],
  roket: ["rocket", "roket", "space"],
  mobil: ["car", "jdm", "racing", "drift", "porsche", "ferrari", "lamborghini"],
  motor: ["moto", "motorcycle", "racing", "vespa"],
  bola: ["football", "soccer", "barcelona", "barca", "liverpool", "arsenal", "madrid", "chelsea", "united"],
  lucu: ["cute", "kawaii", "chibi"],
  kartun: ["cartoon", "disney", "doraemon", "snoopy", "mickey", "shinchan"],
  abstrak: ["abstract", "abstrak"],
  hitam: ["black", "dark", "monochrome"],
  putih: ["white", "monochrome"],
  merah: ["red"],
  biru: ["blue"],
  hijau: ["green"],
  kuning: ["yellow"],
  ungu: ["purple"],
  emas: ["gold", "golden"],
  jepang: ["japan", "japanese", "samurai", "oni", "sakura", "geisha"],
  ular: ["snake"],
  elang: ["eagle"],
  serigala: ["wolf"],
  singa: ["lion"],
  kelinci: ["rabbit", "bunny"],
  rubah: ["fox"],
  ikan: ["fish", "koi"],
  jamur: ["mushroom"],
  bulan: ["moon"],
  bintang: ["star"],
  api: ["fire", "flame"],
};

/**
 * Synonyms are declared one-way above (Indonesian word -> catalog words), but
 * customers also type the catalog word. So the lookup table is expanded with
 * reverse and sibling edges: "rose" then also reaches "flower"/"floral", which
 * the one-way table missed (3 rose motifs vs 21 flower motifs in model.xlsx).
 */
const SYNONYM_LOOKUP: Record<string, string[]> = (() => {
  const graph = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    if (a === b) return;
    if (!graph.has(a)) graph.set(a, new Set());
    graph.get(a)!.add(b);
  };
  for (const [key, syns] of Object.entries(QUERY_SYNONYMS)) {
    for (const syn of syns) {
      link(key, syn);
      link(syn, key);
      for (const sibling of syns) link(syn, sibling);
    }
  }
  const out: Record<string, string[]> = {};
  for (const [word, set] of graph.entries()) out[word] = Array.from(set);
  return out;
})();

function expandQueryTokens(tokens: string[]): { primary: string[]; expanded: string[] } {
  const expanded = new Set<string>();
  for (const tok of tokens) {
    const syns = SYNONYM_LOOKUP[tok];
    if (syns) {
      for (const s of syns) {
        if (!tokens.includes(s)) expanded.add(s);
      }
    }
  }
  return { primary: tokens, expanded: Array.from(expanded) };
}

/**
 * Clean & tokenize text for general search.
 */
function tokenize(text: string): string[] {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

/**
 * Whole words of a text, for matching a query token against a word rather than
 * against any substring ("one" must not match the "one" inside "iPhone").
 */
function wordSet(text: string): Set<string> {
  return new Set(
    String(text || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter(Boolean)
  );
}

/**
 * Extract tokens that specifically describe a motif/SKU/theme (excluding phone
 * brand & model tokens like "iphone", "16", "pro", "max", "samsung", "s24").
 */
export function extractMotifTokens(query: string): string[] {
  return tokenize(query).filter((token) => {
    if (DEVICE_TOKENS.has(token)) return false;
    if (/^\d{1,3}[a-z]?$/.test(token)) return false;
    if (/^[a-z]\d{1,3}[a-z]?$/.test(token)) return false;
    if (/^iphone\d+/.test(token)) return false;
    if (/^z(?:flip|fold)\d*/.test(token)) return false;
    return true;
  });
}

/**
 * Extract a short canonical motif name from a listing title.
 * Kept identical to scripts/ingest.py extract_motif().
 */
export function productMotif(name: string): string {
  const tokens = String(name || "").split(/\s+/).filter(Boolean);
  const kept = tokens.filter((token) => {
    const low = token.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!low) return false;
    if (DEVICE_TOKENS.has(low)) return false;
    if (/^\d{1,3}[a-z]?$/.test(low)) return false;
    if (/^[a-z]\d{1,3}[a-z]?$/.test(low)) return false;
    if (/^iphone\d+/.test(low)) return false;
    if (/^z(?:flip|fold)\d*/.test(low)) return false;
    return true;
  });
  const motif = kept.slice(0, 8).join(" ").trim();
  if (motif.length >= 2) return motif;
  return tokens.slice(-4).join(" ").slice(0, 60).trim() || String(name || "").slice(0, 60);
}

/**
 * Stable id for a motif. Words are sorted so that "Snoopy Cute" and
 * "Cute Snoopy" collapse into one motif instead of looking like two.
 * Must stay identical to make_motif_id() in scripts/ingest.py.
 */
export function makeMotifId(motif: string): string {
  const words = String(motif || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .sort();
  return words.length > 0 ? `motif_${words.join("_")}` : "motif_unknown";
}

export function isCustomServiceProduct(p: ProductItem): boolean {
  if (p.custom === true) return true;
  if (!String(p.sku || "").trim() && /^request\s+casing/i.test(String(p.name || "").trim())) {
    return true;
  }
  return false;
}

export function getProductMotif(p: ProductItem): string {
  if (p.motif && p.motif.trim()) return p.motif.trim();
  return productMotif(p.name);
}

export function getProductMotifId(p: ProductItem): string {
  if (p.motifId && p.motifId.trim()) return p.motifId.trim();
  return makeMotifId(getProductMotif(p));
}

function cleanSku(sku: string): string {
  return String(sku || "")
    .replace(/\s*-\s*/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

function displayBrand(brand: string, name: string): string {
  if ((!brand || brand === "Universal/Lainnya") && /google\s+pixel|\bpixel\b/i.test(name)) {
    return "Google Pixel";
  }
  if ((!brand || brand === "Universal/Lainnya") && /\bsamsung\b|\bgalaxy\b|z\s*(flip|fold)/i.test(name)) {
    return "Samsung";
  }
  if ((!brand || brand === "Universal/Lainnya") && /\biphone\b/i.test(name)) {
    return "iPhone";
  }
  if ((!brand || brand === "Universal/Lainnya") && /\b(vivo|iqoo)\b/i.test(name)) {
    return "Vivo";
  }
  return brand || "-";
}

function brandGroup(brand: string, name: string): string {
  const label = displayBrand(brand, name).toLowerCase();
  if (label.includes("iphone")) return "iphone";
  if (label.includes("samsung")) return "samsung";
  if (label.includes("pixel") || label.includes("google")) return "google";
  if (label.includes("vivo") || label.includes("iqoo")) return "vivo";
  if (label.includes("xiaomi") || label.includes("redmi")) return "xiaomi";
  if (label.includes("oppo")) return "oppo";
  return "other";
}

export function normalizeBrandFilter(raw: string): string {
  const v = String(raw || "").trim().toLowerCase();
  if (!v || v === "all" || v === "semua") return "";
  if (v.includes("iphone") || v === "ip" || v === "apple") return "iphone";
  if (v.includes("samsung") || v.includes("galaxy") || v.includes("flip") || v.includes("fold") || v === "sm") {
    return "samsung";
  }
  if (v.includes("google") || v.includes("pixel") || v === "gp") return "google";
  if (v.includes("vivo") || v.includes("iqoo") || v === "vv") return "vivo";
  if (v.includes("xiaomi") || v.includes("redmi") || v.includes("poco")) return "xiaomi";
  if (v.includes("oppo")) return "oppo";
  return "";
}

export function brandDisplayLabel(brandKey: string): string {
  switch (brandKey) {
    case "iphone":
      return "iPhone";
    case "samsung":
      return "Samsung";
    case "google":
      return "Google Pixel";
    case "vivo":
      return "Vivo";
    case "xiaomi":
      return "Xiaomi/Redmi";
    case "oppo":
      return "Oppo";
    default:
      return "Semua Merek";
  }
}

function wantedBrand(query: string): string {
  if (/\biphone\b/i.test(query)) return "iphone";
  if (/\b(samsung|galaxy)\b|z\s*(flip|fold)/i.test(query)) return "samsung";
  if (/\b(pixel|google)\b/i.test(query)) return "google";
  if (/\b(vivo|iqoo)\b/i.test(query)) return "vivo";
  return "";
}

/**
 * Direct check for iPhone models mentioned in query.
 * Consumes matched spans longest-first so "iPhone 15 Pro Max" does not also
 * trigger "iPhone 15 Pro" and "iPhone 15", while "iPhone 11 dan 13" still
 * matches both.
 */
export function findMatchingStock(
  query: string,
  stock: StockMap = kb.stock
): StockItem[] {
  let remaining = query
    .toLowerCase()
    .replace(/\biphone(?=\d|x)/g, "iphone ")
    .replace(/\b(\d{1,2})\s*pm\b/g, "$1 pro max")
    .replace(/\bmagsafe\b/g, "magsf")
    .replace(/[\/\-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const matched: StockItem[] = [];
  const matchedModels = new Set<string>();

  type CandidatePattern = { model: string; phrase: string };
  const patterns: CandidatePattern[] = [];

  for (const model of Object.keys(stock)) {
    const mNorm = model
      .toLowerCase()
      .replace(/[\/\-_]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    patterns.push({ model, phrase: mNorm });

    const shortModel = mNorm.replace(/^iphone\s+/, "").trim();
    if (shortModel.length >= 2) {
      patterns.push({ model, phrase: shortModel });
    }

    if (model.includes("/")) {
      const parts = model
        .replace(/^iphone\s*/i, "")
        .split("/")
        .map((p) => p.toLowerCase().replace(/\s+/g, " ").trim())
        .filter((p) => p.length >= 1);
      for (const part of parts) {
        patterns.push({ model, phrase: `iphone ${part}` });
        if (part.length >= 2) {
          patterns.push({ model, phrase: part });
        }
      }
    }
  }

  patterns.sort((a, b) => b.phrase.length - a.phrase.length);

  for (const { model, phrase } of patterns) {
    if (matchedModels.has(model)) continue;
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, "i");
    if (regex.test(remaining)) {
      matched.push(stock[model]);
      matchedModels.add(model);
      remaining = remaining.replace(regex, " ").replace(/\s+/g, " ").trim();
    }
  }

  return matched;
}

export function findProductByIdOrSku(idOrSku: string): ProductItem | null {
  const target = String(idOrSku || "").trim().toLowerCase();
  if (!target) return null;
  const targetCleanSku = cleanSku(target).toLowerCase();
  for (const p of kb.products) {
    if (String(p.id).toLowerCase() === target) return p;
    if (p.sku && cleanSku(p.sku).toLowerCase() === targetCleanSku) return p;
  }
  return null;
}

export function toSelectableProduct(
  p: ProductItem,
  stockMap: StockMap
): SelectableProduct {
  const brand = displayBrand(p.brand, p.name);
  const motif = getProductMotif(p);
  const motifId = getProductMotifId(p);
  const sku = p.sku ? cleanSku(p.sku) : "";
  return {
    id: p.id,
    sku,
    motif,
    motifId,
    name: p.name,
    brand,
    brands: [brand],
    skus: sku ? [sku] : [],
    listingsCount: 1,
    variantsCount: (p.vars || []).length,
    cover: p.cover && p.cover.startsWith("http") ? p.cover : undefined,
    compatibleStockModels: mapProductVarsToStockModels(p.vars || [], stockMap),
  };
}

interface InternalMotifGroup {
  motifId: string;
  motif: string;
  products: ProductItem[];
  brands: string[];
  skus: string[];
  allVars: string[];
  primary: ProductItem;
  score: number;
}

function pickBestRepresentative(products: ProductItem[], preferredBrand: string): ProductItem {
  let best = products[0];
  let bestRank = -1;
  for (const p of products) {
    let rank = 0;
    if (preferredBrand && brandGroup(p.brand, p.name) === preferredBrand) rank += 20;
    else if (brandGroup(p.brand, p.name) === "iphone") rank += 5;
    if (p.cover && p.cover.startsWith("http")) rank += 8;
    if (p.sku && p.sku.trim()) rank += 4;
    if (p.vars && p.vars.length > 0) rank += 2;
    if (rank > bestRank) {
      bestRank = rank;
      best = p;
    }
  }
  return best;
}

function groupToSelectable(
  group: InternalMotifGroup,
  stockMap: StockMap,
  includeCompatibleModels: boolean = true
): SelectableProduct {
  const p = group.primary;
  const sku = p.sku ? cleanSku(p.sku) : group.skus[0] || "";
  const brand = group.brands.join(", ");
  const cover =
    (p.cover && p.cover.startsWith("http") ? p.cover : undefined) ||
    group.products.find((it) => it.cover && it.cover.startsWith("http"))?.cover;
  return {
    id: p.id,
    sku,
    motif: group.motif,
    motifId: group.motifId,
    name: p.name,
    brand,
    brands: group.brands,
    skus: group.skus,
    listingsCount: group.products.length,
    variantsCount: group.allVars.length,
    cover,
    compatibleStockModels: includeCompatibleModels
      ? mapProductVarsToStockModels(group.allVars, stockMap)
      : [],
  };
}

/**
 * Build the deduplicated unique motif index across ALL products from model.xlsx.
 * Every unique motif_id appears at most once (zero duplicate motifs).
 */
function buildUniqueMotifGroups(options: {
  brand?: string;
  query?: string;
} = {}): { groups: InternalMotifGroup[]; totalListings: number } {
  const brandFilter = normalizeBrandFilter(options.brand || "");
  const rawQuery = String(options.query || "").trim();
  const motifTokens = rawQuery ? extractMotifTokens(rawQuery) : [];
  const rawTokens = rawQuery ? tokenize(rawQuery) : [];
  const activeTokens = motifTokens.length > 0 ? motifTokens : rawTokens;
  const { expanded: synonymTokens } = expandQueryTokens(activeTokens);
  const cleanPhrase = activeTokens.join(" ").trim();
  const rawQueryLower = rawQuery.toLowerCase();

  const byMotifId = new Map<string, ProductItem[]>();
  let totalListings = 0;

  for (const p of kb.products) {
    if (isCustomServiceProduct(p)) continue;
    if (brandFilter && brandGroup(p.brand, p.name) !== brandFilter) continue;

    totalListings += 1;
    const mid = getProductMotifId(p);
    let bucket = byMotifId.get(mid);
    if (!bucket) {
      bucket = [];
      byMotifId.set(mid, bucket);
    }
    bucket.push(p);
  }

  const groups: InternalMotifGroup[] = [];

  for (const [motifId, products] of byMotifId.entries()) {
    const primary = pickBestRepresentative(products, brandFilter);
    const motif = getProductMotif(primary);
    const brandSet = new Set<string>();
    const skuSet = new Set<string>();
    const varSet = new Set<string>();

    for (const p of products) {
      brandSet.add(displayBrand(p.brand, p.name));
      if (p.sku && p.sku.trim()) skuSet.add(cleanSku(p.sku));
      for (const v of p.vars || []) {
        if (v && !/^type\s*hp\s*lain/i.test(v)) varSet.add(v);
      }
    }

    let score = 0;
    if (activeTokens.length > 0) {
      const motifLower = motif.toLowerCase();
      const motifWords = new Set(motifLower.replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean));
      const skusLower = Array.from(skuSet).map((s) => s.toLowerCase());
      // Whole-word sets: substring matching made "one" hit the "one" inside
      // "iPhone", which flooded search results with unrelated motifs.
      const nameWords = wordSet(products.map((p) => p.name).join(" "));
      const varWords = wordSet(Array.from(varSet).join(" "));

      // Exact SKU match
      if (rawQueryLower && skusLower.some((s) => s === rawQueryLower || s === cleanSku(rawQueryLower))) {
        score += 100;
      }

      // Phrase match in motif
      if (cleanPhrase.length >= 2 && motifLower.includes(cleanPhrase)) {
        score += 45;
      }
      if (cleanPhrase.length >= 2 && motifLower === cleanPhrase) {
        score += 30;
      }

      let matchedTokenCount = 0;
      for (const tok of activeTokens) {
        let tokHit = false;
        if (motifWords.has(tok)) {
          score += 20;
          tokHit = true;
        } else if (motifLower.includes(tok)) {
          score += 12;
          tokHit = true;
        }
        if (skusLower.some((s) => s.includes(tok))) {
          score += 16;
          tokHit = true;
        }
        if (!tokHit && nameWords.has(tok)) {
          score += 6;
          tokHit = true;
        }
        if (!tokHit && varWords.has(tok)) {
          score += 3;
          tokHit = true;
        }
        if (tokHit) matchedTokenCount += 1;
      }

      // Bonus when all motif tokens match
      if (matchedTokenCount === activeTokens.length && activeTokens.length > 1) {
        score += 15;
      }

      // Bilingual synonym matching (lower weight than direct token matches)
      for (const syn of synonymTokens) {
        if (motifWords.has(syn)) {
          score += 12;
        } else if (motifLower.includes(syn)) {
          score += 7;
        }
      }

      if (score <= 0) continue;
    }

    groups.push({
      motifId,
      motif,
      products,
      brands: Array.from(brandSet),
      skus: Array.from(skuSet),
      allVars: Array.from(varSet),
      primary,
      score,
    });
  }

  if (activeTokens.length > 0) {
    groups.sort(
      (a, b) =>
        b.score - a.score ||
        b.products.length - a.products.length ||
        a.motif.localeCompare(b.motif, "id")
    );
  } else {
    groups.sort((a, b) => a.motif.localeCompare(b.motif, "id"));
  }

  return { groups, totalListings };
}

/**
 * Total unique catalog motifs dynamically computed from model.xlsx ingestion.
 */
export function getTotalUniqueMotifCount(brand: string = ""): number {
  return buildUniqueMotifGroups({ brand }).groups.length;
}

/**
 * Telegram caps callback_data at 64 bytes, so a paginated catalog query has to
 * travel inside a button in a shortened form. Page 1 and page 2 must be built
 * from the EXACT same query string, otherwise the two pages slice different
 * result sets and motifs are skipped or repeated. So every catalog listing
 * canonicalizes its query through here first.
 *
 * shortcut: queries longer than 40 chars lose their trailing words (cut on a
 * word boundary, never mid-word). Fine for browsing; revisit if users start
 * searching with more than ~6 motif words.
 */
export const CATALOG_QUERY_MAX = 40;

export function canonicalCatalogQuery(query: string): string {
  const norm = String(query || "")
    .trim()
    .toLowerCase()
    .replace(/:/g, " ")
    .replace(/\s+/g, " ");
  if (norm.length <= CATALOG_QUERY_MAX) return norm;
  const cut = norm.slice(0, CATALOG_QUERY_MAX);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trim();
}

/**
 * Return ALL unique motifs (deduplicated by motifId) without any hard limit.
 */
export function getAllCatalogMotifs(options: {
  brand?: string;
  query?: string;
  stockMap?: StockMap;
} = {}): SelectableProduct[] {
  const stockMap = options.stockMap || kb.stock;
  const { groups } = buildUniqueMotifGroups({
    brand: options.brand,
    query: canonicalCatalogQuery(options.query || ""),
  });
  return groups.map((g) => groupToSelectable(g, stockMap));
}

/**
 * Paginated unique motif catalog listing shared identically by Website and Telegram Bot.
 */
export function listCatalogMotifsPage(options: {
  brand?: string;
  query?: string;
  page?: number;
  pageSize?: number;
  stockMap?: StockMap;
  mode?: "all" | "search";
} = {}): CatalogPageResult {
  const brand = normalizeBrandFilter(options.brand || "");
  const query = canonicalCatalogQuery(options.query || "");
  const stockMap = options.stockMap || kb.stock;
  const { groups, totalListings } = buildUniqueMotifGroups({ brand, query });

  const totalMotifs = groups.length;
  const pageSize = Math.min(200, Math.max(1, Math.round(Number(options.pageSize) || 20)));
  const totalPages = Math.max(1, Math.ceil(totalMotifs / pageSize));
  const page = Math.max(1, Math.min(totalPages, Math.round(Number(options.page) || 1)));
  const start = (page - 1) * pageSize;
  const items = groups.slice(start, start + pageSize).map((g) => groupToSelectable(g, stockMap));

  return {
    mode: options.mode || (query ? "search" : "all"),
    brand,
    query,
    page,
    pageSize,
    totalPages,
    totalMotifs,
    totalListings,
    items,
  };
}

/**
 * Deduplicated keyword search across ALL catalog products (including items
 * without SKU or without variations). Deduplicates strictly by motifId so
 * multiple SKUs of the same motif never crowd out other motifs.
 */
export function searchProducts(
  query: string,
  limit: number = 12,
  brandFilter: string = ""
): Array<{ product: ProductItem; score: number }> {
  const { groups } = buildUniqueMotifGroups({ brand: brandFilter, query });
  const safeLimit = limit > 0 ? limit : groups.length;
  return groups.slice(0, safeLimit).map((g) => ({
    product: g.primary,
    score: g.score,
  }));
}

export interface CatalogListIntent {
  isListAll: boolean;
  brand: string;
  themeQuery: string;
}

/**
 * Detect whether a user query is asking to list/browse all motifs (globally,
 * by phone brand, or by theme) rather than asking a narrow Q&A question.
 */
export function detectCatalogListIntent(query: string): CatalogListIntent {
  const q = String(query || "").trim();
  const brand = wantedBrand(q);
  const motifTokens = extractMotifTokens(q);
  const themeQuery = motifTokens.join(" ");

  // Explicit "show all / list all motifs" phrasing
  const explicitAllPattern =
    /\b(semua|seluruh|daftar|list|katalog|catalog|tampilkan\s+semua|lihat\s+semua|all)\b.*\b(motif|desain|design|variasi|produk|casing|case)\b|\b(motif|desain|design|variasi)\b.*\b(semua|seluruh|lengkap|apa\s+saja|apa\s+aja|tersedia|yang\s+ada|all)\b/i;

  if (explicitAllPattern.test(q)) {
    return { isListAll: true, brand, themeQuery };
  }

  // User mentions motif/desain/katalog/variasi without any specific motif keyword
  // e.g. "casing samsung s24 ada motif apa?", "motif casing iphone", "variasi motif"
  const asksAboutMotif = /\b(motif|motifnya|desain|design|katalog|variasi|pilihan)\b/i.test(q);
  const asksCustomOnly = /\b(custom\s+(gambar|desain|foto)|gambar\s+sendiri|desain\s+sendiri|request\s+desain)\b/i.test(q);
  if (asksAboutMotif && motifTokens.length === 0 && !asksCustomOnly) {
    return { isListAll: true, brand, themeQuery: "" };
  }

  return { isListAll: false, brand, themeQuery };
}

function escapeHtmlBasic(value: unknown): string {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Format a clean, deterministic, emoji-free HTML catalog answer shared by
 * Website and Telegram Bot.
 */
export function formatCatalogPageAnswer(
  catalog: CatalogPageResult,
  matchedStocks: StockItem[] = [],
  options: { isTelegram?: boolean } = {}
): string {
  const lines: string[] = [];

  if (matchedStocks.length > 0) {
    lines.push("<b>Stok casing</b>");
    for (const s of matchedStocks.slice(0, 4)) {
      lines.push(
        `• ${escapeHtmlBasic(s.model)} — <b>${s.total_stock} unit</b> (${stockLabel(s.total_stock)})`
      );
    }
    lines.push("");
  }

  const scopeParts: string[] = [];
  if (catalog.query) scopeParts.push(`"${escapeHtmlBasic(catalog.query)}"`);
  if (catalog.brand) scopeParts.push(brandDisplayLabel(catalog.brand));
  const scopeLabel = scopeParts.length > 0 ? ` — ${scopeParts.join(" · ")}` : "";

  if (catalog.totalMotifs === 0) {
    lines.push(
      `<b>Katalog Motif${scopeLabel}</b>`,
      `Tidak ditemukan motif yang cocok dengan pencarian tersebut.`,
      "",
      `Coba kata kunci lain atau ketik "tampilkan semua motif" untuk melihat seluruh katalog.`
    );
    return lines.join("\n");
  }

  const startNum = (catalog.page - 1) * catalog.pageSize + 1;
  const endNum = startNum + catalog.items.length - 1;

  lines.push(
    `<b>Daftar Variasi Motif Produk${scopeLabel}</b>`,
    `Total: <b>${catalog.totalMotifs} motif unik</b> (dari ${catalog.totalListings} produk di model.xlsx)`,
    `Menampilkan: <b>${startNum}–${endNum}</b> · Halaman <b>${catalog.page}/${catalog.totalPages}</b>`,
    ""
  );

  catalog.items.forEach((item, idx) => {
    const num = startNum + idx;
    const skuPart = item.sku ? ` — <code>${escapeHtmlBasic(item.sku)}</code>` : "";
    const brandText = item.brand || "-";
    const varInfo =
      item.variantsCount && item.variantsCount > 0 ? ` · ${item.variantsCount} tipe` : "";
    lines.push(
      `${num}. <b>${escapeHtmlBasic(item.motif)}</b>${skuPart} (${escapeHtmlBasic(brandText)}${varInfo})`
    );
  });

  lines.push("");
  if (catalog.totalPages > 1) {
    lines.push(
      options.isTelegram
        ? `Gunakan tombol <b>Berikutnya</b> untuk halaman lain atau <b>Kirim Semua Bertahap</b> untuk menerima seluruh ${catalog.totalMotifs} motif unik.`
        : `Gunakan tombol navigasi halaman atau <b>Tampilkan Semua</b> di bawah untuk melihat seluruh ${catalog.totalMotifs} motif unik.`
    );
  } else {
    lines.push(`Seluruh ${catalog.totalMotifs} motif unik yang cocok telah ditampilkan tanpa duplikasi.`);
  }

  return lines.join("\n");
}

/**
 * Main RAG Query Processor — unified for Website and Telegram Bot.
 */
export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface ProcessRagOptions {
  catalogPage?: number;
  catalogPageSize?: number;
  isTelegram?: boolean;
}

export async function processRagQuery(
  query: string,
  env: Env,
  history: ChatTurn[] = [],
  options: ProcessRagOptions = {}
): Promise<RagResponse> {
  const stockDbReady = await ensureStockDb(env);
  const stockMap = await getStockMap(env);
  const stockItems = Object.values(stockMap);
  const totalUniqueMotifs = getTotalUniqueMotifCount();
  const matchedStocks = findMatchingStock(query, stockMap);
  const targetBrand = wantedBrand(query);
  const motifTokens = extractMotifTokens(query);
  const listIntent = detectCatalogListIntent(query);

  // 0. Deterministic Full-Catalog / All-Motifs Listing Mode
  // Guarantees 100% motif coverage without vector Top-K truncation or LLM caps.
  if (listIntent.isListAll) {
    const pageSize = options.catalogPageSize || (options.isTelegram ? 25 : 20);
    const page = options.catalogPage || 1;
    const catalog = listCatalogMotifsPage({
      brand: listIntent.brand,
      query: listIntent.themeQuery,
      page,
      pageSize,
      stockMap,
      mode: listIntent.themeQuery ? "search" : "all",
    });

    const sources: Array<{ id: string; title: string; type: string; score?: number }> = [];
    for (const s of matchedStocks) {
      sources.push({ id: `stock_${s.model}`, title: `Stok ${s.model}`, type: "stock" });
    }
    sources.push({
      id: "catalog_all_motifs",
      title: `Katalog model.xlsx (${catalog.totalMotifs} motif unik / ${catalog.totalListings} produk)`,
      type: "product",
    });

    const answer = formatCatalogPageAnswer(catalog, matchedStocks, {
      isTelegram: options.isTelegram,
    });

    return {
      answer,
      topProductPhoto: catalog.items.length === 1 ? catalog.items[0].cover : undefined,
      matchedProducts: catalog.items,
      matchedStocks,
      catalog,
      sources,
      trace: {
        stockSource: stockDbReady ? "d1" : "snapshot",
        stockModels: stockItems.length,
        stockUnits: stockItems.reduce((sum, item) => sum + item.total_stock, 0),
        vectorUsed: false,
        vectorMatches: 0,
        productMatches: catalog.totalMotifs,
        uniqueMotifsTotal: totalUniqueMotifs,
        contextDocs: catalog.items.length + matchedStocks.length,
        generatedBy: "catalog",
      },
    };
  }

  let relevantDocs: string[] = [];
  let sources: Array<{ id: string; title: string; type: string; score?: number }> = [];
  const sourceKeys = new Set<string>();
  const seenMotifIds = new Set<string>();
  const orderedProducts: SelectableProduct[] = [];
  let topPhoto: string | undefined = undefined;
  let vectorMatches = 0;
  let productMatches = 0;
  let aiGenerated = false;

  function addSource(source: { id: string; title: string; type: string; score?: number }) {
    const key = `${source.type}:${source.id}`;
    if (sourceKeys.has(key)) return;
    sourceKeys.add(key);
    sources.push(source);
  }

  // 1. Add Stock Information Context if matched or if asking about general stock
  const isStockQuery =
    /stok|stock|ready|sisa|ada berapa|tersedia|gudang/i.test(query);

  if (matchedStocks.length > 0) {
    for (const s of matchedStocks) {
      relevantDocs.push(
        `[STOK GUDANG] Tipe: ${s.model} | Total Tersedia: ${s.total_stock} unit | Status: ${s.status} (Stok awal: ${s.senin_stock}, Perubahan: ${s.change})`
      );
      addSource({
        id: `stock_${s.model}`,
        title: `Stok ${s.model}`,
        type: "stock",
      });
    }
  } else if (isStockQuery && /iphone/i.test(query)) {
    const topStocked = stockItems
      .slice()
      .sort((a, b) => b.total_stock - a.total_stock)
      .slice(0, 5)
      .map((s) => `${s.model}: ${s.total_stock} unit`)
      .join(", ");

    const totalUnits = stockItems.reduce((sum, item) => sum + item.total_stock, 0);
    relevantDocs.push(
      `[STOK GUDANG MASTER] Flazzstore memiliki ${stockItems.length} tipe iPhone dengan total ${totalUnits} unit. Model stok terbanyak saat ini: ${topStocked}. Total model lengkap dari iPhone 7 Plus hingga iPhone 18 Pro Max.`
    );
    addSource({
      id: "stock_master",
      title: "Ringkasan Stok iPhone",
      type: "stock_overview",
    });
  }

  // 2. Motif / Product Search (only when query actually contains motif/theme/SKU keywords,
  // preventing stock-only questions like "Stok iPhone 15 Pro Max" from pulling random motifs)
  let vectorUsed = false;
  let searchCatalog: CatalogPageResult | undefined = undefined;

  if (motifTokens.length > 0) {
    const themeQuery = motifTokens.join(" ");

    // 2a. Full deduplicated motif search across ALL 1,113 catalog motif listings
    const fullSearch = buildUniqueMotifGroups({
      brand: targetBrand,
      query: themeQuery,
    });
    productMatches = fullSearch.groups.length;

    // 2b. Semantic Vectorize augmentation (Top-K=24, deduplicated strictly by motifId)
    const vectorExtraProducts: Array<{ product: ProductItem; score: number }> = [];
    if (env.VECTOR_INDEX && env.AI) {
      try {
        const embeddingModel = env.EMBEDDING_MODEL || "@cf/baai/bge-m3";
        const embedRes: any = await env.AI.run(embeddingModel, {
          text: [query],
        });

        const vector = embedRes.data?.[0] || embedRes[0];
        if (vector && Array.isArray(vector)) {
          const queryRes: any = await env.VECTOR_INDEX.query(vector, {
            topK: 24,
            returnMetadata: "all",
          });

          if (queryRes.matches && queryRes.matches.length > 0) {
            vectorUsed = true;
            vectorMatches = queryRes.matches.length;
            const minScore = 0.42;

            for (const match of queryRes.matches) {
              if (typeof match.score === "number" && match.score < minScore) continue;
              const meta = match.metadata || {};
              const metaType = String(meta.type || "");

              if (metaType === "stock_item") {
                if (
                  meta.model &&
                  !matchedStocks.some((s) => s.model === meta.model)
                ) {
                  relevantDocs.push(
                    `[STOK GUDANG] Tipe: ${meta.model} | Total tersedia: ${meta.total_stock} unit`
                  );
                  addSource({
                    id: match.id,
                    title: `Stok ${meta.model}`,
                    type: "vector_match",
                    score: match.score,
                  });
                }
                continue;
              }
              if (metaType === "stock_overview") continue;
              if (meta.is_custom_service === true) continue;

              const catalogMatch =
                findProductByIdOrSku(String(meta.product_id || "")) ||
                findProductByIdOrSku(String(meta.sku || ""));
              if (!catalogMatch || isCustomServiceProduct(catalogMatch)) continue;

              if (
                targetBrand &&
                brandGroup(catalogMatch.brand, catalogMatch.name) !== targetBrand
              ) {
                continue;
              }

              const mid = getProductMotifId(catalogMatch);
              if (seenMotifIds.has(mid)) continue;

              // Only accept semantic neighbors when keyword search had few hits,
              // or when vector score is genuinely strong (>= 0.58)
              const motifWords = tokenize(getProductMotif(catalogMatch));
              const hasLexicalOverlap = motifWords.some((t) => motifTokens.includes(t));
              if (!hasLexicalOverlap && (typeof match.score !== "number" || match.score < 0.58)) {
                continue;
              }

              vectorExtraProducts.push({ product: catalogMatch, score: match.score || 0.5 });
            }
          }
        }
      } catch (vErr) {
        console.warn("Vectorize search error, falling back to local index:", vErr);
      }
    }

    // 2c. Merge deterministic motif groups first, then high-confidence unique semantic matches
    for (const group of fullSearch.groups) {
      if (seenMotifIds.has(group.motifId)) continue;
      seenMotifIds.add(group.motifId);
      orderedProducts.push(groupToSelectable(group, stockMap));
    }

    for (const vItem of vectorExtraProducts) {
      const mid = getProductMotifId(vItem.product);
      if (seenMotifIds.has(mid)) continue;
      seenMotifIds.add(mid);
      orderedProducts.push(toSelectableProduct(vItem.product, stockMap));
    }

    productMatches = orderedProducts.length;

    // Build paginated search catalog payload so Website & Telegram can browse ALL matched unique motifs
    if (orderedProducts.length > 0) {
      const pageSize = options.catalogPageSize || (options.isTelegram ? 25 : 20);
      const totalPages = Math.max(1, Math.ceil(orderedProducts.length / pageSize));
      const page = Math.max(1, Math.min(totalPages, options.catalogPage || 1));
      const start = (page - 1) * pageSize;

      searchCatalog = {
        mode: "search",
        brand: targetBrand,
        query: themeQuery,
        page,
        pageSize,
        totalPages,
        totalMotifs: orderedProducts.length,
        totalListings: fullSearch.totalListings,
        items: orderedProducts.slice(start, start + pageSize),
      };

      // Feed up to 12 diverse unique motifs into LLM context (no artificial 3-item cap!)
      const contextSlice = orderedProducts.slice(0, 12);
      for (const sp of contextSlice) {
        const rawProd = findProductByIdOrSku(sp.id);
        const vars = rawProd?.vars || [];
        const skuPart = sp.sku ? ` | SKU: ${sp.sku}` : "";
        const typesPreview = formatProductTypes(vars, 4, sp.brand, query);
        relevantDocs.push(
          `[KATALOG PRODUK] Motif: ${sp.motif}${skuPart} | Brand: ${sp.brand} | Jumlah tipe: ${sp.variantsCount || vars.length}${typesPreview ? ` | Contoh tipe: ${typesPreview}` : ""}`
        );
        if (!topPhoto && sp.cover) {
          topPhoto = sp.cover;
        }
        addSource({
          id: sp.motifId || sp.id,
          title: sp.motif,
          type: "product",
        });
      }

      if (orderedProducts.length > contextSlice.length) {
        relevantDocs.push(
          `[INFO KATALOG] Total ditemukan ${orderedProducts.length} motif unik yang cocok untuk "${themeQuery}" (sudah bebas duplikasi). ${orderedProducts.length - contextSlice.length} motif unik lainnya dapat dilihat melalui navigasi halaman.`
        );
      }
    }
  }

  // Custom design service context
  const asksCustom =
    /(custom|desain\s+sendiri|gambar\s+sendiri|request\s+desain|pesan\s+desain)/i.test(
      query
    );
  if (asksCustom) {
    relevantDocs.push(
      `[LAYANAN] Flazzstore menerima pesanan custom desain gambar sendiri. Pelanggan cukup mengirim gambar/desain yang diinginkan, lalu memilih tipe HP. Tidak ada batas motif katalog untuk custom.`
    );
  }

  if (relevantDocs.length === 0) {
    relevantDocs.push(
      `Flazzstore menyediakan ${totalUniqueMotifs} variasi motif unik dari ${kb.products.length} produk casing custom untuk iPhone, Samsung (Galaxy Z Flip, Z Fold, S Series, A Series), Google Pixel, dan Vivo. Pelanggan juga dapat meminta "tampilkan semua motif" untuk melihat seluruh daftar motif, atau memesan custom gambar sendiri.`
    );
  }

  // 4. Generate Answer using Cloudflare Workers AI (Llama 3.3)
  const systemPrompt = `Anda adalah Asisten Virtual Flazzstore (customer support RAG) untuk Telegram dan web.
Jawab dalam Bahasa Indonesia yang ramah, singkat, akurat, dan rapi.

Gunakan HANYA informasi dari [KONTEKS]. Jangan mengarang stok, SKU, harga, motif, atau tipe HP.

Aturan format:
1. Mulai dengan "Halo Kak!" lalu satu baris kosong. Untuk jawaban lanjutan, langsung jawab tanpa mengulang sapaan.
2. Jika [KONTEKS] memuat [STOK GUDANG] untuk tipe iPhone yang ditanyakan, SELALU tulis bagian <b>Stok casing</b>. Format: "• <model> — <jumlah> unit (<status>)". Gunakan status singkat: Ready, Stok sedang, Stok rendah, Sangat terbatas, atau Habis.
3. Jika ada produk di [KONTEKS], tulis bagian <b>Desain terkait</b>. Tampilkan SEMUA motif unik yang ada di [KONTEKS] (jangan membatasi hanya 3 produk dan JANGAN pernah mengulang motif yang sama). Format:
   • <b>Motif</b> — <code>SKU</code>
     <brand> · <jumlah> tipe (contoh tipe)
   Gunakan angka "Jumlah tipe" dari konteks apa adanya. Jika produk tidak punya SKU, tulis nama motif saja tanpa <code> dan tanpa kata "SKU".
   Jika [INFO KATALOG] menyebutkan masih ada motif unik lain, informasikan jumlah total motif uniknya.
4. Sebutkan layanan custom gambar HANYA jika [LAYANAN] ada di konteks.
5. Jika tidak ada stok atau produk yang cocok, jelaskan secara singkat bahwa tersedia ${totalUniqueMotifs} motif unik di katalog dan sarankan mengetik "tampilkan semua motif" atau menyebut motif/tipe HP yang dicari.
6. Akhiri dengan satu kalimat ajakan singkat, maksimal 14 kata.
7. Jangan gunakan emoji. Jangan memakai tabel markdown. Jangan menyebut "[KONTEKS]" atau "dokumen".
8. Jangan menambahkan paragraf basa-basi atau ringkasan ulang.`;

  const contextText = relevantDocs.join("\n\n");
  const userPrompt = `Pertanyaan Pelanggan: "${query}"\n\n[KONTEKS Flazzstore]:\n${contextText}\n\nTulis jawaban final sesuai aturan format di atas:`;

  const safeHistory = history
    .filter(
      (turn) =>
        turn &&
        (turn.role === "user" || turn.role === "assistant") &&
        typeof turn.content === "string"
    )
    .slice(-6)
    .map((turn) => ({
      role: turn.role,
      content: turn.content
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 700),
    }))
    .filter((turn) => turn.content.length > 0);

  let answer = "";

  if (env.AI) {
    try {
      const llmModel = env.DEFAULT_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
      const aiResponse: any = await env.AI.run(llmModel, {
        messages: [
          { role: "system", content: systemPrompt },
          ...safeHistory,
          { role: "user", content: userPrompt },
        ],
        max_tokens: 900,
        temperature: 0.25,
      });

      answer = aiResponse.response || aiResponse.text || "";
      aiGenerated = Boolean(answer);
    } catch (aiErr) {
      console.error("Workers AI generation error:", aiErr);
    }
  }

  if (!answer) {
    answer = generateFallbackAnswer(
      query,
      matchedStocks,
      orderedProducts,
      totalUniqueMotifs
    );
  }

  const pageProducts = searchCatalog ? searchCatalog.items : orderedProducts;

  return {
    answer,
    topProductPhoto: topPhoto,
    matchedProducts: pageProducts,
    matchedStocks,
    catalog: searchCatalog,
    sources,
    trace: {
      stockSource: stockDbReady ? "d1" : "snapshot",
      stockModels: stockItems.length,
      stockUnits: stockItems.reduce((sum, item) => sum + item.total_stock, 0),
      vectorUsed,
      vectorMatches,
      productMatches,
      uniqueMotifsTotal: totalUniqueMotifs,
      contextDocs: relevantDocs.length,
      generatedBy: aiGenerated ? "workers-ai" : "fallback",
    },
  };
}

function formatProductTypes(
  vars: string[],
  limit = 3,
  brand = "",
  query = ""
): string {
  const cleaned = vars
    .map((value) =>
      String(value || "")
        .replace(/^Iphone\b/i, "iPhone")
        .replace(/\s+/g, " ")
        .trim()
    )
    .filter(Boolean)
    .filter((value) => !/^type\s*hp\s*lain/i.test(value))
    .map((value) => {
      const label = brand.toLowerCase();
      if (label === "iphone") return value.replace(/^iPhone\s+/i, "");
      if (label === "samsung") return value.replace(/^Samsung\s+/i, "");
      if (label.includes("google")) return value.replace(/^(Google\s+)?(Pixel\s+)?/i, "");
      if (label === "vivo") return value.replace(/^Vivo\s+/i, "");
      return value;
    })
    .filter(Boolean);
  const unique = Array.from(new Set(cleaned));
  if (unique.length === 0) return "";

  const queryTokens = tokenize(query);
  const ranked = unique.map((value, index) => {
    const lower = value.toLowerCase();
    let score = 0;
    for (const token of queryTokens) {
      const pattern = new RegExp(
        `\\b${token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
        "i"
      );
      if (pattern.test(lower)) score += 1;
    }
    return { value, index, score };
  });
  ranked.sort((a, b) => b.score - a.score || a.index - b.index);

  const shown = ranked.slice(0, limit).map((item) => item.value).join(", ");
  const remaining = unique.length - limit;
  return remaining > 0 ? `${shown}, +${remaining} tipe lain` : shown;
}

export function stockLabel(total: number): string {
  if (total <= 0) return "Habis";
  if (total <= 5) return "Sangat terbatas";
  if (total <= 15) return "Stok rendah";
  if (total <= 30) return "Stok sedang";
  return "Ready";
}

/**
 * Smart deterministic fallback response generator (zero duplicates, full motif awareness).
 */
function generateFallbackAnswer(
  query: string,
  matchedStocks: StockItem[],
  matchedProducts: SelectableProduct[],
  totalUniqueMotifs: number
): string {
  const lines: string[] = ["Halo Kak!", ""];

  if (matchedStocks.length > 0) {
    lines.push("<b>Stok casing</b>");
    for (const s of matchedStocks) {
      lines.push(
        `• ${escapeHtmlBasic(s.model)} — <b>${s.total_stock} unit</b> (${stockLabel(s.total_stock)})`
      );
    }
    lines.push("");
  }

  if (matchedProducts.length > 0) {
    const shown = matchedProducts.slice(0, 12);
    lines.push(`<b>Desain terkait (${matchedProducts.length} motif unik)</b>`);
    for (const sp of shown) {
      const skuPart = sp.sku ? ` — <code>${escapeHtmlBasic(sp.sku)}</code>` : "";
      lines.push(`• <b>${escapeHtmlBasic(sp.motif)}</b>${skuPart}`);
      const rawProd = findProductByIdOrSku(sp.id);
      const types = formatProductTypes(rawProd?.vars || [], 3, sp.brand, query);
      const count = sp.variantsCount || rawProd?.vars.length || 0;
      const typeCount = count ? ` · ${count} tipe` : "";
      lines.push(`  ${escapeHtmlBasic(sp.brand)}${typeCount}${types ? ` (${escapeHtmlBasic(types)})` : ""}`);
    }
    if (matchedProducts.length > shown.length) {
      lines.push(
        `<i>+${matchedProducts.length - shown.length} motif unik lainnya tersedia pada navigasi halaman di bawah.</i>`
      );
    }
    lines.push("");
  }

  if (matchedStocks.length === 0 && matchedProducts.length === 0) {
    lines.push(
      `Flazzstore menyediakan <b>${totalUniqueMotifs} variasi motif unik</b> (${kb.products.length} produk) untuk iPhone, Samsung Galaxy (Z Flip, Z Fold, S Series, A Series), Google Pixel, dan Vivo. Bisa juga custom gambar sendiri.`,
      "",
      `Ketik "tampilkan semua motif" untuk melihat seluruh daftar motif, atau sebutkan tipe HP/motif yang Kakak cari.`
    );
  } else {
    lines.push("Ada tipe atau motif lain yang ingin dicek?");
  }

  return lines.join("\n");
}

type VectorDoc = {
  id: string;
  type: "stock_overview" | "stock_item" | "product";
  title: string;
  text: string;
  metadata: Record<string, any>;
};

function stockDocId(model: string): string {
  return `stock_${model.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
}

export function buildStockDocuments(
  stockMap: StockMap = kb.stock,
  onlyModel?: string
): VectorDoc[] {
  const docs: VectorDoc[] = [];
  const stockItems = Object.values(stockMap);
  const totalStock = stockItems.reduce((acc, curr) => acc + curr.total_stock, 0);

  docs.push({
    id: "doc_stock_master_overview",
    type: "stock_overview",
    title: "Ringkasan Total Stok Casing iPhone Flazzstore",
    text: `Laporan Inventaris Stok Casing Flazzstore iPhone: Total stok gudang adalah ${totalStock} unit untuk ${stockItems.length} tipe iPhone dari iPhone 7 Plus hingga iPhone 18. Stok fisik ini adalah casing polos yang siap dicetak custom sesuai desain motif pilihan pelanggan.`,
    metadata: {
      type: "stock_overview",
      total_inventory: totalStock,
      models_count: stockItems.length,
    },
  });

  const selected = onlyModel
    ? stockItems.filter((item) => item.model === onlyModel)
    : stockItems;

  for (const item of selected) {
    docs.push({
      id: stockDocId(item.model),
      type: "stock_item",
      title: `Stok Casing ${item.model}`,
      text: `Informasi Stok Casing Flazzstore untuk tipe ${item.model}: Total stok tersedia ${item.total_stock} unit (${item.status}). Stok awal minggu ${item.senin_stock} unit. Siap dipesan custom.`,
      metadata: {
        type: "stock_item",
        model: item.model,
        total_stock: item.total_stock,
        status: item.status,
      },
    });
  }

  return docs;
}

export async function syncStockVectors(
  env: Env,
  stockMap: StockMap,
  onlyModel?: string
): Promise<boolean> {
  if (!env.VECTOR_INDEX || !env.AI) return false;

  try {
    const docs = buildStockDocuments(stockMap, onlyModel);
    const embeddingModel = env.EMBEDDING_MODEL || "@cf/baai/bge-m3";
    const embedRes: any = await env.AI.run(embeddingModel, {
      text: docs.map((doc) => `${doc.title}: ${doc.text}`),
    });
    const vectorsData = embedRes.data || embedRes;

    await env.VECTOR_INDEX.upsert(
      docs.map((doc, idx) => ({
        id: doc.id,
        values: vectorsData[idx],
        metadata: {
          type: doc.type,
          title: doc.title,
          text: doc.text.slice(0, 1000),
          ...doc.metadata,
        },
      }))
    );
    return true;
  } catch (err) {
    console.error("Failed to sync stock vectors:", err);
    return false;
  }
}

/**
 * Dynamically generate all RAG chunk documents for Vectorize — motif-first text
 * and metadata in 100% parity with scripts/ingest.py.
 */
export function getAllRagDocuments(stockMap: StockMap = kb.stock): VectorDoc[] {
  const docs: VectorDoc[] = buildStockDocuments(stockMap);

  for (const p of kb.products) {
    const motif = getProductMotif(p);
    const motifId = getProductMotifId(p);
    const brand = displayBrand(p.brand, p.name);
    const sku = p.sku ? cleanSku(p.sku) : "";
    const isCustom = isCustomServiceProduct(p);
    const varsStr = (p.vars || []).join(", ") || "Hubungi admin untuk tipe lain";

    docs.push({
      id: `prod_${p.id}`,
      type: "product",
      title: `${motif} (${brand})`,
      text: `Motif Casing: ${motif}. ID Motif: ${motifId}. Brand: ${brand}. SKU: ${sku || "-"}. Judul Produk: ${p.name}. Tipe HP yang didukung (${(p.vars || []).length}): ${varsStr}.`,
      metadata: {
        type: "product",
        product_id: p.id,
        motif,
        motif_id: motifId,
        is_custom_service: isCustom,
        sku,
        brand,
        cover_image: p.cover,
        variations_count: (p.vars || []).length,
      },
    });
  }

  return docs;
}
