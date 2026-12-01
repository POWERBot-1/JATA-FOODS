-- Isolated CI fixture only. This is not a production migration.
CREATE SCHEMA IF NOT EXISTS test_cart;
CREATE TABLE IF NOT EXISTS test_cart.tenant (
  tenant_id text NOT NULL, buyer_id text NOT NULL,
  PRIMARY KEY (tenant_id, buyer_id), UNIQUE (tenant_id), UNIQUE (buyer_id)
);
CREATE TABLE IF NOT EXISTS test_cart.grant (
  tenant_id text NOT NULL, buyer_id text NOT NULL, principal_id text NOT NULL, active boolean NOT NULL,
  PRIMARY KEY (tenant_id,buyer_id,principal_id),
  FOREIGN KEY (tenant_id,buyer_id) REFERENCES test_cart.tenant(tenant_id,buyer_id)
);
CREATE TABLE IF NOT EXISTS test_cart.session (
  token_hash text PRIMARY KEY, tenant_id text NOT NULL, buyer_id text NOT NULL, principal_id text NOT NULL,
  expires_at timestamptz NOT NULL, revoked boolean NOT NULL DEFAULT false,
  FOREIGN KEY (tenant_id,buyer_id,principal_id) REFERENCES test_cart.grant(tenant_id,buyer_id,principal_id)
);
CREATE TABLE IF NOT EXISTS test_cart.product (
  tenant_id text NOT NULL, buyer_id text NOT NULL, product_id text NOT NULL,
  name text NOT NULL, unit text NOT NULL, image_kind text NOT NULL CHECK (image_kind IN ('tomato','none')),
  active boolean NOT NULL, price_minor integer NOT NULL CHECK (price_minor BETWEEN 0 AND 100000000),
  minimum_qty integer NOT NULL CHECK (minimum_qty BETWEEN 1 AND 1000),
  price_from timestamptz NOT NULL, price_until timestamptz,
  PRIMARY KEY (tenant_id,buyer_id,product_id), FOREIGN KEY (tenant_id,buyer_id) REFERENCES test_cart.tenant(tenant_id,buyer_id)
);
CREATE TABLE IF NOT EXISTS test_cart.location (
  tenant_id text NOT NULL, buyer_id text NOT NULL, location_id text NOT NULL, active boolean NOT NULL,
  PRIMARY KEY (tenant_id,buyer_id,location_id), FOREIGN KEY (tenant_id,buyer_id) REFERENCES test_cart.tenant(tenant_id,buyer_id)
);
CREATE TABLE IF NOT EXISTS test_cart.stock (
  tenant_id text NOT NULL, buyer_id text NOT NULL, product_id text NOT NULL, location_id text NOT NULL,
  quantity integer NOT NULL CHECK (quantity >= 0), expires_at timestamptz,
  PRIMARY KEY (tenant_id,buyer_id,product_id,location_id),
  FOREIGN KEY (tenant_id,buyer_id,product_id) REFERENCES test_cart.product(tenant_id,buyer_id,product_id),
  FOREIGN KEY (tenant_id,buyer_id,location_id) REFERENCES test_cart.location(tenant_id,buyer_id,location_id)
);
CREATE TABLE IF NOT EXISTS test_cart.cart (
  tenant_id text NOT NULL, buyer_id text NOT NULL, cart_id text NOT NULL, version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  PRIMARY KEY (tenant_id,buyer_id,cart_id), UNIQUE (cart_id),
  FOREIGN KEY (tenant_id,buyer_id) REFERENCES test_cart.tenant(tenant_id,buyer_id)
);
CREATE TABLE IF NOT EXISTS test_cart.item (
  tenant_id text NOT NULL, buyer_id text NOT NULL, cart_id text NOT NULL, product_id text NOT NULL,
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 1000), price_snapshot_minor integer NOT NULL CHECK (price_snapshot_minor >= 0),
  PRIMARY KEY (tenant_id,buyer_id,cart_id,product_id),
  FOREIGN KEY (tenant_id,buyer_id,cart_id) REFERENCES test_cart.cart(tenant_id,buyer_id,cart_id),
  FOREIGN KEY (tenant_id,buyer_id,product_id) REFERENCES test_cart.product(tenant_id,buyer_id,product_id)
);
CREATE TABLE IF NOT EXISTS test_cart.operation (
  tenant_id text NOT NULL, buyer_id text NOT NULL, cart_id text NOT NULL, key text NOT NULL, request_hash text NOT NULL,
  PRIMARY KEY (tenant_id,buyer_id,cart_id,key),
  FOREIGN KEY (tenant_id,buyer_id,cart_id) REFERENCES test_cart.cart(tenant_id,buyer_id,cart_id)
);
CREATE TABLE IF NOT EXISTS test_cart.audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, tenant_id text NOT NULL, buyer_id text NOT NULL, cart_id text NOT NULL,
  principal_id text NOT NULL, action text NOT NULL, version integer NOT NULL,
  FOREIGN KEY (tenant_id,buyer_id,cart_id) REFERENCES test_cart.cart(tenant_id,buyer_id,cart_id),
  FOREIGN KEY (tenant_id,buyer_id,principal_id) REFERENCES test_cart.grant(tenant_id,buyer_id,principal_id)
);
