-- Disposable CI fixture ONLY; this is not a production migration or auth system.
-- Product, price, stock, order, payment, movement, idempotency and audit rows
-- remain in the existing application tables. This schema holds only synthetic
-- tenant/session/cart/confirmation bindings used by the isolated experiment.
CREATE SCHEMA IF NOT EXISTS dual_commerce_demo;

CREATE TABLE IF NOT EXISTS dual_commerce_demo.tenant (
  id text PRIMARY KEY CHECK (id ~ '^syn_tenant_[a-f0-9]{32}$'),
  buyer_id text NOT NULL UNIQUE REFERENCES public."Buyer"(id) CHECK (buyer_id ~ '^syn_buyer_[a-f0-9]{32}$'),
  site_id text NOT NULL REFERENCES public."DeliverySite"(id) CHECK (site_id ~ '^syn_site_[a-f0-9]{32}$')
);
CREATE TABLE IF NOT EXISTS dual_commerce_demo.membership (
  tenant_id text NOT NULL REFERENCES dual_commerce_demo.tenant(id),
  principal_id text NOT NULL CHECK (principal_id ~ '^syn_principal_[a-f0-9]{32}$'),
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, principal_id)
);
CREATE TABLE IF NOT EXISTS dual_commerce_demo.session (
  token_hash text PRIMARY KEY CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  tenant_id text NOT NULL,
  principal_id text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('website', 'whatsapp')),
  expires_at timestamptz NOT NULL,
  revoked boolean NOT NULL DEFAULT false,
  FOREIGN KEY (tenant_id, principal_id) REFERENCES dual_commerce_demo.membership(tenant_id, principal_id)
);
CREATE TABLE IF NOT EXISTS dual_commerce_demo.catalogue (
  tenant_id text NOT NULL REFERENCES dual_commerce_demo.tenant(id),
  product_id text NOT NULL REFERENCES public."Product"(id) CHECK (product_id ~ '^syn_product_[a-f0-9]{32}$'),
  PRIMARY KEY (tenant_id, product_id)
);
CREATE TABLE IF NOT EXISTS dual_commerce_demo.location (
  tenant_id text NOT NULL REFERENCES dual_commerce_demo.tenant(id),
  location_id text NOT NULL REFERENCES public."InventoryLocation"(id) CHECK (location_id ~ '^syn_location_[a-f0-9]{32}$'),
  PRIMARY KEY (tenant_id, location_id)
);
CREATE TABLE IF NOT EXISTS dual_commerce_demo.cart (
  tenant_id text NOT NULL REFERENCES dual_commerce_demo.tenant(id),
  id text NOT NULL CHECK (id ~ '^syn_cart_[a-f0-9]{32}$'),
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  state text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN', 'ORDERED')),
  PRIMARY KEY (tenant_id, id), UNIQUE (id)
);
CREATE TABLE IF NOT EXISTS dual_commerce_demo.item (
  tenant_id text NOT NULL,
  cart_id text NOT NULL,
  product_id text NOT NULL,
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 1000),
  price_minor integer NOT NULL CHECK (price_minor BETWEEN 0 AND 100000000),
  PRIMARY KEY (tenant_id, cart_id, product_id),
  FOREIGN KEY (tenant_id, cart_id) REFERENCES dual_commerce_demo.cart(tenant_id, id),
  FOREIGN KEY (tenant_id, product_id) REFERENCES dual_commerce_demo.catalogue(tenant_id, product_id)
);
CREATE TABLE IF NOT EXISTS dual_commerce_demo.confirmation (
  token_hash text PRIMARY KEY CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  tenant_id text NOT NULL,
  principal_id text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('website', 'whatsapp')),
  cart_id text NOT NULL,
  cart_version integer NOT NULL,
  total_minor bigint NOT NULL CHECK (total_minor >= 0),
  expires_at timestamptz NOT NULL,
  consumed boolean NOT NULL DEFAULT false,
  FOREIGN KEY (tenant_id, principal_id) REFERENCES dual_commerce_demo.membership(tenant_id, principal_id),
  FOREIGN KEY (tenant_id, cart_id) REFERENCES dual_commerce_demo.cart(tenant_id, id)
);
CREATE TABLE IF NOT EXISTS dual_commerce_demo.order_scope (
  tenant_id text NOT NULL,
  cart_id text NOT NULL,
  order_id text NOT NULL UNIQUE REFERENCES public."CustomerOrder"(id),
  PRIMARY KEY (tenant_id, cart_id),
  FOREIGN KEY (tenant_id, cart_id) REFERENCES dual_commerce_demo.cart(tenant_id, id)
);
CREATE TABLE IF NOT EXISTS dual_commerce_demo.handoff (
  id text PRIMARY KEY CHECK (id ~ '^syn_handoff_[a-f0-9]{32}$'),
  tenant_id text NOT NULL,
  cart_id text NOT NULL,
  reason text NOT NULL CHECK (reason IN ('QUESTION', 'COMPLAINT', 'OTHER')),
  channel text NOT NULL CHECK (channel IN ('website', 'whatsapp')),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, cart_id) REFERENCES dual_commerce_demo.cart(tenant_id, id)
);
