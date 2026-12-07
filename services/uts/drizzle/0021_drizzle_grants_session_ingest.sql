SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- A locking SELECT otherwise requires UPDATE privileges on these authority tables.
CREATE FUNCTION uts.lock_session_ingest_mint_parent(p_parent_id uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  parent_account text;
  account_state text;
BEGIN
  SELECT parent.account_id INTO parent_account
  FROM uts.session_ingest_runtime_parents AS parent WHERE parent.id = p_parent_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT account.status::text INTO account_state FROM uts.accounts AS account
  WHERE account.id = parent_account FOR SHARE;
  PERFORM 1 FROM uts.session_ingest_runtime_parents AS parent
  WHERE parent.id = p_parent_id AND parent.account_id = parent_account FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN coalesce(account_state, 'missing');
END
$$;
--> statement-breakpoint

CREATE FUNCTION uts.lock_session_ingest_mint_membership(p_parent_id uuid) RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT membership.status::text
  FROM uts.session_ingest_runtime_parents AS parent
  JOIN uts.org_memberships AS membership
    ON membership.org_id = parent.org_id AND membership.account_id = parent.account_id
  WHERE parent.id = p_parent_id FOR SHARE OF membership
$$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION uts.lock_session_ingest_mint_parent(uuid),
  uts.lock_session_ingest_mint_membership(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION uts.lock_session_ingest_mint_parent(uuid),
  uts.lock_session_ingest_mint_membership(uuid) TO uts_app;
--> statement-breakpoint
GRANT SELECT ON uts.session_ingest_runtime_parents TO uts_app;
