import { describe, expect, it } from 'vitest';
import { insertAccount, insertGatePass, randomHash, sqlStateOf } from './harness';
import {
  APP_SELECT_TABLES,
  AUTHORITY_COLUMN_GRANTS,
  AUTHORITY_CREDENTIAL_DELETES,
  INSUFFICIENT_PRIVILEGE,
  OAUTH_COLUMN_GRANTS,
  OAUTH_GUARDED_DELETES,
  RETENTION_TABLES,
  SIGN_IN_RETENTION_TABLES,
  UPDATE_COLUMN,
  db,
  todayPartition,
  usePrivilegesDatabase,
} from './privileges-helpers';

usePrivilegesDatabase();

describe('functions', () => {
  it('grant EXECUTE to no role except the ones each migration names', async () => {
    const admin = await db.connect();
    const result = await admin.query<{ routine: string; grantee: string }>(
      `WITH routines AS (
         SELECT p.*, count(*) OVER (PARTITION BY p.proname) AS overloads
         FROM pg_proc p WHERE p.pronamespace = 'uts'::regnamespace
       )
       SELECT CASE WHEN p.overloads = 1 THEN p.proname::text
                   ELSE p.oid::regprocedure::text END AS routine,
              coalesce(grantee.rolname::text, 'PUBLIC') ||
                CASE WHEN acl.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END AS grantee
       FROM routines AS p
       CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) AS acl
       LEFT JOIN pg_roles AS grantee ON grantee.oid = acl.grantee
       WHERE acl.privilege_type = 'EXECUTE' AND acl.grantee <> p.proowner
       ORDER BY 1, 2`
    );
    expect(result.rows).toEqual([
      { routine: 'anonymous_writer', grantee: 'uts_app' },
      { routine: 'bind_org_bot_keys_service_account', grantee: 'uts_app' },
      { routine: 'clear_credential_recovery', grantee: 'uts_kid_revoker' },
      { routine: 'email_start_play_budget_day_valid', grantee: 'uts_app' },
      { routine: 'end_long_transactions', grantee: 'uts_app' },
      { routine: 'exempt_code_attestation', grantee: 'uts_app' },
      { routine: 'feed_entries_of_statement', grantee: 'uts_app' },
      { routine: 'is_audit_event', grantee: 'uts_app' },
      { routine: 'is_audit_event', grantee: 'uts_import' },
      { routine: 'is_current_credential_reset', grantee: 'uts_app' },
      { routine: 'is_current_web_invalidation_receipt', grantee: 'uts_app' },
      { routine: 'is_current_workos_relink', grantee: 'uts_app' },
      { routine: 'is_resource_set', grantee: 'uts_app' },
      { routine: 'is_resource_set', grantee: 'uts_import' },
      { routine: 'is_scope', grantee: 'uts_app' },
      { routine: 'is_scope_set', grantee: 'uts_app' },
      { routine: 'list_unbound_org_bot_key_orgs', grantee: 'uts_app' },
      { routine: 'lookup_bot_key', grantee: 'uts_pat' },
      { routine: 'lookup_bot_key_v2', grantee: 'uts_pat' },
      { routine: 'lookup_pat_v2', grantee: 'uts_pat' },
      { routine: 'lookup_pat_v3', grantee: 'uts_pat' },
      { routine: 'lookup_pat_v4', grantee: 'uts_pat' },
      { routine: 'maintain_audit_partitions', grantee: 'uts_app' },
      { routine: 'revoke_signing_key', grantee: 'uts_kid_revoker' },
    ]);
  });

  it('keeps only the retained SQL routines', async () => {
    const admin = await db.connect();
    const result = await admin.query<{ routine: string }>(
      `SELECT p.oid::regprocedure::text AS routine
       FROM pg_proc p
       WHERE p.pronamespace = 'uts'::regnamespace
       ORDER BY 1`
    );
    expect(result.rows.map(row => row.routine)).toEqual([
      'uts.account_of_email(text)',
      'uts.advance_runtime_delegation_pepper(text,integer)',
      'uts.anonymous_writer(inet)',
      'uts.audit_client_id(text)',
      'uts.audit_partition_maintenance_at(timestamp with time zone,integer)',
      'uts.audit_partition_unrelayed_query(text)',
      'uts.authority_effect_digest(text,jsonb)',
      'uts.bind_org_bot_keys_service_account(uuid,text)',
      'uts.check_credential_lifecycle_evidence()',
      'uts.check_sandbox_end_transition()',
      'uts.check_sandbox_issue_not_retired()',
      'uts.check_sandbox_retirement_binding()',
      'uts.check_sandbox_retirement_ended()',
      'uts.check_sidebar_issue_not_retired()',
      'uts.check_sidebar_retirement_binding()',
      'uts.check_sign_in_method_proof()',
      'uts.check_workflow_creation_audited()',
      'uts.check_workflow_grant_revocation_audited()',
      'uts.check_workflow_grant_revocation_feed()',
      'uts.check_workflow_source_binding()',
      'uts.check_worktree_issue_not_retired()',
      'uts.check_worktree_retirement_binding()',
      'uts.clear_credential_recovery(text,text,uuid,bigint,text,text)',
      'uts.clear_deleted_pending_mailbox_move()',
      'uts.clear_kept_bot_key_on_reflag()',
      'uts.deny_bot_runtime_reopening()',
      'uts.deny_live_bot_runtime_delete()',
      'uts.deny_live_workspace_grant_delete()',
      'uts.deny_runtime_lock_column_update()',
      'uts.email_start_play_budget_day_valid(date,timestamp with time zone)',
      'uts.end_long_transactions()',
      'uts.end_long_transactions_after(interval)',
      'uts.end_subject_workflow_grants()',
      'uts.end_workflow_grants_of(text,uuid)',
      'uts.exempt_code_attestation(text,bytea)',
      'uts.feed_browser_session_end()',
      'uts.feed_ended_sandbox_grant()',
      'uts.feed_entries_of_statement()',
      'uts.feed_retired_bot_runtime_lease()',
      'uts.fill_notice_recipient()',
      'uts.flag_bot_keys_of_deleted_account()',
      'uts.guard_account_erasure()',
      'uts.guard_account_mailbox_update()',
      'uts.guard_account_recovery_stop()',
      'uts.guard_account_revocation_progress()',
      'uts.guard_account_status_operation()',
      'uts.guard_attestation_claim()',
      'uts.guard_audit_watermark()',
      'uts.guard_authority_credential_delete()',
      'uts.guard_authorization_code_delete()',
      'uts.guard_backchannel_logout_outbox_delete()',
      'uts.guard_bot_key_keep_deadline()',
      'uts.guard_browser_insert_sso_proof()',
      'uts.guard_browser_selected_sso_proof()',
      'uts.guard_browser_session_retention()',
      'uts.guard_browser_session_retention_clock()',
      'uts.guard_consumed_proof()',
      'uts.guard_consumed_ticket()',
      'uts.guard_credential_removal_fence_delete()',
      'uts.guard_credential_removal_fence_progress()',
      'uts.guard_deleted_account_insert()',
      'uts.guard_device_approval_source()',
      'uts.guard_device_code_progress()',
      'uts.guard_device_selected_sso()',
      'uts.guard_discord_stream_ticket_delete()',
      'uts.guard_discord_stream_ticket_transition()',
      'uts.guard_email_code_progress()',
      'uts.guard_email_start_attestation_window()',
      'uts.guard_email_start_play_budget()',
      'uts.guard_expiring_sign_in_row()',
      'uts.guard_hold_progress()',
      'uts.guard_known_sign_in_clock()',
      'uts.guard_mailbox_code_stop()',
      'uts.guard_mailbox_code_windows()',
      'uts.guard_mailbox_reservation_result()',
      'uts.guard_notice_transition()',
      'uts.guard_oidc_trust_policy_revocation()',
      'uts.guard_operator_audit_event()',
      'uts.guard_operator_key_revocation()',
      'uts.guard_passkey_counter_use()',
      'uts.guard_pat_sso_provenance()',
      'uts.guard_pending_mailbox_version()',
      'uts.guard_play_decode_budget()',
      'uts.guard_preview_ticket_redemption()',
      'uts.guard_provider_sign_in_retention()',
      'uts.guard_pushed_authorization_request_consume()',
      'uts.guard_revocation_progress()',
      'uts.guard_revoked_at()',
      'uts.guard_runtime_attestation()',
      'uts.guard_runtime_handle_expiry()',
      'uts.guard_runtime_handle_rebinding()',
      'uts.guard_secret_crud_confirmation()',
      'uts.guard_session_ingest_parent_end()',
      'uts.guard_sidebar_end()',
      'uts.guard_sign_in_failure_window()',
      'uts.guard_sign_in_flow_exchange_attempts()',
      'uts.guard_sign_in_flow_method_proof()',
      'uts.guard_sign_in_pending_signups_consume()',
      'uts.guard_sign_in_retention()',
      'uts.guard_sign_in_signup_ja4_bind()',
      'uts.guard_sign_in_start_window()',
      'uts.guard_third_party_consent_withdrawal()',
      'uts.guard_ticket_retention()',
      'uts.guard_user_code_failure_retention()',
      'uts.guard_web_authority_readiness_progress()',
      'uts.guard_web_invalidation_floor()',
      'uts.guard_web_mirror_version()',
      'uts.guard_workflow_grant_revocation()',
      'uts.guard_workspace_sidebar_grant_delete()',
      'uts.guard_workspace_sidebar_grant_update()',
      'uts.guard_worktree_retirement_feed()',
      'uts.is_audit_event(jsonb)',
      'uts.is_current_credential_reset(text,text)',
      'uts.is_current_web_invalidation_receipt(uuid,text,bigint)',
      'uts.is_current_workos_relink(text,text)',
      'uts.is_resource_set(text[])',
      'uts.is_scope_set(text[])',
      'uts.is_scope(text)',
      'uts.list_unbound_org_bot_key_orgs(uuid,integer)',
      'uts.lock_sandbox_session(text)',
      'uts.lock_subject(text)',
      'uts.lookup_bot_key(bytea)',
      'uts.lookup_bot_key_v2(bytea)',
      'uts.lookup_pat_v2(bytea)',
      'uts.lookup_pat_v3(bytea)',
      'uts.lookup_pat_v4(bytea)',
      'uts.maintain_audit_partitions()',
      'uts.protect_blocked_client_metadata()',
      'uts.protect_consumed_authorization_code()',
      'uts.protect_live_oauth_row()',
      'uts.refuse_early_retention()',
      'uts.refuse_reopening()',
      'uts.refuse_unblock_with_active_families()',
      'uts.reject_identity_row_reassignment()',
      'uts.remember_runtime_delegation_revoked_key()',
      'uts.require_bot_key_gate_pass()',
      'uts.require_code_attestation()',
      'uts.require_consent_families_revoked()',
      'uts.require_fresh_credential_gate()',
      'uts.require_inputs(text,boolean)',
      'uts.require_live_device_code_for_token_rotation()',
      'uts.require_refresh_rotation_tombstone()',
      'uts.revoke_signing_key(text,text,timestamp with time zone,text,integer,double precision,text)',
      'uts.stamp_attestation_counter()',
      'uts.stamp_revocation()',
      'uts.stamp_revocation_feed_seq()',
      'uts.tier_b_checks(text,uuid,uuid)',
    ]);
  });
});

describe('app login uts_app_a', () => {
  const login = 'uts_app_a' as 'uts_app_a' | 'uts_app_b';

  it('cannot reopen a consumed gate pass', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect(login);
    const account = await insertAccount(owner);
    const pass = await insertGatePass(owner, account, 'passkey_add');
    await owner.query(
      "UPDATE uts.gate_passes SET status = 'consumed', consumed_at = now() WHERE id = $1",
      [pass]
    );
    expect(
      await sqlStateOf(() =>
        app.query("UPDATE uts.gate_passes SET status = 'open', consumed_at = NULL WHERE id = $1", [
          pass,
        ])
      )
    ).toBe('23514');
  });

  it('cannot read an audit partition directly', async () => {
    const app = await db.connect(login);
    expect(await sqlStateOf(() => app.query(`SELECT * FROM uts.${todayPartition}`))).toBe(
      INSUFFICIENT_PRIVILEGE
    );
  });

  it.each(
    APP_SELECT_TABLES.filter(
      table =>
        !(table in OAUTH_COLUMN_GRANTS) &&
        !(table in AUTHORITY_COLUMN_GRANTS) &&
        !OAUTH_GUARDED_DELETES.includes(table)
    )
  )('cannot update the protected column or delete uts.%s directly', async table => {
    const app = await db.connect(login);
    // Closed here: this file opens a connection per test, and these cases alone are dozens.
    try {
      await app.query(`SELECT 1 FROM uts.${table} LIMIT 1`);
      const column = UPDATE_COLUMN[table] ?? 'status';
      const statements = [`UPDATE uts.${table} SET ${column} = ${column} WHERE false`];
      if (
        !SIGN_IN_RETENTION_TABLES.includes(table) &&
        !AUTHORITY_CREDENTIAL_DELETES.includes(table) &&
        !RETENTION_TABLES.includes(table) &&
        table !== 'tickets' &&
        table !== 'browser_sessions'
      ) {
        statements.push(`DELETE FROM uts.${table} WHERE false`);
      }
      for (const statement of statements) {
        expect(await sqlStateOf(() => app.query(statement))).toBe(INSUFFICIENT_PRIVILEGE);
      }
    } finally {
      await app.end();
    }
  });

  it('erases only fences for the exact deleted subject', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect(login);
    const erased = await insertAccount(owner);
    const unrelated = await insertAccount(owner);
    const hash = randomHash();
    await owner.query(
      `INSERT INTO uts.credential_removal_fences (subject, target_ref, source_version)
       VALUES ($1, $3, 1), ($2, $3, 1)`,
      [erased, unrelated, hash]
    );
    await owner.query(
      `INSERT INTO uts.subject_tombstones (subject, operation, reason, source_version, operation_id)
       VALUES ($1, 'revoke', 'account_deleted', 1, gen_random_uuid())`,
      [erased]
    );
    const removeFence = (subject: string) =>
      app.query('DELETE FROM uts.credential_removal_fences WHERE subject = $1', [subject]);
    expect(await sqlStateOf(() => removeFence(erased))).toBe('23514');
    await owner.query('DELETE FROM uts.accounts WHERE id = $1', [erased]);
    expect(await sqlStateOf(() => removeFence(unrelated))).toBe('23514');
    expect((await removeFence(erased)).rowCount).toBe(1);
    expect(
      (
        await owner.query(
          'SELECT subject FROM uts.credential_removal_fences WHERE target_ref = $1',
          [hash]
        )
      ).rows
    ).toEqual([{ subject: unrelated }]);
  });
});

describe('app login uts_app_b', () => {
  const login = 'uts_app_b' as 'uts_app_a' | 'uts_app_b';

  it('cannot reopen a consumed gate pass', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect(login);
    const account = await insertAccount(owner);
    const pass = await insertGatePass(owner, account, 'passkey_add');
    await owner.query(
      "UPDATE uts.gate_passes SET status = 'consumed', consumed_at = now() WHERE id = $1",
      [pass]
    );
    expect(
      await sqlStateOf(() =>
        app.query("UPDATE uts.gate_passes SET status = 'open', consumed_at = NULL WHERE id = $1", [
          pass,
        ])
      )
    ).toBe('23514');
  });

  it('cannot read an audit partition directly', async () => {
    const app = await db.connect(login);
    expect(await sqlStateOf(() => app.query(`SELECT * FROM uts.${todayPartition}`))).toBe(
      INSUFFICIENT_PRIVILEGE
    );
  });

  it.each(
    APP_SELECT_TABLES.filter(
      table =>
        !(table in OAUTH_COLUMN_GRANTS) &&
        !(table in AUTHORITY_COLUMN_GRANTS) &&
        !OAUTH_GUARDED_DELETES.includes(table)
    )
  )('cannot update the protected column or delete uts.%s directly', async table => {
    const app = await db.connect(login);
    // Closed here: this file opens a connection per test, and these cases alone are dozens.
    try {
      await app.query(`SELECT 1 FROM uts.${table} LIMIT 1`);
      const column = UPDATE_COLUMN[table] ?? 'status';
      const statements = [`UPDATE uts.${table} SET ${column} = ${column} WHERE false`];
      if (
        !SIGN_IN_RETENTION_TABLES.includes(table) &&
        !AUTHORITY_CREDENTIAL_DELETES.includes(table) &&
        !RETENTION_TABLES.includes(table) &&
        table !== 'tickets' &&
        table !== 'browser_sessions'
      ) {
        statements.push(`DELETE FROM uts.${table} WHERE false`);
      }
      for (const statement of statements) {
        expect(await sqlStateOf(() => app.query(statement))).toBe(INSUFFICIENT_PRIVILEGE);
      }
    } finally {
      await app.end();
    }
  });

  it('erases only fences for the exact deleted subject', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect(login);
    const erased = await insertAccount(owner);
    const unrelated = await insertAccount(owner);
    const hash = randomHash();
    await owner.query(
      `INSERT INTO uts.credential_removal_fences (subject, target_ref, source_version)
       VALUES ($1, $3, 1), ($2, $3, 1)`,
      [erased, unrelated, hash]
    );
    await owner.query(
      `INSERT INTO uts.subject_tombstones (subject, operation, reason, source_version, operation_id)
       VALUES ($1, 'revoke', 'account_deleted', 1, gen_random_uuid())`,
      [erased]
    );
    const removeFence = (subject: string) =>
      app.query('DELETE FROM uts.credential_removal_fences WHERE subject = $1', [subject]);
    expect(await sqlStateOf(() => removeFence(erased))).toBe('23514');
    await owner.query('DELETE FROM uts.accounts WHERE id = $1', [erased]);
    expect(await sqlStateOf(() => removeFence(unrelated))).toBe('23514');
    expect((await removeFence(erased)).rowCount).toBe(1);
    expect(
      (
        await owner.query(
          'SELECT subject FROM uts.credential_removal_fences WHERE target_ref = $1',
          [hash]
        )
      ).rows
    ).toEqual([{ subject: unrelated }]);
  });
});
