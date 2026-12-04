SET LOCAL ROLE uts_owner;

CREATE TABLE uts.discord_run_streams (
  run_id uuid PRIMARY KEY REFERENCES uts.bot_runtime_delegations(id) ON DELETE CASCADE,
  reference uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  kilo_session_id text NOT NULL,
  payer_id text NOT NULL,
  payer_org uuid
);

CREATE TABLE uts.discord_run_stream_tickets (
  ticket_hash bytea PRIMARY KEY CHECK (octet_length(ticket_hash) = 32),
  run_id uuid NOT NULL REFERENCES uts.discord_run_streams(run_id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX discord_run_stream_ticket_run_idx ON uts.discord_run_stream_tickets (run_id, expires_at);

CREATE FUNCTION uts.live_discord_stream_run(p_environment text, p_run uuid)
RETURNS TABLE (subject text, organization_id uuid, root_id uuid, deadline timestamptz, target text)
LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  SELECT source.subject, source.organization_id, lease.work_grant_id, lease.deadline, source.target
  FROM uts.bot_runtime_delegations AS lease
  JOIN uts.runtime_delegation_pepper_generations AS pepper
    ON pepper.environment = lease.environment AND pepper.generation = lease.pepper_generation
  CROSS JOIN LATERAL uts.bot_runtime_source(p_environment, lease.work_grant_id, lease.launch_scope) AS source
  WHERE lease.id = p_run AND lease.environment = p_environment
    AND source.purpose = 'discord-bot'
    AND lease.revoked_at IS NULL AND lease.deadline > clock_timestamp()
    AND NOT uts.subject_revoked_since(source.subject, lease.launch_issued_at)
    AND NOT EXISTS (SELECT FROM uts.runtime_delegation_revoked_keys WHERE kid = lease.launch_kid)
  FOR SHARE OF lease, pepper;
$$;

CREATE FUNCTION uts.register_discord_stream_run(
  p_environment text, p_run uuid, p_session text, p_subject text, p_org uuid,
  p_payer text, p_payer_org uuid, p_root uuid, p_deadline timestamptz
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  receipt uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('bot_runtime:' || p_environment || ':' || p_run::text, 0));
  IF NOT EXISTS (
    SELECT FROM uts.live_discord_stream_run(p_environment, p_run) AS live
    WHERE live.subject = p_subject AND live.organization_id IS NOT DISTINCT FROM p_org
      AND live.root_id = p_root AND live.deadline = p_deadline
      AND live.subject = p_payer AND live.organization_id IS NOT DISTINCT FROM p_payer_org
  ) THEN RETURN NULL; END IF;
  INSERT INTO uts.discord_run_streams (run_id, kilo_session_id, payer_id, payer_org)
  VALUES (p_run, p_session, p_payer, p_payer_org) ON CONFLICT (run_id) DO NOTHING;
  SELECT reference INTO receipt FROM uts.discord_run_streams
  WHERE run_id = p_run AND kilo_session_id = p_session AND payer_id = p_payer
    AND payer_org IS NOT DISTINCT FROM p_payer_org;
  RETURN receipt;
END;
$$;

CREATE FUNCTION uts.read_discord_stream_link(
  p_environment text, p_reference uuid, p_hash bytea, p_run uuid
) RETURNS TABLE ("grantId" uuid, subject text, "organizationId" uuid, purpose text, target text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT live.root_id, live.subject, live.organization_id, 'discord-bot', live.target
  FROM (
    SELECT stream.run_id FROM uts.discord_run_streams AS stream
    WHERE stream.reference = p_reference
    UNION ALL
    SELECT ticket.run_id FROM uts.discord_run_stream_tickets AS ticket
    WHERE ticket.ticket_hash = p_hash AND ticket.run_id = p_run
      AND ticket.expires_at > clock_timestamp()
  ) AS stream
  CROSS JOIN LATERAL uts.live_discord_stream_run(p_environment, stream.run_id) AS live;
$$;

CREATE FUNCTION uts.issue_discord_stream_ticket(
  p_environment text, p_reference uuid, p_hash bytea, p_root uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  run uuid;
BEGIN
  SELECT stream.run_id INTO run
  FROM uts.discord_run_streams AS stream
  JOIN uts.bot_runtime_delegations AS lease ON lease.id = stream.run_id
  WHERE stream.reference = p_reference AND lease.environment = p_environment;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('bot_runtime:' || p_environment || ':' || run::text, 0));
  INSERT INTO uts.discord_run_stream_tickets (ticket_hash, run_id, expires_at)
  SELECT p_hash, run, least(live.deadline, clock_timestamp() + interval '60 seconds')
  FROM uts.live_discord_stream_run(p_environment, run) AS live
  JOIN uts.discord_run_streams AS stream ON stream.run_id = run
  WHERE live.root_id = p_root AND live.subject = stream.payer_id
    AND live.organization_id IS NOT DISTINCT FROM stream.payer_org;
  IF NOT FOUND THEN RETURN false; END IF;
  -- One live ticket per run: a new issuance supersedes every earlier ticket.
  DELETE FROM uts.discord_run_stream_tickets WHERE run_id = run AND ticket_hash <> p_hash;
  RETURN true;
END;
$$;

CREATE FUNCTION uts.redeem_discord_stream_ticket(
  p_environment text, p_hash bytea, p_run uuid, p_root uuid
) RETURNS TABLE ("runId" uuid, "kiloSessionId" text, subject text, "organizationId" uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('bot_runtime:' || p_environment || ':' || p_run::text, 0));
  RETURN QUERY
  DELETE FROM uts.discord_run_stream_tickets AS ticket
  USING uts.discord_run_streams AS stream, uts.live_discord_stream_run(p_environment, p_run) AS live
  WHERE ticket.ticket_hash = p_hash AND ticket.run_id = p_run AND stream.run_id = p_run
    AND ticket.expires_at > clock_timestamp()
    AND live.root_id = p_root AND live.subject = stream.payer_id
    AND live.organization_id IS NOT DISTINCT FROM stream.payer_org
  RETURNING stream.run_id, stream.kilo_session_id, live.subject, live.organization_id;
END;
$$;

REVOKE ALL ON FUNCTION uts.live_discord_stream_run(text, uuid),
  uts.register_discord_stream_run(text, uuid, text, text, uuid, text, uuid, uuid, timestamptz),
  uts.read_discord_stream_link(text, uuid, bytea, uuid),
  uts.issue_discord_stream_ticket(text, uuid, bytea, uuid),
  uts.redeem_discord_stream_ticket(text, bytea, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  uts.register_discord_stream_run(text, uuid, text, text, uuid, text, uuid, uuid, timestamptz),
  uts.read_discord_stream_link(text, uuid, bytea, uuid),
  uts.issue_discord_stream_ticket(text, uuid, bytea, uuid),
  uts.redeem_discord_stream_ticket(text, bytea, uuid, uuid) TO uts_app;
