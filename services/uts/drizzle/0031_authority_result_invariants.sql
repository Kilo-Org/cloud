SET LOCAL ROLE uts_owner;
--> statement-breakpoint

ALTER TABLE "uts"."code_attestations" ADD COLUMN "released_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "uts"."code_attestations" ADD CONSTRAINT "code_attestations_release_shape" CHECK (((released_at IS NULL) OR (state = 'verifying'::uts.attestation_state)));
--> statement-breakpoint

CREATE FUNCTION uts.guard_hold_revoke_result() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  held_subject text;
  effect_version bigint;
BEGIN
  SELECT hold.subject, hold.predecessor_version + NEW.position INTO STRICT held_subject, effect_version
  FROM uts.authority_holds AS hold WHERE hold.intent_id = NEW.intent_id;

  IF NOT EXISTS (
    SELECT 1 FROM uts.revocations AS feed
    WHERE feed.kind = 'subject' AND feed.subject_id = held_subject AND feed.revoked_at = now()
      AND feed.revoked_before >= now()
      AND (EXISTS (SELECT 1 FROM uts.accounts AS account
        WHERE account.id = held_subject AND account.revoked_before = feed.revoked_before
          AND account.xmin = pg_current_xact_id()::xid
          AND (NOT EXISTS (SELECT 1 FROM uts.revocations AS block
            WHERE block.kind = 'blocked_account' AND block.subject_id = held_subject AND block.revoked_at = now())
          OR account.status_version >= effect_version))
        OR (NOT EXISTS (SELECT 1 FROM uts.accounts AS account WHERE account.id = held_subject)
          AND EXISTS (SELECT 1 FROM uts.subject_tombstones AS tombstone WHERE tombstone.subject = held_subject
            AND tombstone.operation_id = NEW.operation_id AND tombstone.source_version = effect_version
            AND tombstone.reason = 'account_deleted' AND tombstone.created_at = now())))
  ) THEN
    RAISE EXCEPTION 'a settled held revocation must apply its subject cutoff' USING ERRCODE = '23514',
      CONSTRAINT = 'authority_hold_effects_guard_revoke_result';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER authority_hold_effects_guard_revoke_result AFTER UPDATE ON uts.authority_hold_effects
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (current_user <> 'uts_owner' AND OLD.settled_result IS NULL
  AND NEW.effect_kind = 'revoke' AND NEW.settled_result ->> 'outcome' = 'applied')
EXECUTE FUNCTION uts.guard_hold_revoke_result();
--> statement-breakpoint

CREATE FUNCTION uts.guard_access_block_cutoff() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM uts.authority_holds AS hold
    WHERE hold.subject = NEW.id AND hold.state = 'prepared' AND hold.saved_status = 'active'
      AND NEW.blocked_at = coalesce(OLD.blocked_at, now()))
  THEN
    RETURN NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM uts.accounts AS account JOIN uts.revocations AS feed
      ON feed.kind = 'subject' AND feed.subject_id = account.id AND feed.revoked_at = now()
      AND feed.revoked_before = account.revoked_before
    WHERE account.id = NEW.id AND account.status = 'blocked'
      AND account.xmin = pg_current_xact_id()::xid AND account.revoked_before >= now()
  ) THEN
    RAISE EXCEPTION 'an access block must advance the account revocation cutoff' USING ERRCODE = '23514',
      CONSTRAINT = 'accounts_guard_access_block_cutoff';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER accounts_guard_access_block_cutoff AFTER UPDATE ON uts.accounts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (current_user <> 'uts_owner' AND OLD.status = 'active' AND NEW.status = 'blocked')
EXECUTE FUNCTION uts.guard_access_block_cutoff();
--> statement-breakpoint

CREATE FUNCTION uts.guard_membership_removal_result() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM uts.personal_access_tokens WHERE account_id = NEW.account_id AND org_id = NEW.org_id AND status = 'active'
    UNION ALL
    SELECT 1 FROM uts.refresh_grants WHERE account_id = NEW.account_id AND org_id = NEW.org_id AND status = 'active'
    UNION ALL
    SELECT 1 FROM uts.third_party_grant_families WHERE account_id = NEW.account_id AND org_id = NEW.org_id AND status = 'active'
  ) THEN
    RAISE EXCEPTION 'membership removal must revoke its scoped credentials' USING ERRCODE = '23514',
      CONSTRAINT = 'org_memberships_guard_removal_result';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER org_memberships_guard_removal_result AFTER INSERT OR UPDATE ON uts.org_memberships
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner' AND NEW.status = 'removed')
EXECUTE FUNCTION uts.guard_membership_removal_result();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION uts.require_grant_revocation_feed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.revocations WHERE kind = TG_ARGV[0]::uts.revocation_kind
      AND subject_id = NEW.id::text AND feed_expires_at > now()
  ) THEN
    RAISE EXCEPTION 'revoked credential requires a live feed entry' USING ERRCODE = '23514',
      CONSTRAINT = TG_NAME;
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER pats_require_revocation_feed AFTER UPDATE ON uts.personal_access_tokens
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (current_user <> 'uts_owner' AND OLD.status = 'active' AND NEW.status = 'revoked')
EXECUTE FUNCTION uts.require_grant_revocation_feed('pat');
--> statement-breakpoint

CREATE FUNCTION uts.guard_mailbox_reservation_result() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.subject_operations AS operation
    JOIN uts.audit_events AS audit ON audit.account_id = operation.target
      AND audit.txid = pg_current_xact_id() AND audit.created_at = now()
      AND audit.event_type = 'ai.kilo.uts.primary_email.reservation_requested'
      AND audit.event #>> '{data,attributes,operationId}' = operation.operation_id::text
      AND audit.event #>> '{data,attributes,sourceVersion}' = operation.source_version::text
    LEFT JOIN uts.accounts AS account ON account.id = NEW.subject
    CROSS JOIN LATERAL (
      SELECT uts.authority_effect_digest('email', jsonb_build_object(
        'operation_id', operation.operation_id, 'subject', NEW.subject, 'primary_email', NEW.primary_email,
        'source_version', NEW.source_version, 'actor', audit.event #>> '{data,attributes,requestedBy}',
        'move', jsonb_build_object('kind', 'unconfirmed'))) AS digest
    ) AS expected
    WHERE operation.target = NEW.subject AND operation.operation = 'email_sync'
      AND operation.source_version = NEW.source_version AND operation.created_at = now()
      AND ((account.id IS NOT NULL AND account.primary_email = NEW.primary_email
        AND account.email_version = NEW.source_version)
        OR (account.id IS NULL AND EXISTS (SELECT 1 FROM uts.subject_tombstones AS tombstone
          WHERE tombstone.subject = NEW.subject AND tombstone.operation_id = operation.operation_id
            AND tombstone.operation = 'email_sync' AND tombstone.source_version = NEW.source_version
            AND tombstone.created_at = now())))
      AND (EXISTS (SELECT 1 FROM uts.unconfirmed_mailbox_receipts AS mailbox
        WHERE mailbox.operation_id = operation.operation_id AND mailbox.subject = NEW.subject
          AND mailbox.effect_digest = expected.digest AND (account.id IS NOT NULL OR mailbox.outcome = 'no_subject'))
        OR EXISTS (SELECT 1 FROM uts.authority_hold_effects AS effect JOIN uts.authority_holds AS hold USING (intent_id)
          WHERE effect.operation_id = operation.operation_id AND hold.subject = NEW.subject AND effect.effect_kind = 'email'
            AND effect.effect_digest = expected.digest AND effect.settled_result IS NOT NULL))
  ) THEN
    RAISE EXCEPTION 'mailbox reservation requires the matching authority mailbox result' USING ERRCODE = '23514',
      CONSTRAINT = 'pending_mailbox_moves_guard_result';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER pending_mailbox_moves_guard_result AFTER INSERT OR UPDATE ON uts.pending_mailbox_moves
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner')
EXECUTE FUNCTION uts.guard_mailbox_reservation_result();
--> statement-breakpoint

CREATE FUNCTION uts.guard_new_sign_in_notice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM uts.sign_ins AS history WHERE history.account_id = NEW.account_id
    AND history.signed_in_at < NEW.signed_in_at)
    AND NOT EXISTS (SELECT 1 FROM uts.notices AS notice WHERE notice.id = NEW.notice_id
      AND notice.account_id = NEW.account_id AND notice.created_at = now() AND notice.kind = 'new_device_network')
  THEN
    RAISE EXCEPTION 'a new device and network require a security notice' USING ERRCODE = '23514',
      CONSTRAINT = 'sign_ins_guard_new_notice';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER sign_ins_guard_new_notice AFTER INSERT ON uts.sign_ins
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (current_user <> 'uts_owner' AND NEW.new_device AND NEW.new_network)
EXECUTE FUNCTION uts.guard_new_sign_in_notice();
--> statement-breakpoint

GRANT UPDATE (released_at) ON uts.code_attestations TO uts_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION uts.guard_attestation_claim() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.released_at IS NOT NULL THEN
    IF TG_OP = 'UPDATE' AND OLD.state = 'verifying' AND OLD.released_at IS NULL
      AND (NEW.claim_id, NEW.claimed_at, NEW.attestation_type, NEW.key_id, NEW.state, NEW.settled_at)
        IS NOT DISTINCT FROM (OLD.claim_id, OLD.claimed_at, OLD.attestation_type, OLD.key_id, OLD.state, OLD.settled_at)
      AND NEW.released_at = now()
    THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'attestation may release only its current unsettled claim'
      USING ERRCODE = '23514', CONSTRAINT = 'attestation_claim';
  END IF;
  IF NEW.state = 'verifying' THEN
    IF NEW.claimed_at IS DISTINCT FROM now()
      OR (TG_OP = 'UPDATE' AND (OLD.claim_id = NEW.claim_id OR
        (OLD.released_at IS NULL AND OLD.claimed_at > now() - interval '15 seconds')))
      OR NOT EXISTS (
        SELECT 1 FROM uts.authorization_codes AS code
        WHERE code.code_hash = NEW.code_hash AND code.status = 'issued' AND code.expires_at > now()
          AND code.client_kind = 'first_party')
      OR (NEW.attestation_type = 'app_attest_assertion' AND NOT EXISTS (
        SELECT 1 FROM uts.app_attest_keys AS key WHERE key.key_id = NEW.key_id))
    THEN
      RAISE EXCEPTION 'attestation requires a claim on a live first-party code'
        USING ERRCODE = '23514', CONSTRAINT = 'attestation_claim';
    END IF;
  ELSIF TG_OP <> 'UPDATE' OR OLD.released_at IS NOT NULL
    OR (NEW.claim_id, NEW.claimed_at, NEW.attestation_type, NEW.key_id)
      IS DISTINCT FROM (OLD.claim_id, OLD.claimed_at, OLD.attestation_type, OLD.key_id)
    OR NEW.settled_at IS DISTINCT FROM now()
  THEN
    RAISE EXCEPTION 'attestation settlement must preserve its claim and proof'
      USING ERRCODE = '23514', CONSTRAINT = 'attestation_claim';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

DROP TRIGGER code_attestations_guard_runtime ON uts.code_attestations;
--> statement-breakpoint
CREATE TRIGGER code_attestations_guard_runtime BEFORE UPDATE ON uts.code_attestations
FOR EACH ROW EXECUTE FUNCTION uts.guard_runtime_attestation();
--> statement-breakpoint
CREATE FUNCTION uts.guard_attestation_retention() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM uts.authorization_codes AS code
    WHERE code.code_hash = OLD.code_hash AND code.expires_at >= now() - interval '1 hour')
  THEN
    RAISE EXCEPTION 'attestation must remain through its code replay window' USING ERRCODE = '23514',
      CONSTRAINT = 'code_attestations_guard_retention';
  END IF;
  RETURN OLD;
END
$$;
--> statement-breakpoint
CREATE TRIGGER code_attestations_guard_retention BEFORE DELETE ON uts.code_attestations
FOR EACH ROW WHEN (current_user <> 'uts_owner' AND pg_trigger_depth() = 0)
EXECUTE FUNCTION uts.guard_attestation_retention();
--> statement-breakpoint

CREATE FUNCTION uts.guard_attestation_refusal_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM uts.authorization_codes AS code JOIN uts.audit_events AS audit ON audit.account_id = code.account_id
      AND audit.txid = pg_current_xact_id() AND audit.created_at = now()
      AND audit.event_type = 'ai.kilo.uts.token.denied' AND audit.event #>> '{data,outcome}' = 'denied'
    WHERE code.code_hash = NEW.code_hash AND audit.event #>> '{data,outcomeDetail}' = 'attestation refused'
      AND audit.event #>> '{data,attributes,grantType}' = 'authorization_code'
      AND audit.event #>> '{data,attributes,claimId}' = NEW.claim_id::text
      AND audit.event #>> '{data,attributes,attestationType}' = NEW.attestation_type::text
      AND audit.event #>> '{data,attributes,codeRef}' = uts.credential_reference(NEW.code_hash)
      AND audit.event #>> '{data,attributes,clientId}' = uts.audit_client_id(code.client_id)
      AND audit.event #>> '{data,attributes,reason}' ~ '^[a-z_]{1,48}$'
  ) THEN
    RAISE EXCEPTION 'attestation refusal requires its denial audit' USING ERRCODE = '23514',
      CONSTRAINT = 'code_attestations_guard_refusal_audit';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER code_attestations_guard_refusal_audit AFTER UPDATE ON uts.code_attestations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (current_user <> 'uts_owner' AND OLD.state = 'verifying' AND NEW.state = 'refused')
EXECUTE FUNCTION uts.guard_attestation_refusal_audit();