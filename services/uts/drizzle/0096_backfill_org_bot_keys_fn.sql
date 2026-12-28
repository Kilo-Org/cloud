CREATE FUNCTION uts.list_unbound_org_bot_key_orgs(p_after uuid, p_limit integer)
RETURNS TABLE (org_id uuid, key_count integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT k.org_id, count(*)::integer AS key_count
  FROM uts.org_bot_keys k
  WHERE k.bot_user_id IS NULL
    AND k.status IN ('active', 'kept')
    AND (k.expires_at IS NULL OR k.expires_at > now())
    AND (p_after IS NULL OR k.org_id > p_after)
  GROUP BY k.org_id
  ORDER BY k.org_id ASC
  LIMIT LEAST(GREATEST(coalesce(p_limit, 25), 1), 100);
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.list_unbound_org_bot_key_orgs(uuid, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION uts.list_unbound_org_bot_key_orgs(uuid, integer) TO uts_app;
--> statement-breakpoint
CREATE FUNCTION uts.bind_org_bot_keys_service_account(p_org_id uuid, p_bot_user_id text)
RETURNS TABLE (bot_key_id uuid, created_by text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_org_id IS NULL OR p_bot_user_id IS NULL OR p_bot_user_id !~ '^bot-sa-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'invalid service account binding target' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  UPDATE uts.org_bot_keys k
  SET bot_user_id = p_bot_user_id
  WHERE k.org_id = p_org_id
    AND k.bot_user_id IS NULL
    AND k.status IN ('active', 'kept')
    AND (k.expires_at IS NULL OR k.expires_at > now())
  RETURNING k.id, k.created_by::text;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION uts.bind_org_bot_keys_service_account(uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION uts.bind_org_bot_keys_service_account(uuid, text) TO uts_app;
