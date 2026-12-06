-- Buyer shipping/contact details for web orders.
-- The Worker also adds these on startup (ensureStockDb), so running this is optional.
ALTER TABLE product_orders ADD COLUMN customer_name TEXT NOT NULL DEFAULT '';
ALTER TABLE product_orders ADD COLUMN contact TEXT NOT NULL DEFAULT '';
ALTER TABLE product_orders ADD COLUMN address TEXT NOT NULL DEFAULT '';
