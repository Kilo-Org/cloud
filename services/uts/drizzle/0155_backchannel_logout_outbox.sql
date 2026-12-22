SET LOCAL ROLE uts_owner;
--> statement-breakpoint
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
CREATE TABLE uts.backchannel_logout_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  client_id text NOT NULL,
  subject_id text NOT NULL,
  sid uuid NOT NULL,
  logout_uri text NOT NULL,
  status text DEFAULT 'pending' NOT NULL,
  attempts integer DEFAULT 0 NOT NULL,
  next_attempt_at timestamptz DEFAULT now() NOT NULL,
  claimed_at timestamptz,
  claim_id uuid,
  created_at timestamptz DEFAULT now() NOT NULL,
  completed_at timestamptz,
  last_error text,
  CONSTRAINT backchannel_logout_outbox_client_sid_key UNIQUE (client_id, sid),
  CONSTRAINT backchannel_logout_outbox_status_check CHECK (status IN ('pending', 'sent', 'failed')),
  CONSTRAINT backchannel_logout_outbox_attempts_check CHECK (attempts >= 0 AND attempts <= 16),
  CONSTRAINT backchannel_logout_outbox_client_id_check CHECK (length(client_id) >= 1 AND length(client_id) <= 2048),
  CONSTRAINT backchannel_logout_outbox_subject_id_check CHECK (length(subject_id) >= 1 AND length(subject_id) <= 255),
  CONSTRAINT backchannel_logout_outbox_logout_uri_check CHECK (length(logout_uri) >= 1 AND length(logout_uri) <= 2048),
  CONSTRAINT backchannel_logout_outbox_last_error_check CHECK (last_error IS NULL OR length(last_error) <= 128),
  CONSTRAINT backchannel_logout_outbox_claim_shape CHECK ((claimed_at IS NULL) = (claim_id IS NULL)),
  CONSTRAINT backchannel_logout_outbox_status_shape CHECK (
    (status = 'pending' AND completed_at IS NULL)
    OR (status IN ('sent', 'failed') AND completed_at IS NOT NULL AND claimed_at IS NULL AND claim_id IS NULL)
  )
);
--> statement-breakpoint
CREATE INDEX backchannel_logout_outbox_due_idx
  ON uts.backchannel_logout_outbox USING btree (next_attempt_at)
  WHERE (status = 'pending');
--> statement-breakpoint
CREATE INDEX backchannel_logout_outbox_completed_idx
  ON uts.backchannel_logout_outbox USING btree (created_at)
  WHERE (status IN ('sent', 'failed'));
--> statement-breakpoint
CREATE INDEX backchannel_logout_outbox_pending_created_idx
  ON uts.backchannel_logout_outbox USING btree (created_at)
  WHERE (status = 'pending');
