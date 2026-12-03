CREATE FUNCTION public.uts_guided_subject_digest(provider text, subject text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
SET search_path = pg_catalog AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(provider, subject)::text, 'UTF8')), 'hex');
$$;
--> statement-breakpoint
CREATE FUNCTION public.uts_guard_legacy_subject_owner()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog AS $$
DECLARE
  digest text := public.uts_guided_subject_digest(NEW.provider, NEW.provider_account_id);
  reserved_owner text;
BEGIN
  IF TG_OP = 'UPDATE' AND (OLD.provider, OLD.provider_account_id, OLD.kilo_user_id)
      IS NOT DISTINCT FROM (NEW.provider, NEW.provider_account_id, NEW.kilo_user_id) THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(digest, 0));

  -- A transaction on an older snapshot must also observe the unique-index
  -- fence. An ephemeral row is only needed under snapshot isolation.
  IF current_setting('transaction_isolation') IN ('repeatable read', 'serializable') THEN
    INSERT INTO public.uts_guided_subject_reservations (subject_digest)
    VALUES (digest) ON CONFLICT DO NOTHING;
    IF FOUND THEN
      DELETE FROM public.uts_guided_subject_reservations WHERE subject_digest = digest;
      RETURN NEW;
    END IF;
  END IF;

  SELECT kilo_user_id INTO reserved_owner FROM public.uts_guided_subject_reservations
  WHERE subject_digest = digest;
  IF FOUND AND reserved_owner IS DISTINCT FROM NEW.kilo_user_id THEN
    RAISE EXCEPTION 'Sign-in method is reserved for another account'
      USING ERRCODE = '23505', CONSTRAINT = 'uts_guided_subject_owner';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
DECLARE
  browser_role text;
  previous_lock_timeout text := current_setting('lock_timeout');
BEGIN
  REVOKE ALL ON TABLE public.uts_guided_subject_reservations FROM PUBLIC RESTRICT;
  REVOKE ALL ON FUNCTION public.uts_guard_legacy_subject_owner() FROM PUBLIC RESTRICT;
  FOREACH browser_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'kilo_lease_replica_read', 'uts_reader'] LOOP
    IF to_regrole(browser_role) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE public.uts_guided_subject_reservations FROM %I RESTRICT', browser_role);
      EXECUTE format('REVOKE ALL ON FUNCTION public.uts_guard_legacy_subject_owner() FROM %I RESTRICT', browser_role);
    END IF;
  END LOOP;

  SET LOCAL lock_timeout = '500ms';
  CREATE TRIGGER uts_guided_subject_write_fence
    BEFORE INSERT OR UPDATE OF provider, provider_account_id, kilo_user_id
    ON public.user_auth_provider FOR EACH ROW
    WHEN (NEW.provider IN ('anaconda', 'apple', 'claude', 'gitlab', 'linkedin', 'openai', 'workos'))
    EXECUTE FUNCTION public.uts_guard_legacy_subject_owner();
  PERFORM set_config('lock_timeout', previous_lock_timeout, true);
END $$;