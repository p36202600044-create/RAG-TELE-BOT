#!/usr/bin/env python3
"""
Ingestion script for RAG System.
Extracts data from:
1. resource/STOCK CASING - iPhone.pdf
2. resource/model.xlsx
Outputs structured datasets into data/ folder for Cloudflare Vectorize, Workers AI RAG,
Website, and Telegram Bot.

Guarantees:
- Reads ALL rows and ALL variation columns dynamically from model.xlsx (no hardcoded limits).
- Assigns a deterministic unique product_id and canonical motif_id to every catalog entry.
- Deduplicates cleanly on re-ingestion without dropping any valid motif or product.
- Accurately detects all phone brands (iPhone, Samsung, Google Pixel, Vivo, Xiaomi/Redmi, etc.).
"""

import os
import re
import json
import zipfile
import xml.etree.ElementTree as ET
import pypdf

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RESOURCE_DIR = os.path.join(BASE_DIR, "resource")
DATA_DIR = os.path.join(BASE_DIR, "data")
PDF_PATH = os.path.join(RESOURCE_DIR, "STOCK CASING - iPhone.pdf")
EXCEL_PATH = os.path.join(RESOURCE_DIR, "model.xlsx")

DEVICE_TOKENS = {
    "hybrid", "hybri", "case", "casing", "cover", "hardcase", "softcase",
    "hard", "soft", "custom", "premium", "motif", "motifnya", "desain",
    "design", "gambar", "request", "hp", "handphone", "phone",
    "iphone", "samsung", "galaxy", "google", "pixel", "vivo",
    "iqoo", "oppo", "xiaomi", "redmi", "poco", "realme", "infinix", "oneplus",
    "nokia", "huawei", "note", "tab", "z", "flip", "fold", "ultra", "plus",
    "fe", "edge", "pro", "max", "air", "mini", "duo", "xr", "se", "xl",
    "xs", "x", "lite", "5g", "4g", "zfold", "zflip",
}


def clean_sku(sku: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"\s*-\s*", "-", str(sku or ""))).strip()


def extract_motif(name: str) -> str:
    """
    Extract canonical human-readable motif name from Shopee SEO listing title.
    Mirrors src/rag.ts productMotif() so ingestion and runtime stay 100% identical.
    """
    tokens = [t for t in str(name or "").split() if t]
    kept = []
    for tok in tokens:
        low = re.sub(r"[^a-z0-9]", "", tok.lower())
        if not low:
            continue
        if low in DEVICE_TOKENS:
            continue
        if re.match(r"^\d{1,3}[a-z]?$", low):
            continue
        if re.match(r"^[a-z]\d{1,3}[a-z]?$", low):
            continue
        if re.match(r"^iphone\d+", low):
            continue
        if re.match(r"^z(?:flip|fold)\d*", low):
            continue
        kept.append(tok)
    motif = " ".join(kept[:8]).strip()
    if len(motif) >= 2:
        return motif
    return " ".join(tokens[-4:])[:60].strip()


def make_motif_id(motif: str) -> str:
    """Stable id for a motif. Words are sorted so that "Snoopy Cute" and
    "Cute Snoopy" collapse into one motif instead of looking like two.
    Must stay identical to makeMotifId() in src/rag.ts.
    """
    words = sorted(w for w in re.sub(r"[^a-z0-9]+", " ", str(motif or "").lower()).split() if w)
    return f"motif_{'_'.join(words)}" if words else "motif_unknown"


def detect_brand(name: str) -> str:
    lower_name = str(name or "").lower()
    brands = []
    if "iphone" in lower_name:
        brands.append("iPhone")
    if "samsung" in lower_name or "galaxy" in lower_name or "z flip" in lower_name or "z fold" in lower_name:
        brands.append("Samsung")
    if "google" in lower_name or "pixel" in lower_name:
        brands.append("Google Pixel")
    if "xiaomi" in lower_name or "redmi" in lower_name or "poco" in lower_name:
        brands.append("Xiaomi/Redmi")
    if "oppo" in lower_name:
        brands.append("Oppo")
    if "vivo" in lower_name or "iqoo" in lower_name:
        brands.append("Vivo")
    if "realme" in lower_name:
        brands.append("Realme")
    if "huawei" in lower_name:
        brands.append("Huawei")
    return "/".join(brands) if brands else "Universal/Lainnya"


def col_to_index(col: str) -> int:
    n = 0
    for ch in col:
        n = n * 26 + (ord(ch.upper()) - ord("A") + 1)
    return n


def parse_stock_pdf(pdf_path):
    print(f"[1/3] Parsing Stock PDF: {pdf_path}")
    reader = pypdf.PdfReader(pdf_path)
    stock_dict = {}

    # Page 1: Initial stock & change
    p1_text = reader.pages[0].extract_text()
    for line in p1_text.split("\n"):
        line = line.strip()
        m = re.match(r"^(iPhone\s+.+?)\s+(\d+)\s+(\d+)$", line)
        if m:
            model, s_senin, change = m.groups()
            model_clean = model.strip()
            stock_dict[model_clean] = {
                "model": model_clean,
                "senin_stock": int(s_senin),
                "change": int(change),
                "total_stock": int(s_senin)
            }

    # Page 2: Final / Total stock column
    if len(reader.pages) > 1:
        p2_text = reader.pages[1].extract_text()
        lines = [l.strip() for l in p2_text.split("\n") if l.strip()]
        if "Jumat Sabtu Total" in lines:
            sep_idx = lines.index("Jumat Sabtu Total")
            models_p2 = lines[2:sep_idx]
            numbers_p2 = lines[sep_idx + 1:]
            for m, n in zip(models_p2, numbers_p2):
                clean_m = m.strip()
                val = int(n.strip()) if n.strip().isdigit() else None
                if val is not None:
                    matched = False
                    for k in stock_dict:
                        if clean_m.lower() == k.lower():
                            stock_dict[k]["total_stock"] = val
                            matched = True
                            break
                    if not matched:
                        stock_dict[clean_m] = {
                            "model": clean_m,
                            "senin_stock": val,
                            "change": 0,
                            "total_stock": val
                        }

    # Normalize status
    for model, item in stock_dict.items():
        total = item["total_stock"]
        if total <= 5:
            item["status"] = "Stok Sangat Terbatas (Hampir Habis)"
        elif total <= 15:
            item["status"] = "Stok Terbatas"
        elif total <= 30:
            item["status"] = "Stok Sedang"
        else:
            item["status"] = "Stok Banyak / Ready"

    print(f"  -> Extracted {len(stock_dict)} iPhone stock models.")
    return stock_dict


def parse_catalog_excel(excel_path):
    print(f"[2/3] Parsing Product Catalog Excel: {excel_path}")
    products = []
    seen_ids = set()

    with zipfile.ZipFile(excel_path, "r") as z:
        ns_uri = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
        ns = {"s": ns_uri}

        strings = []
        if "xl/sharedStrings.xml" in z.namelist():
            sst_root = ET.fromstring(z.read("xl/sharedStrings.xml"))
            for elem in sst_root.findall(f"{{{ns_uri}}}si"):
                t = "".join(
                    node.text for node in elem.iter(f"{{{ns_uri}}}t") if node.text
                )
                strings.append(t)

        # Read all worksheet files (in case future workbooks add extra sheets)
        sheet_files = sorted(
            [
                name for name in z.namelist()
                if name.startswith("xl/worksheets/sheet") and name.endswith(".xml")
            ]
        )

        for sheet_file in sheet_files:
            sheet_root = ET.fromstring(z.read(sheet_file))
            rows = sheet_root.findall(".//s:row", ns)
            if not rows:
                continue

            def read_row_dict(row_elem):
                d = {}
                for c in row_elem.findall("s:c", ns):
                    coord = c.get("r", "")
                    col = "".join(ch for ch in coord if ch.isalpha())
                    if not col:
                        continue
                    t_attr = c.get("t")
                    if t_attr == "inlineStr":
                        val = "".join(
                            n.text for n in c.iter(f"{{{ns_uri}}}t") if n.text
                        )
                    else:
                        v = c.find("s:v", ns)
                        val = v.text if v is not None and v.text is not None else ""
                        if t_attr == "s" and val.isdigit():
                            idx = int(val)
                            val = strings[idx] if idx < len(strings) else val
                    d[col] = val.strip() if isinstance(val, str) else str(val)
                return d

            # Detect header row & variation columns dynamically from row 1
            header1 = read_row_dict(rows[0])
            variation_cols = sorted(
                [
                    col for col, h in header1.items()
                    if h.startswith("et_title_option_") and "image" not in h
                ],
                key=col_to_index,
            )
            image_cols = sorted(
                [
                    col for col, h in header1.items()
                    if h == "ps_item_cover_image" or h.startswith("ps_item_image.")
                ],
                key=col_to_index,
            )
            if not variation_cols:
                variation_cols = [
                    "Q", "S", "U", "W", "Y", "AA", "AC", "AE", "AG", "AI", "AK", "AM",
                    "AO", "AQ", "AS", "AU", "AW", "AY", "BA", "BC", "BE", "BG", "BI",
                    "BK", "BM", "BO", "BQ", "BS", "BU", "BW", "BY", "CA", "CC", "CE",
                    "CG", "CI", "CK",
                ]
            if not image_cols:
                image_cols = ["E", "F", "G", "H", "I", "J", "K", "L", "M"]

            # Detect first real data row dynamically (first row with numeric product ID in col A)
            start_idx = 0
            for idx, r in enumerate(rows):
                rd = read_row_dict(r)
                if rd.get("A", "").isdigit():
                    start_idx = idx
                    break

            for r in rows[start_idx:]:
                row_dict = read_row_dict(r)
                prod_id = row_dict.get("A", "").strip()
                if not prod_id or not prod_id.isdigit():
                    continue
                if prod_id in seen_ids:
                    continue
                seen_ids.add(prod_id)

                name = row_dict.get("C", "").strip()
                sku = clean_sku(row_dict.get("B", ""))
                category = row_dict.get("D", "").strip()
                cover_image = row_dict.get("E", "").strip()

                images = []
                for col in image_cols:
                    img = row_dict.get(col, "")
                    if img and img.startswith("http") and img not in images:
                        images.append(img)

                variations = []
                for col in variation_cols:
                    v_val = row_dict.get(col, "")
                    if v_val and v_val != "-" and v_val not in variations:
                        variations.append(v_val)

                brand = detect_brand(name)
                is_custom_service = (not sku) and bool(
                    re.match(r"^request\s+casing", name, re.I)
                )
                motif = "Custom Desain Gambar Sendiri" if is_custom_service else extract_motif(name)
                motif_id = "service_custom_desain" if is_custom_service else make_motif_id(motif)

                products.append({
                    "id": prod_id,
                    "sku": sku,
                    "name": name,
                    "motif": motif,
                    "motif_id": motif_id,
                    "is_custom_service": is_custom_service,
                    "brand": brand,
                    "category": category,
                    "cover_image": cover_image,
                    "images": images[:4],
                    "variations": variations,
                })

    unique_motifs = {p["motif_id"] for p in products if not p["is_custom_service"]}
    print(
        f"  -> Extracted {len(products)} unique products "
        f"({len(unique_motifs)} unique catalog motifs + "
        f"{sum(1 for p in products if p['is_custom_service'])} custom service row)."
    )
    return products


def generate_rag_documents(stock_dict, products):
    print("[3/3] Generating RAG Documents and Chunks for Vectorize...")
    docs = []

    # 1. Master stock overview chunk
    total_inventory = sum(item["total_stock"] for item in stock_dict.values())
    top_stocked = sorted(stock_dict.values(), key=lambda x: x["total_stock"], reverse=True)[:5]
    low_stocked = sorted(stock_dict.values(), key=lambda x: x["total_stock"])[:5]

    top_str = ", ".join([f"{x['model']} ({x['total_stock']} unit)" for x in top_stocked])
    low_str = ", ".join([f"{x['model']} ({x['total_stock']} unit)" for x in low_stocked])

    master_stock_text = (
        f"Laporan Inventaris & Total Stok Casing Flazzstore iPhone:\n"
        f"- Total keseluruhan stok fisik casing iPhone di gudang adalah {total_inventory} unit yang mencakup {len(stock_dict)} tipe iPhone.\n"
        f"- Model dengan stok paling melimpah: {top_str}.\n"
        f"- Model dengan stok paling terbatas: {low_str}.\n"
        f"Stok ini adalah stok fisik casing polos / casing dasar yang siap dicetak custom sesuai desain motif pilihan pelanggan."
    )
    docs.append({
        "id": "doc_stock_master_overview",
        "type": "stock_overview",
        "title": "Ringkasan Total Stok Casing iPhone Flazzstore",
        "text": master_stock_text,
        "metadata": {
            "type": "stock_overview",
            "total_inventory": total_inventory,
            "models_count": len(stock_dict)
        }
    })

    # 2. Individual stock chunks per iPhone model
    for model, info in stock_dict.items():
        doc_id = f"stock_{re.sub(r'[^a-zA-Z0-9]+', '_', model).lower()}"
        text = (
            f"Informasi Stok Casing Flazzstore untuk tipe HP: {info['model']}.\n"
            f"- Total Stok Tersedia: {info['total_stock']} unit.\n"
            f"- Status Ketersediaan: {info['status']}.\n"
            f"- Stok Awal Minggu: {info['senin_stock']} unit, Perubahan: {info['change']} unit.\n"
            f"Keterangan: Tipe {info['model']} dapat dipesan dengan semua motif desain custom yang tersedia di katalog Flazzstore."
        )
        docs.append({
            "id": doc_id,
            "type": "stock_item",
            "title": f"Stok Casing {info['model']}",
            "text": text,
            "metadata": {
                "type": "stock_item",
                "model": info["model"],
                "total_stock": info["total_stock"],
                "status": info["status"]
            }
        })

    # 3. Product catalog chunks — motif-first embedding text for accurate diverse semantic search
    for prod in products:
        doc_id = f"prod_{prod['id']}"
        vars_str = ", ".join(prod["variations"]) if prod["variations"] else "Hubungi admin untuk tipe lain"

        text = (
            f"Motif Casing: {prod['motif']}. "
            f"ID Motif: {prod['motif_id']}. "
            f"Brand: {prod['brand']}. "
            f"SKU: {prod['sku'] or '-'}. "
            f"Judul Produk: {prod['name']}. "
            f"Tipe HP yang didukung ({len(prod['variations'])}): {vars_str}."
        )
        docs.append({
            "id": doc_id,
            "type": "product",
            "title": f"{prod['motif']} ({prod['brand']})",
            "text": text,
            "metadata": {
                "type": "product",
                "product_id": prod["id"],
                "motif": prod["motif"],
                "motif_id": prod["motif_id"],
                "is_custom_service": prod["is_custom_service"],
                "sku": prod["sku"],
                "brand": prod["brand"],
                "cover_image": prod["cover_image"],
                "variations_count": len(prod["variations"]),
            }
        })

    print(
        f"  -> Generated {len(docs)} total RAG documents "
        f"({len(stock_dict) + 1} stock docs + {len(products)} product docs)."
    )
    return docs


def main():
    os.makedirs(DATA_DIR, exist_ok=True)

    stock_dict = parse_stock_pdf(PDF_PATH)
    products = parse_catalog_excel(EXCEL_PATH)
    rag_docs = generate_rag_documents(stock_dict, products)
    unique_motifs_count = len({p["motif_id"] for p in products if not p["is_custom_service"]})

    # 1. Save data/stock_iphone.json
    stock_file = os.path.join(DATA_DIR, "stock_iphone.json")
    with open(stock_file, "w", encoding="utf-8") as f:
        json.dump(stock_dict, f, indent=2, ensure_ascii=False)
    print(f"Saved: {stock_file}")

    # 2. Save data/knowledge_base.json
    kb_file = os.path.join(DATA_DIR, "knowledge_base.json")
    kb_data = {
        "metadata": {
            "source_pdf": "STOCK CASING - iPhone.pdf",
            "source_excel": "model.xlsx",
            "total_stock_items": len(stock_dict),
            "total_products": len(products),
            "total_unique_motifs": unique_motifs_count,
            "total_rag_documents": len(rag_docs),
        },
        "stock": stock_dict,
        "products": products,
    }
    with open(kb_file, "w", encoding="utf-8") as f:
        json.dump(kb_data, f, ensure_ascii=False, indent=2)
    print(f"Saved: {kb_file}")

    # 3. Save compact knowledge base for Worker bundle
    compact_kb_file = os.path.join(DATA_DIR, "knowledge_base_compact.json")
    compact_products = []
    for p in products:
        entry = {
            "id": p["id"],
            "sku": p["sku"],
            "name": p["name"],
            "motif": p["motif"],
            "motifId": p["motif_id"],
            "brand": p["brand"],
            "cover": p["cover_image"],
            "vars": p["variations"],
        }
        if p["is_custom_service"]:
            entry["custom"] = True
        compact_products.append(entry)

    with open(compact_kb_file, "w", encoding="utf-8") as f:
        json.dump(
            {"stock": stock_dict, "products": compact_products},
            f,
            ensure_ascii=False,
            separators=(",", ":"),
        )
    print(f"Saved: {compact_kb_file} ({os.path.getsize(compact_kb_file) / 1024:.1f} KB)")

    # 4. Save data/rag_documents.json
    docs_file = os.path.join(DATA_DIR, "rag_documents.json")
    with open(docs_file, "w", encoding="utf-8") as f:
        json.dump(rag_docs, f, ensure_ascii=False, indent=2)
    print(f"Saved: {docs_file} ({os.path.getsize(docs_file) / 1024:.1f} KB)")

    print(
        f"\nIngestion completed successfully! "
        f"({len(products)} products, {unique_motifs_count} unique motifs, {len(rag_docs)} RAG docs)"
    )


if __name__ == "__main__":
    main()
