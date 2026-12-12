\set ON_ERROR_STOP on
CREATE TABLE benchmark_risk_link (
  session_id uuid NOT NULL,
  generation bigint NOT NULL,
  order_id bigint NOT NULL,
  integration_id text NOT NULL,
  tenant_id uuid NOT NULL,
  next_at timestamptz,
  payload jsonb NOT NULL,
  PRIMARY KEY (session_id, generation, order_id)
);
INSERT INTO benchmark_risk_link
SELECT '00000000-0000-0000-0000-000000000000', 0, n, 'synthetic',
  CASE WHEN n % 3 = 1 THEN '00000000-0000-0000-0000-000000000043'::uuid
       ELSE '00000000-0000-0000-0000-000000000042'::uuid END,
  CASE WHEN n % 50 = 0 AND n % 3 <> 1 THEN '2020-01-01'::timestamptz + n * interval '1 second' END,
  jsonb_build_object('reference', n, 'fixture', repeat('synthetic-', 12))
FROM generate_series(1, 100000) AS n;

INSERT INTO catalog_product (session_id, generation, id, slug, category, name, name_en, description, description_en, photo, published)
SELECT '00000000-0000-0000-0000-000000000000', 0, md5('product-' || n)::uuid, 'benchmark-' || n,
  'hydration', 'Produto sintético ' || n, 'Synthetic product ' || n, 'Fixture', 'Fixture', 0, true
FROM generate_series(1, 10000) AS n;
INSERT INTO catalog_sku (session_id, generation, id, product_id, code, price_minor, currency)
SELECT '00000000-0000-0000-0000-000000000000', 0, md5('sku-' || n)::uuid, md5('product-' || n)::uuid,
  'BENCH-' || n, 1000 + n, 'BRL'
FROM generate_series(1, 10000) AS n;
INSERT INTO inventory (session_id, generation, sku_id, physical)
SELECT '00000000-0000-0000-0000-000000000000', 0, md5('sku-' || n)::uuid, 1 + (n % 16)
FROM generate_series(1, 10000) AS n;
ANALYZE;
