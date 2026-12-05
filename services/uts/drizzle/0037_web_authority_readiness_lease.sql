SET LOCAL ROLE uts_owner;
--> statement-breakpoint

-- The readiness lease outlives the one-minute Web cron that renews it. The
-- receiver allows one window plus a single clock-skew margin and no more;
-- readiness-store.ts and the legacy PL/pgSQL writer carry the same bound.
CREATE OR REPLACE FUNCTION uts.guard_web_authority_readiness_progress() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.generation = 0 AND NEW.fresh_until = '-infinity' THEN RETURN NEW; END IF;
  ELSIF NEW.generation > OLD.generation AND isfinite(NEW.fresh_until)
    AND NEW.fresh_until <= clock_timestamp() + interval '150250 milliseconds' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'authority readiness generation or cutoff is invalid' USING ERRCODE = '23514';
END
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION uts.renew_web_authority_readiness(
  p_environment text, p_accept_by bigint, p_generation bigint
) RETURNS TABLE (ready boolean, generation bigint, fresh_until_ms bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  prior uts.web_authority_readiness%ROWTYPE;
  cutoff timestamptz;
BEGIN
  PERFORM uts.require_inputs('uts.renew_web_authority_readiness',
    num_nulls(p_environment, p_accept_by, p_generation) = 0
    AND p_environment IN ('development', 'staging', 'production')
    AND p_accept_by BETWEEN 1 AND 9007199254740991 AND p_generation BETWEEN 1 AND 9007199254740991);
  cutoff := to_timestamp(p_accept_by / 1000.0);
  INSERT INTO uts.web_authority_readiness (environment, fresh_until) VALUES (p_environment, '-infinity')
  ON CONFLICT (environment) DO NOTHING;
  SELECT * INTO STRICT prior FROM uts.web_authority_readiness WHERE environment = p_environment FOR UPDATE;
  IF cutoff <= clock_timestamp() OR cutoff > clock_timestamp() + interval '150250 milliseconds'
    OR p_generation < prior.generation THEN
    RETURN QUERY SELECT false, prior.generation,
      CASE WHEN isfinite(prior.fresh_until)
        THEN floor(extract(epoch FROM prior.fresh_until) * 1000)::bigint END;
    RETURN;
  END IF;
  IF p_generation = prior.generation THEN
    RETURN QUERY SELECT prior.fresh_until = cutoff, prior.generation,
      CASE WHEN isfinite(prior.fresh_until)
        THEN floor(extract(epoch FROM prior.fresh_until) * 1000)::bigint END;
    RETURN;
  END IF;
  UPDATE uts.web_authority_readiness SET fresh_until = cutoff, generation = p_generation
  WHERE environment = p_environment;
  RETURN QUERY SELECT true, p_generation, p_accept_by;
END
$$;
