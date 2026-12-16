-- Hangar: the default privileges of the target, off while a dump is loaded.
-- pg_dump writes a table's or function's grants as if a new object had none;
-- the target's defaults would add theirs on top and quietly give anon and
-- authenticated more than they have on the source. Run on the target with
-- psql -qtA -v part=off|on; the output is SQL. The defaults of "postgres"
-- come with the dump, those of the other role that creates objects go back on.
\set ON_ERROR_STOP 1
SET search_path = '';
WITH d AS (
  SELECT r.rolname AS owner, n.nspname AS ns, a.*,
    CASE d.defaclobjtype WHEN 'r' THEN 'TABLES' WHEN 'S' THEN 'SEQUENCES' WHEN 'f' THEN 'FUNCTIONS' WHEN 'T' THEN 'TYPES' WHEN 'n' THEN 'SCHEMAS' END AS kind,
    CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.quote_ident(g.rolname) END AS who
  FROM pg_catalog.pg_default_acl d
  JOIN pg_catalog.pg_roles r ON r.oid = d.defaclrole
  LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
  LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
  WHERE r.rolname IN ('postgres', 'supabase_admin')
    AND pg_catalog.pg_has_role(current_user, r.oid, 'MEMBER')
    AND a.grantee <> d.defaclrole
    AND (n.nspname IS NULL OR n.nspname = 'public')
)
SELECT DISTINCT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I%s REVOKE ALL ON %s FROM %s;', owner, COALESCE(' IN SCHEMA ' || pg_catalog.quote_ident(ns), ''), kind, who)
FROM d WHERE :'part' = 'off'
UNION ALL
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I%s GRANT %s ON %s TO %s%s;', owner, COALESCE(' IN SCHEMA ' || pg_catalog.quote_ident(ns), ''), privilege_type, kind, who, CASE WHEN is_grantable THEN ' WITH GRANT OPTION' ELSE '' END)
FROM d WHERE :'part' = 'on' AND owner <> 'postgres'
ORDER BY 1;
