SET LOCAL ROLE uts_owner;
--> statement-breakpoint

CREATE FUNCTION uts.guard_browser_insert_sso_proof() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.selected_sso_activation IS NOT NULL OR (
    num_nonnulls(NEW.sso_connection_id, NEW.sso_organization_id) > 0
    AND (NEW.token_hash IS NOT NULL OR NEW.handle_hash IS NULL OR (
      NEW.amr @> ARRAY['legacy_session', 'sso']::uts.auth_method[]
      AND NEW.handle_amr @> ARRAY['legacy_session', 'sso']::uts.auth_method[]
    ) IS NOT TRUE)
  ) THEN
    RAISE EXCEPTION 'new browser cookies get WorkOS provenance only from the sign-in flow'
      USING ERRCODE = '23514', CONSTRAINT = 'browser_insert_sso_proof';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER browser_insert_sso_proof BEFORE INSERT ON uts.browser_sessions
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_browser_insert_sso_proof();
--> statement-breakpoint

CREATE FUNCTION uts.guard_browser_selected_sso_proof() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF num_nonnulls(OLD.sso_connection_id, OLD.sso_organization_id, OLD.selected_sso_activation) <> 0
    OR NOT EXISTS (
      SELECT 1 FROM uts.browser_sessions AS session
      JOIN uts.sso_connections AS connection ON connection.workos_connection_id = NEW.sso_connection_id
      JOIN uts.sign_in_flows AS flow ON flow.sso_connection_id = connection.id
      WHERE session.id = OLD.id AND session.xmin = pg_current_xact_id()::xid AND session.created_at = now()
        AND session.token_hash IS NOT NULL AND 'sso' = ANY (session.amr)
        AND connection.status = 'active'
        AND flow.provider = 'workos' AND flow.intent = 'sign_in'
        AND flow.xmin = pg_current_xact_id()::xid AND flow.status = 'consumed'
        AND flow.consumed_at = now() AND flow.expires_at > now()
        AND (NEW.selected_sso_activation IS NULL OR (
          NEW.sso_organization_id = connection.workos_organization_id
          AND NEW.selected_sso_activation = connection.selected_sso_activation
          AND NEW.selected_sso_activation = flow.selected_sso_activation
        ))
    ) THEN
    RAISE EXCEPTION 'WorkOS session provenance can only be set by its new sign-in flow'
      USING ERRCODE = '23514', CONSTRAINT = 'browser_selected_sso_proof';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER browser_selected_sso_proof
  BEFORE UPDATE OF sso_connection_id, sso_organization_id, selected_sso_activation ON uts.browser_sessions
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_browser_selected_sso_proof();
--> statement-breakpoint

ALTER TABLE uts.workspace_sidebar_grants ADD CONSTRAINT sidebar_grant_binding_coherent CHECK ((
  id = (parent_binding ->> 'grantId')::uuid AND authorization_id = (parent_binding ->> 'authorizationId')::uuid
  AND account_id::text = (parent_binding ->> 'ownerId')
  AND org_id IS NOT DISTINCT FROM (parent_binding ->> 'organizationId')::uuid
) IS TRUE);
--> statement-breakpoint
ALTER TABLE uts.worktree_runtime_grants ADD CONSTRAINT worktree_grant_binding_coherent CHECK ((
  id = (destination ->> 'grantId')::uuid AND account_id::text = (destination ->> 'ownerId')
  AND org_id IS NOT DISTINCT FROM (destination ->> 'organizationId')::uuid
  AND destination = binding - ARRAY['sourceSessionId', 'sourceKiloSessionId', 'worktreeId', 'operationKey', 'allocationId', 'payer']
) IS TRUE);
--> statement-breakpoint

CREATE FUNCTION uts.guard_worktree_grant_deadline() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  issued_at timestamptz := date_trunc('second', now());
  source_deadline timestamptz := uts.check_worktree_browser_source(
    NEW.account_id, NEW.browser_session_id, NEW.org_id, NEW.subject_issued_at, NEW.subject_kid
  );
BEGIN
  IF source_deadline IS NULL OR NEW.issued_at <> issued_at OR NEW.deadline <= issued_at
    OR NEW.deadline > least(date_trunc('second', source_deadline), issued_at + interval '24 hours') THEN
    RAISE EXCEPTION 'worktree grant deadline must fit its live browser source and 24 hours'
      USING ERRCODE = '23514', CONSTRAINT = 'worktree_grant_deadline';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER worktree_grant_deadline BEFORE INSERT ON uts.worktree_runtime_grants
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_worktree_grant_deadline();
--> statement-breakpoint

CREATE FUNCTION uts.guard_sidebar_grant_admission() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  cutoff timestamptz := to_timestamp((NEW.parent_binding ->> 'deadline')::double precision);
  source_deadline timestamptz;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.browser_session_id, NEW.subject_issued_at, NEW.subject_kid, NEW.expires_at)
      IS NOT DISTINCT FROM (OLD.browser_session_id, OLD.subject_issued_at, OLD.subject_kid, OLD.expires_at) THEN
      RETURN NEW;
    END IF;
    IF NEW.subject_issued_at <= OLD.subject_issued_at THEN
      RAISE EXCEPTION 'sidebar grant needs a strictly newer browser admission'
        USING ERRCODE = '23514', CONSTRAINT = 'sidebar_grant_admission_order';
    END IF;
  END IF;

  source_deadline := uts.check_worktree_browser_source(
    NEW.account_id, NEW.browser_session_id, NEW.org_id, NEW.subject_issued_at, NEW.subject_kid
  );
  IF NEW.ended_at IS NOT NULL OR source_deadline IS NULL OR cutoff IS NULL
    OR cutoff <= clock_timestamp() OR cutoff > now() + interval '24 hours'
    OR NEW.expires_at IS DISTINCT FROM least(cutoff, date_trunc('second', source_deadline)) THEN
    RAISE EXCEPTION 'sidebar grant needs a live browser admission and its bounded deadline'
      USING ERRCODE = '23514', CONSTRAINT = 'sidebar_grant_admission';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER sidebar_grant_admission BEFORE INSERT OR UPDATE OF browser_session_id, subject_issued_at, subject_kid, expires_at
  ON uts.workspace_sidebar_grants FOR EACH ROW WHEN (current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.guard_sidebar_grant_admission();
--> statement-breakpoint

CREATE FUNCTION uts.check_workspace_grant_admission_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  is_sidebar boolean := TG_TABLE_NAME = 'workspace_sidebar_grants';
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.audit_events AS event
    WHERE event.created_at = now() AND event.txid = pg_current_xact_id()
      AND event.shard = ANY (ARRAY[0,1,2,3,4,5,6,7]::smallint[])
      AND event.event_type = 'ai.kilo.uts.token.issued' AND event.account_id = NEW.account_id
      AND event.event #>> '{data,outcome}' = 'success'
      AND event.event #> '{data,attributes}' @> jsonb_build_object(
        'grantType', CASE WHEN is_sidebar THEN 'workspace_sidebar' ELSE 'worktree_runtime' END,
        'grantId', NEW.id, 'action', CASE WHEN is_sidebar THEN 'register' ELSE 'issue' END
      )
  ) THEN
    RAISE EXCEPTION 'workspace grant admission needs an audit event'
      USING ERRCODE = '23514', CONSTRAINT = 'workspace_grant_admission_audit';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER worktree_grant_admission_audit AFTER INSERT ON uts.worktree_runtime_grants
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.check_workspace_grant_admission_audit();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER sidebar_grant_registration_audit AFTER INSERT ON uts.workspace_sidebar_grants
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.check_workspace_grant_admission_audit();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER sidebar_grant_renewal_audit AFTER UPDATE ON uts.workspace_sidebar_grants
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (current_user <> 'uts_owner' AND NEW.subject_issued_at > OLD.subject_issued_at)
  EXECUTE FUNCTION uts.check_workspace_grant_admission_audit();
--> statement-breakpoint

CREATE FUNCTION uts.guard_third_party_consent_authority() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.gate_passes AS pass
    JOIN uts.browser_sessions AS session ON session.id = pass.browser_session_id
    JOIN uts.accounts AS account ON account.id = pass.account_id
    JOIN uts.third_party_clients AS client ON client.client_id = NEW.client_id
    WHERE pass.id = NEW.gate_pass_id AND pass.account_id = NEW.account_id
      AND pass.action = 'third_party_approve' AND pass.tier = 'b' AND pass.status = 'consumed'
      AND pass.xmin = pg_current_xact_id()::xid
      AND pass.passed_at = now() AND pass.consumed_at = now() AND pass.expires_at > now()
      AND session.token_hash IS NOT NULL AND account.status = 'active' AND client.status = 'active'
      AND pass.satisfied_by = uts.tier_b_checks(NEW.account_id, session.id, NULL)
      AND (NEW.org_id IS NULL OR EXISTS (
        SELECT 1 FROM uts.org_memberships AS member
        WHERE member.org_id = NEW.org_id AND member.account_id = NEW.account_id AND member.status = 'active'
      ))
      AND (NEW.selected_sso_activation IS NULL OR EXISTS (
        SELECT 1 FROM uts.selected_org_sso_from_browser(
          session.id, NEW.account_id, NEW.org_id, date_trunc('milliseconds', session.auth_time)
        ) AS proof
        WHERE proof.selected_sso_activation = NEW.selected_sso_activation
      ))
  ) THEN
    RAISE EXCEPTION 'consent needs fresh browser tier B authority for this client and organization'
      USING ERRCODE = '23514', CONSTRAINT = 'third_party_consent_authority';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER third_party_consent_authority BEFORE INSERT ON uts.third_party_consents
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_third_party_consent_authority();
--> statement-breakpoint

CREATE FUNCTION uts.guard_third_party_consent_withdrawal() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.status <> 'active' OR NEW.status <> 'revoked' OR NEW.revoked_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'consent can only be withdrawn once'
      USING ERRCODE = '23514', CONSTRAINT = 'third_party_consent_withdrawal';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER third_party_consent_withdrawal BEFORE UPDATE OF status, revoked_at ON uts.third_party_consents
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_third_party_consent_withdrawal();
--> statement-breakpoint

CREATE FUNCTION uts.check_third_party_consent_effects() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  client_ref text := uts.audit_client_id(NEW.client_id);
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF EXISTS (
      SELECT 1 FROM uts.audit_events AS event
      JOIN uts.gate_passes AS pass ON pass.id = NEW.gate_pass_id
      JOIN uts.notices AS notice ON notice.audit_event_id = event.event_id AND notice.account_id = NEW.account_id
      WHERE event.created_at = now() AND event.txid = pg_current_xact_id()
        AND event.shard = ANY (ARRAY[0,1,2,3,4,5,6,7]::smallint[])
        AND event.event_type = 'ai.kilo.uts.consent.granted' AND event.account_id = NEW.account_id
        AND event.event #>> '{data,outcome}' = 'success'
        AND event.event #> '{data,attributes}' = jsonb_strip_nulls(jsonb_build_object(
          'clientId', client_ref, 'clientKind', 'third_party', 'consentId', NEW.id, 'gatePassId', pass.id,
          'gateChecks', to_jsonb(pass.satisfied_by), 'scopes', to_jsonb(NEW.scopes), 'org', NEW.org_id,
          'sessionId', pass.browser_session_id
        ))
        AND notice.created_at = now() AND notice.kind = 'third_party_client_approved'
        AND notice.details ->> 'clientId' = client_ref
    ) THEN
      RETURN NULL;
    END IF;
    RAISE EXCEPTION 'consent approval needs its audit event and notice'
      USING ERRCODE = '23514', CONSTRAINT = 'third_party_consent_approval_effects';
  END IF;

  IF EXISTS (
    SELECT 1 FROM uts.revocations AS entry
    JOIN uts.audit_events AS event ON event.account_id = entry.subject_id
    WHERE entry.kind = 'subject' AND entry.subject_id = NEW.account_id
      AND entry.revoked_before >= now() AND entry.xmin = pg_current_xact_id()::xid
      AND event.created_at = now() AND event.txid = pg_current_xact_id()
      AND event.shard = ANY (ARRAY[0,1,2,3,4,5,6,7]::smallint[])
      AND event.event #>> '{data,outcome}' = 'success'
      AND (event.event_type IN ('ai.kilo.uts.subject.revoked', 'ai.kilo.uts.credential_removal.synced')
        OR (event.event_type = 'ai.kilo.uts.primary_email.sessions_revoked'
          AND event.event #> '{data,attributes,recoveryRequired}' = 'true'::jsonb))
  ) THEN
    RETURN NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM uts.audit_events AS event
    JOIN uts.browser_sessions AS session ON session.id::text = event.event #>> '{data,attributes,sessionId}'
    JOIN uts.accounts AS account ON account.id = session.account_id
    WHERE event.created_at = now() AND event.txid = pg_current_xact_id()
      AND event.shard = ANY (ARRAY[0,1,2,3,4,5,6,7]::smallint[])
      AND event.event_type = 'ai.kilo.uts.consent.withdrawn' AND event.account_id = NEW.account_id
      AND event.event #>> '{data,outcome}' = 'success'
      AND event.event #> '{data,attributes}' @> jsonb_build_object('consentId', NEW.id, 'clientId', client_ref)
      AND session.account_id = NEW.account_id AND session.token_hash IS NOT NULL
      AND session.status = 'active' AND least(session.expires_at, session.idle_expires_at) > now()
      AND account.status = 'active'
  ) THEN
    RAISE EXCEPTION 'consent withdrawal needs an audit event from its live browser session'
      USING ERRCODE = '23514', CONSTRAINT = 'third_party_consent_withdrawal_effects';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER third_party_consent_effects AFTER INSERT OR UPDATE ON uts.third_party_consents
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.check_third_party_consent_effects();
--> statement-breakpoint

CREATE FUNCTION uts.guard_org_credential_creator() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  is_bot boolean := TG_TABLE_NAME = 'org_bot_keys';
  subject text := to_jsonb(NEW) ->> CASE WHEN is_bot THEN 'created_by' ELSE 'account_id' END;
  roles uts.org_role[] := CASE WHEN is_bot THEN ARRAY['owner','admin']::uts.org_role[] END;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.gate_passes AS pass
    WHERE pass.id = NEW.gate_pass_id AND pass.account_id = subject
      AND (
        EXISTS (
          SELECT 1 FROM uts.account_session(subject, pass.browser_session_id) AS holder
          WHERE holder.browser_session_id = pass.browser_session_id
            AND uts.lock_org_role(NEW.org_id, subject, holder.amr, roles)
        )
        OR EXISTS (
          SELECT 1 FROM uts.refresh_grants AS grant_row
          JOIN uts.device_sessions AS session ON session.id = grant_row.device_session_id
          JOIN uts.accounts AS account ON account.id = grant_row.account_id
          WHERE grant_row.device_session_id = pass.device_session_id AND grant_row.account_id = subject
            AND session.account_id = subject AND session.status = 'active' AND account.status = 'active'
            AND grant_row.status = 'active' AND least(grant_row.expires_at, grant_row.idle_expires_at) > now()
            AND uts.lock_org_role(NEW.org_id, subject, session.amr, roles)
        )
      )
  ) THEN
    RAISE EXCEPTION 'an organization credential needs a live session with its required membership and SSO'
      USING ERRCODE = '23514', CONSTRAINT = 'org_credential_creator';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER pat_org_credential_creator BEFORE INSERT ON uts.personal_access_tokens
  FOR EACH ROW WHEN (current_user <> 'uts_owner' AND NEW.org_id IS NOT NULL)
  EXECUTE FUNCTION uts.guard_org_credential_creator();
--> statement-breakpoint
CREATE TRIGGER bot_key_org_credential_creator BEFORE INSERT ON uts.org_bot_keys
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_org_credential_creator();
--> statement-breakpoint

CREATE FUNCTION uts.guard_bot_key_keep_deadline() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.flagged_at <= now() - interval '168 hours' OR OLD.expires_at <= now()
    OR NEW.flagged_at IS DISTINCT FROM OLD.flagged_at THEN
    RAISE EXCEPTION 'a lapsed bot key cannot be kept or have its deadline reset'
      USING ERRCODE = '23514', CONSTRAINT = 'bot_key_keep_deadline';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER bot_key_keep_deadline BEFORE UPDATE ON uts.org_bot_keys
  FOR EACH ROW WHEN (current_user <> 'uts_owner' AND OLD.status = 'flagged' AND NEW.status = 'kept')
  EXECUTE FUNCTION uts.guard_bot_key_keep_deadline();
--> statement-breakpoint

CREATE FUNCTION uts.check_bot_key_keep_authority() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.audit_events AS event
    CROSS JOIN LATERAL uts.account_session(NEW.kept_by, CASE
      WHEN pg_input_is_valid(event.event #>> '{data,attributes,grantId}', 'uuid')
      THEN (event.event #>> '{data,attributes,grantId}')::uuid
    END) AS holder
    WHERE event.created_at = now() AND event.txid = pg_current_xact_id()
      AND event.shard = ANY (ARRAY[0,1,2,3,4,5,6,7]::smallint[])
      AND event.event_type = 'ai.kilo.uts.bot_key.kept' AND event.account_id = NEW.kept_by
      AND event.event #>> '{data,outcome}' = 'success'
      AND event.event #> '{data,attributes}' @> jsonb_build_object(
        'botKeyId', NEW.id, 'org', NEW.org_id, 'createdBy', NEW.created_by,
        'clientId', uts.audit_client_id(holder.client_id)
      )
      AND uts.org_role_met(NEW.org_id, NEW.kept_by, holder.amr, ARRAY['owner','admin']::uts.org_role[])
      AND event.event #> '{data,attributes,gateChecks}' = to_jsonb(
        uts.tier_b_checks(NEW.kept_by, holder.browser_session_id, holder.device_session_id)
      )
      AND event.event #> '{data,attributes,gateChecks}' <> '[]'::jsonb
  ) THEN
    RAISE EXCEPTION 'keeping a bot key needs audit evidence from a live organization admin with a fresh tier B check'
      USING ERRCODE = '23514', CONSTRAINT = 'bot_key_keep_authority';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER bot_key_keep_authority AFTER UPDATE ON uts.org_bot_keys
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (current_user <> 'uts_owner' AND OLD.status = 'flagged' AND NEW.status = 'kept')
  EXECUTE FUNCTION uts.check_bot_key_keep_authority();
--> statement-breakpoint

CREATE FUNCTION uts.guard_preview_ticket_redemption() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.status <> 'issued' OR OLD.expires_at <= statement_timestamp()
    OR NEW.consumed_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'only an unexpired issued preview ticket can be redeemed'
      USING ERRCODE = '23514', CONSTRAINT = 'preview_ticket_redemption';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER preview_ticket_redemption BEFORE UPDATE OF status, consumed_at ON uts.tickets
  FOR EACH ROW WHEN (current_user <> 'uts_owner' AND OLD.purpose = 'preview'
    AND OLD.status IS DISTINCT FROM NEW.status AND NEW.status = 'consumed')
  EXECUTE FUNCTION uts.guard_preview_ticket_redemption();
--> statement-breakpoint

CREATE FUNCTION uts.guard_preview_session_ticket_and_deadline() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  parent_deadline timestamptz;
  request_time timestamptz := statement_timestamp();
BEGIN
  SELECT uts.preview_session_parent_deadline(ticket) INTO parent_deadline
  FROM uts.tickets AS ticket
  WHERE ticket.ticket_hash = NEW.ticket_hash AND ticket.xmin = pg_current_xact_id()::xid
    AND ticket.purpose = 'preview' AND ticket.audience = 'cloud-agent-preview' AND ticket.client_id = 'kilo-web'
    AND ticket.web_session_id IS NOT NULL AND ticket.grant_id IS NULL
    AND ticket.status = 'consumed' AND ticket.consumed_at = now()
    AND ticket.resource = 'preview/' || (NEW.binding ->> 'targetId') || '/' || (NEW.binding ->> 'port');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'preview session needs a matching ticket redeemed in this transaction'
      USING ERRCODE = '23514', CONSTRAINT = 'preview_session_redeemed_ticket';
  END IF;
  IF parent_deadline IS NULL OR NEW.expires_at <= request_time
    OR NEW.expires_at > date_trunc('second', least(parent_deadline, request_time + interval '1 hour')) THEN
    RAISE EXCEPTION 'preview session deadline exceeds its live parent or one hour'
      USING ERRCODE = '23514', CONSTRAINT = 'preview_session_deadline';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER preview_session_ticket_and_deadline BEFORE INSERT ON uts.preview_sessions
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_preview_session_ticket_and_deadline();
--> statement-breakpoint

CREATE FUNCTION uts.check_preview_session_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  ticket uts.tickets%ROWTYPE;
  ticket_ref text := uts.credential_reference(NEW.ticket_hash);
BEGIN
  SELECT * INTO STRICT ticket FROM uts.tickets WHERE ticket_hash = NEW.ticket_hash;
  IF NOT EXISTS (
    SELECT 1 FROM uts.audit_events AS event
    WHERE event.created_at = now() AND event.txid = pg_current_xact_id()
      AND event.shard = ANY (ARRAY[0,1,2,3,4,5,6,7]::smallint[])
      AND event.event_type = 'ai.kilo.uts.ticket.redeemed' AND event.account_id = ticket.account_id
      AND event.event #>> '{data,outcome}' = 'success'
      AND event.event #> '{data,attributes}' @> jsonb_build_object('ticketRef', ticket_ref,
        'purpose', 'preview', 'audience', 'cloud-agent-preview', 'grantId', ticket.web_session_id)
  ) OR NOT EXISTS (
    SELECT 1 FROM uts.audit_events AS event
    WHERE event.created_at = now() AND event.txid = pg_current_xact_id()
      AND event.shard = ANY (ARRAY[0,1,2,3,4,5,6,7]::smallint[])
      AND event.event_type = 'ai.kilo.uts.preview_session.issued' AND event.account_id = ticket.account_id
      AND event.event #>> '{data,outcome}' = 'success'
      AND event.event #> '{data,attributes}' @> jsonb_strip_nulls(jsonb_build_object(
        'ticketRef', ticket_ref, 'sessionId', ticket.web_session_id, 'org', ticket.org_id,
        'workload', 'cloud-agent-next'
      ))
  ) THEN
    RAISE EXCEPTION 'preview session needs both redemption and issuance audit events'
      USING ERRCODE = '23514', CONSTRAINT = 'preview_session_audit';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER preview_session_audit AFTER INSERT ON uts.preview_sessions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.check_preview_session_audit();
--> statement-breakpoint

CREATE FUNCTION uts.guard_runtime_handle_authority() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  request_time timestamptz := statement_timestamp();
  issued_at timestamptz := to_timestamp((NEW.binding ->> 'iat')::double precision);
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.sandbox_grants AS authority
    JOIN uts.accounts AS account ON account.id = authority.account_id
    WHERE authority.id = NEW.sandbox_grant_id AND authority.status = 'active'
      AND authority.sandbox_session_id = NEW.binding ->> 'sandboxSessionKey'
      AND authority.sandbox_session_id ~ '^.+:(0|[1-9][0-9]*)$'
      AND regexp_replace(authority.sandbox_session_id, ':(0|[1-9][0-9]*)$', '') = NEW.binding ->> 'sessionId'
      AND authority.authorization_id = NEW.binding ->> 'authorizationId'
      AND authority.allocation_id = NEW.binding ->> 'allocationId'
      AND account.status = 'active' AND NOT uts.subject_revoked_since(account.id, authority.created_at)
      AND (authority.org_id IS NULL OR EXISTS (
        SELECT 1 FROM uts.org_memberships AS member
        WHERE member.org_id = authority.org_id AND member.account_id = authority.account_id AND member.status = 'active'
      ))
      AND issued_at <= request_time + interval '1 minute'
      AND NEW.expires_at > greatest(request_time, issued_at)
      AND NEW.expires_at <= least(date_trunc('second', authority.expires_at), issued_at + interval '24 hours')
      AND extract(epoch FROM NEW.expires_at) = (NEW.binding ->> 'exp')::bigint
    FOR UPDATE OF authority NOWAIT
  ) THEN
    RAISE EXCEPTION 'runtime handle needs a live matching sandbox grant and bounded expiry'
      USING ERRCODE = '23514', CONSTRAINT = 'runtime_handle_authority';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER runtime_handle_authority BEFORE INSERT OR UPDATE ON uts.runtime_handles
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_runtime_handle_authority();
--> statement-breakpoint

CREATE FUNCTION uts.guard_runtime_handle_rebinding() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.expires_at <= statement_timestamp() OR
    ((OLD.binding - 'exp') #- '{fence,connectionId}' #- '{fence,connectionOrdinal}') IS DISTINCT FROM
    ((NEW.binding - 'exp') #- '{fence,connectionId}' #- '{fence,connectionOrdinal}') THEN
    RAISE EXCEPTION 'runtime handle identity cannot change and the old handle must be live'
      USING ERRCODE = '23514', CONSTRAINT = 'runtime_handle_rebinding_identity';
  END IF;
  IF (OLD.binding -> 'fence') IS DISTINCT FROM (NEW.binding -> 'fence') AND (
    OLD.binding #>> '{fence,connectionId}' IS NOT DISTINCT FROM NEW.binding #>> '{fence,connectionId}'
    OR coalesce((NEW.binding #>> '{fence,connectionOrdinal}')::bigint, -1)
      <= coalesce((OLD.binding #>> '{fence,connectionOrdinal}')::bigint, -1)
  ) THEN
    RAISE EXCEPTION 'runtime handle fence must advance to a new connection'
      USING ERRCODE = '23514', CONSTRAINT = 'runtime_handle_rebinding_fence';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER runtime_handle_rebinding BEFORE UPDATE ON uts.runtime_handles
  FOR EACH ROW WHEN (current_user <> 'uts_owner') EXECUTE FUNCTION uts.guard_runtime_handle_rebinding();
--> statement-breakpoint

CREATE FUNCTION uts.check_runtime_handle_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.audit_events AS event
    JOIN uts.sandbox_grants AS authority ON authority.id = NEW.sandbox_grant_id
    WHERE event.created_at = now() AND event.txid = pg_current_xact_id()
      AND event.shard = ANY (ARRAY[0,1,2,3,4,5,6,7]::smallint[])
      AND event.event_type = 'ai.kilo.uts.runtime_handle.issued' AND event.account_id = authority.account_id
      AND event.event #>> '{data,outcome}' = 'success'
      AND event.event #>> '{data,activityId}' = CASE TG_OP WHEN 'INSERT' THEN '1' ELSE '2' END
      AND event.event #> '{data,attributes}' @> jsonb_strip_nulls(jsonb_build_object(
        'grantId', authority.id, 'runtimeGrantId', NEW.binding ->> 'grantId',
        'workload', 'cloud-agent-next', 'org', authority.org_id
      ))
  ) THEN
    RAISE EXCEPTION 'runtime handle issuance needs an audit event'
      USING ERRCODE = '23514', CONSTRAINT = 'runtime_handle_audit';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER runtime_handle_audit AFTER INSERT OR UPDATE ON uts.runtime_handles
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner')
  EXECUTE FUNCTION uts.check_runtime_handle_audit();
--> statement-breakpoint

REVOKE ALL ON FUNCTION uts.guard_browser_selected_sso_proof(), uts.guard_browser_insert_sso_proof(),
  uts.guard_worktree_grant_deadline(), uts.guard_sidebar_grant_admission(), uts.check_workspace_grant_admission_audit(),
  uts.guard_third_party_consent_authority(), uts.guard_third_party_consent_withdrawal(),
  uts.guard_org_credential_creator(),
  uts.check_third_party_consent_effects(), uts.guard_bot_key_keep_deadline(), uts.check_bot_key_keep_authority(),
  uts.guard_preview_ticket_redemption(), uts.guard_preview_session_ticket_and_deadline(),
  uts.check_preview_session_audit(), uts.guard_runtime_handle_authority(),
  uts.guard_runtime_handle_rebinding(), uts.check_runtime_handle_audit() FROM PUBLIC;
