-- Customer-supplied artwork for custom casing orders.
-- Web uploads keep the image inline as a base64 data URL; Telegram uploads keep
-- only the file_id and are proxied from Telegram's CDN on demand.
-- The Worker also adds these on startup (ensureStockDb), so running this is optional.
CREATE TABLE IF NOT EXISTS custom_designs (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'web',
  file_name TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL DEFAULT '',
  byte_size INTEGER NOT NULL DEFAULT 0,
  data_url TEXT NOT NULL DEFAULT '',
  telegram_file_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_custom_designs_order ON custom_designs (order_id);

ALTER TABLE product_orders ADD COLUMN design_id TEXT NOT NULL DEFAULT '';
ALTER TABLE product_orders ADD COLUMN design_brief TEXT NOT NULL DEFAULT '';
