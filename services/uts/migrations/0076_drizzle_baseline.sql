-- Drizzle baseline: 0000_baseline f91af71b774b29de1a9a734840a10bda2dca2eabda516a4c61c684a2f722818a
-- Legacy prefix: 3eb5ebd69d4ef4ffc538abb5a0bf4a46d02ec12b871b8afde63bfa506a1d29c8
-- This marker asserts the legacy catalog; the Drizzle reference DDL is never executed.
SET LOCAL search_path = pg_catalog;
DO $baseline$
DECLARE
  actual text;
BEGIN
  SELECT fingerprint INTO actual FROM (
WITH namespaces AS (
  SELECT oid, nspname, nspowner, nspacl FROM pg_namespace WHERE nspname IN ('uts', 'uts_read')
), relations AS (
  SELECT c.*, n.nspname
  FROM pg_class c JOIN namespaces n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p', 'v', 'c', 'S') AND NOT c.relispartition
), facts AS (
  SELECT 'schema' AS kind, nspname::text AS name,
         jsonb_build_array(pg_get_userbyid(nspowner), nspacl) AS data FROM namespaces
  UNION ALL
  SELECT 'relation', nspname || '.' || relname,
         jsonb_build_array(relkind, pg_get_userbyid(relowner), relacl, reloptions,
           relrowsecurity, relforcerowsecurity, pg_get_partkeydef(oid),
           CASE WHEN relkind = 'v' THEN pg_get_viewdef(oid, false) END)
  FROM relations
  UNION ALL
  SELECT 'column', r.nspname || '.' || r.relname || '.' || a.attname,
         jsonb_build_array(row_number() OVER (PARTITION BY r.oid ORDER BY a.attnum),
           format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity, a.attgenerated,
           a.attcollation::regcollation::text, a.attacl, pg_get_expr(d.adbin, d.adrelid))
  FROM relations r JOIN pg_attribute a ON a.attrelid = r.oid
  LEFT JOIN pg_attrdef d ON d.adrelid = r.oid AND d.adnum = a.attnum
  WHERE a.attnum > 0 AND NOT a.attisdropped
  UNION ALL
  SELECT 'constraint', concat_ws('.', n.nspname, r.relname, t.typname, c.conname),
         jsonb_build_array(pg_get_constraintdef(c.oid, false), c.convalidated)
  FROM pg_constraint c JOIN namespaces n ON n.oid = c.connamespace
  LEFT JOIN relations r ON r.oid = c.conrelid
  LEFT JOIN pg_type t ON t.oid = c.contypid
  WHERE r.oid IS NOT NULL OR t.oid IS NOT NULL
  UNION ALL
  SELECT 'index', r.nspname || '.' || index_class.relname,
         jsonb_build_array(pg_get_indexdef(i.indexrelid), i.indisvalid, i.indisready)
  FROM relations r JOIN pg_index i ON i.indrelid = r.oid
  JOIN pg_class index_class ON index_class.oid = i.indexrelid
  UNION ALL
  SELECT 'type', n.nspname || '.' || t.typname,
         jsonb_build_array(t.typtype, pg_get_userbyid(t.typowner), t.typacl,
           format_type(t.typbasetype, t.typtypmod), t.typnotnull, t.typdefault,
           (SELECT jsonb_agg(enumlabel ORDER BY enumsortorder) FROM pg_enum WHERE enumtypid = t.oid))
  FROM pg_type t JOIN namespaces n ON n.oid = t.typnamespace WHERE t.typtype IN ('d', 'e', 'c')
    AND (t.typrelid = 0 OR t.typrelid IN (SELECT oid FROM relations))
  UNION ALL
  SELECT 'sequence', r.nspname || '.' || r.relname,
         jsonb_build_array(format_type(s.seqtypid, NULL), s.seqstart, s.seqincrement,
           s.seqmax, s.seqmin, s.seqcache, s.seqcycle)
  FROM relations r JOIN pg_sequence s ON s.seqrelid = r.oid
  UNION ALL
  SELECT 'routine', p.oid::regprocedure::text,
         jsonb_build_array(pg_get_functiondef(p.oid), pg_get_userbyid(p.proowner), p.proacl)
  FROM pg_proc p JOIN namespaces n ON n.oid = p.pronamespace WHERE p.prokind IN ('f', 'p')
  UNION ALL
  SELECT 'trigger', r.nspname || '.' || r.relname || '.' || t.tgname,
         jsonb_build_array(pg_get_triggerdef(t.oid), t.tgenabled)
  FROM relations r JOIN pg_trigger t ON t.tgrelid = r.oid WHERE NOT t.tgisinternal
  UNION ALL
  SELECT 'default ACL', n.nspname || '.' || pg_get_userbyid(a.defaclrole) || '.' || a.defaclobjtype::text,
         to_jsonb(a.defaclacl)
  FROM pg_default_acl a JOIN namespaces n ON n.oid = a.defaclnamespace
  UNION ALL
  SELECT 'default ACL', 'global.uts_owner.f', to_jsonb(a.defaclacl)
  FROM pg_default_acl a WHERE a.defaclnamespace = 0 AND a.defaclobjtype = 'f'
    AND a.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = 'uts_owner')
)
SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(kind, name, data)
  ORDER BY kind COLLATE "C", name COLLATE "C")::text, 'UTF8')), 'hex') AS fingerprint FROM facts
  ) AS catalog;
  IF actual IS DISTINCT FROM 'bffbde0af3a35148dae47d9817b9968d31bbf958e4917d9f0572f46111dfe806' THEN
    RAISE EXCEPTION 'UTS legacy catalog differs from the Drizzle baseline';
  END IF;
END
$baseline$;
