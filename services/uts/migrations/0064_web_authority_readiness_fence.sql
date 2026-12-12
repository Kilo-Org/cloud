SET LOCAL ROLE uts_owner;

-- Durable readiness fence for the Web authority sender.
--
-- The sender posts an absolute acceptance cutoff (`accept_by`, UTC epoch
-- milliseconds) and the generation of the Web primary view it observed. A
-- renewal is accepted only when the receiver's own clock still has room before
-- that cutoff and the generation is monotone; the stored cutoff is absolute, so
-- a transaction that commits late cannot extend freshness past it. The legacy
-- `bulk_import_ready` reader keeps its behaviour.
ALTER TABLE uts.web_authority_readiness ADD COLUMN generation bigint NOT NULL DEFAULT 0
  CHECK (generation BETWEEN 0 AND 9007199254740991);

CREATE FUNCTION uts.renew_web_authority_readiness(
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
  IF cutoff <= clock_timestamp() OR cutoff > clock_timestamp() + interval '15250 milliseconds'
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
REVOKE ALL ON FUNCTION uts.renew_web_authority_readiness(text, bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.renew_web_authority_readiness(text, bigint, bigint) TO uts_app;

-- The legacy bool heartbeat writer published 150 seconds of freshness with no
-- generation check, so it is retired with the fence and any freshness it already
-- published is invalidated. `bulk_import_ready(environment, false)` keeps its
-- exact behaviour for the pinned single-account guided path.
CREATE OR REPLACE FUNCTION uts.bulk_import_ready(p_environment text, p_heartbeat boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_heartbeat THEN
    RAISE EXCEPTION 'the legacy readiness writer is retired' USING ERRCODE = '42501';
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM uts.web_authority_readiness AS ready
    WHERE ready.environment = p_environment AND ready.fresh_until > clock_timestamp()
  );
END
$$;
REVOKE ALL ON FUNCTION uts.bulk_import_ready(text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.bulk_import_ready(text, boolean) TO uts_app;

UPDATE uts.web_authority_readiness SET fresh_until = '-infinity';

-- The committed row a heartbeat answer is judged by, read after the renewal
-- transaction committed and on the primary's clock.
CREATE FUNCTION uts.web_authority_readiness_state(p_environment text, p_generation bigint)
RETURNS TABLE (fresh boolean, generation bigint, fresh_until_ms bigint)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
  SELECT ready.fresh_until > clock_timestamp(), ready.generation,
    CASE WHEN isfinite(ready.fresh_until)
      THEN floor(extract(epoch FROM ready.fresh_until) * 1000)::bigint END
  FROM uts.web_authority_readiness AS ready
  WHERE ready.environment = p_environment AND ready.generation = p_generation
$$;
REVOKE ALL ON FUNCTION uts.web_authority_readiness_state(text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION uts.web_authority_readiness_state(text, bigint) TO uts_app;
