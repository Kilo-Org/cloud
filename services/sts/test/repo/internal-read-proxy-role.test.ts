import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { repoRoot, serviceRoot } from './repo';

/**
 * Production-shaped PostgreSQL integration tests and schema-sync guard for
 * `setup-internal-read-proxy.sql`.
 */
const PG15_SUPER_URL = process.env.DB_MIGRATION_LEASE_PG15_URL;
const PG17_SUPER_URL = process.env.DB_MIGRATION_LEASE_PG17_URL;

const NONSUPER_POSTGRES_PASSWORD = randomBytes(24).toString('base64url');
const PROXY_PASSWORD = randomBytes(32).toString('base64url');

const excludedTableFixtures = {
  kiloclaw_inbound_email_aliases: 'alias',
  kiloclaw_inbound_email_reserved_aliases: 'alias',
  enrichment_data: 'id',
  github_signing_key_cleanups: 'id',
};

const columnExclusionFixtures = [
  ['platform_integrations', ['id'], ['metadata']],
  ['bouncer_credit_event_outbox', ['status'], ['payload']],
  ['bouncer_usage_event_outbox', ['status'], ['payload']],
  ['organization_audit_logs', ['action'], ['actor_email', 'actor_name', 'message', 'details']],
  [
    'security_audit_log',
    ['action'],
    ['actor_email', 'actor_name', 'before_state', 'after_state', 'metadata', 'finding_snapshot'],
  ],
  ['kiloclaw_admin_audit_logs', ['action'], ['actor_email', 'actor_name', 'message', 'metadata']],
  ['admin_action_audit_logs', ['action'], ['actor_email', 'actor_name', 'message', 'metadata']],
  ['analytics_event_outbox', ['event_name', 'status'], ['distinct_id', 'properties']],
  ['spend_alert_deliveries', ['status'], ['recipients', 'payload']],
  ['maintenance_window_notifications', ['kind'], ['recipient']],
  ['kiloclaw_instances', ['instance_type'], ['admin_size_override']],
  ['contributor_champion_contributors', ['id'], ['manual_email']],
  ['contributor_champion_events', ['id'], ['github_author_email']],
  ['model_eval_ingestions', ['model'], ['promoted_by_email', 'promotion_note']],
  ['blacklisted_domains_settings', ['updated_at'], ['updated_by_email']],
  ['cloud_agent_feedback', ['model'], ['recent_messages', 'feedback_text']],
  ['app_reported_messages', ['report_type'], ['message', 'signature']],
  ['code_review_feedback_events', ['platform'], ['reply_excerpt', 'kilo_comment_excerpt']],
  [
    'code_review_memory_proposals',
    ['status'],
    ['proposed_markdown', 'evidence', 'rationale', 'change_request_url'],
  ],
  ['security_findings', ['severity', 'status'], ['analysis', 'raw_data', 'dependabot_html_url']],
  [
    'security_remediation_attempts',
    ['status'],
    [
      'claim_token',
      'callback_attempt_token_hash',
      'final_assistant_message',
      'structured_result',
      'validation_evidence',
      'risk_notes',
      'pr_url',
    ],
  ],
  ['security_remediations', ['status'], ['pr_url', 'outcome_summary']],
  ['user_feedback', ['source'], ['feedback_text', 'context_json']],
  ['user_admin_notes', ['id'], ['note_content']],
  ['agent_environment_profile_instructions', ['enabled'], ['content']],
  ['agent_environment_profile_skills', ['enabled'], ['raw_markdown', 'files', 'source_url']],
  ['agent_environment_profile_agents', ['slug'], ['config']],
  ['agent_environment_profile_kilo_commands', ['enabled'], ['template']],
  ['kilo_pass_audit_log', ['action'], ['payload_json']],
  ['kilo_pass_org_audit_records', ['action'], ['before_json', 'after_json']],
  ['organization_guardrails', ['name'], ['config']],
  ['organization_modes', ['slug'], ['config']],
  ['code_indexing_search', ['id'], ['query', 'metadata']],
  ['agent_configs', ['agent_type'], ['config']],
  ['ai_gateway_config', ['id'], ['config']],
  [
    'cli_sessions',
    ['session_id', 'title'],
    [
      'api_conversation_history_blob_url',
      'task_metadata_blob_url',
      'ui_messages_blob_url',
      'git_state_blob_url',
      'git_url',
    ],
  ],
  ['cloud_agent_worktrees', ['worktree_id'], ['git_url']],
  ['cloud_agent_pr_watches', ['pr_number'], ['repo_url']],
  ['todo_lists', ['name'], ['git_url']],
  ['todo_items', ['title'], ['notes']],
  ['cloud_agent_pending_uploads', ['status'], ['object_key']],
  ['github_branch_pull_requests', ['git_branch'], ['git_url', 'pr_url']],
  ['security_agent_commands', ['command_type'], ['result_metadata']],
  ['agent_environment_profile_commands', ['sequence'], ['command']],
  ['cloud_agent_environments', ['name'], ['gitlab_clone_url', 'commands', 'start_commands']],
  ['kiloclaw_subscription_change_log', ['action'], ['before_state', 'after_state']],
  [
    'user_notification_history',
    ['category'],
    ['payload', 'i18n_params', 'fallback_title', 'fallback_body'],
  ],
  ['container_usage_interval', ['service'], ['metadata']],
  ['operation_ledgers', ['operation_key'], ['canonical_result']],
  ['content_moderation_reports', ['surface'], ['context_json']],
] as const;

function runSetupSql(
  conn: { host: string; port: number; database: string; user: string; password: string },
  password = PROXY_PASSWORD
): string {
  const sqlFile = join(serviceRoot, 'sql/setup-internal-read-proxy.sql');
  return execFileSync(
    'psql',
    ['-X', '-v', 'ON_ERROR_STOP=1', '-v', 'owner_role=kilocode_app', '-f', sqlFile],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        PGHOST: conn.host,
        PGPORT: String(conn.port),
        PGDATABASE: conn.database,
        PGUSER: conn.user,
        PGPASSWORD: conn.password,
        KILO_INTERNAL_READ_PROXY_PASSWORD: password,
      },
    }
  );
}

async function withClient<T>(dbUrl: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function ensureNonSuperPostgres(superHref: string): Promise<void> {
  await withClient(superHref, async superAdmin => {
    const { rows } = await superAdmin.query<{ superuser: boolean; exists: boolean }>(`
      SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') AS exists,
             COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = 'postgres'), false) AS superuser
    `);
    if (rows[0]?.superuser) {
      throw new Error('Bootstrap URL must use a separate superuser so `postgres` is non-superuser');
    }
    if (!rows[0]?.exists) {
      await superAdmin.query(
        `CREATE ROLE postgres LOGIN NOSUPERUSER CREATEDB CREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${NONSUPER_POSTGRES_PASSWORD}'`
      );
    } else {
      await superAdmin.query(
        `ALTER ROLE postgres LOGIN NOSUPERUSER CREATEDB CREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${NONSUPER_POSTGRES_PASSWORD}'`
      );
    }
  });
}

describe('setup-internal-read-proxy.sql schema-sync guard', () => {
  it('excludes sensitive columns identified by name and pins known exclusions', () => {
    const schemaText = readFileSync(join(repoRoot, 'packages/db/src/schema.ts'), 'utf8');
    const sqlText = readFileSync(join(serviceRoot, 'sql/setup-internal-read-proxy.sql'), 'utf8');

    const excludedTables = new Set([...sqlText.matchAll(/\('([a-z0-9_]+)'\)/g)].map(m => m[1]));
    const excludedColumns = new Set(
      [...sqlText.matchAll(/\('([a-z0-9_]+)',\s*'([a-z0-9_]+)'\)/g)].map(m => `${m[1]}.${m[2]}`)
    );

    const reviewedNonSensitiveColumns = new Set([
      'impact_attribution_touches.utm_content',
      'contributor_champion_events.github_pr_url',
      'security_advisor_kiloclaw_coverage.summary',
    ]);
    const suspectColumn = new RegExp(
      [
        'password|pepper|secret|private_key|encrypted|access_token|refresh_token|auth_token|account_token|api_key|webhook_url|client_secret|signing_key|purchase_token|share_id|public_id|bearer|stripe_payment_method_id|stripe_customer_id|session_id_hash|opaque_cookie_value|user_profile_id|safety_identifier|signup_ip|_email$|^(?:actor_name|recipients?|distinct_id)$',
        '^(?:message|user_message|final_message|final_assistant_message|recent_messages|signature)$',
        '(?:^|_)(?:content|markdown|excerpt|template|rationale|evidence|notes?|query|commands?|fallback_title|fallback_body|feedback_text)$',
        '(?:^|_)(?:claim_token|token_hash|object_key|kms_key_arn|public_key|opaque_tracking_value)$',
        '(?:^|_)(?:linkedin|github|image|avatar|blob|git|pr|repo|clone|instance|source|change_request|html|provider_base)_url$',
        '(?:^|_)(?:payload|json|raw_data|before_state|after_state|finding_snapshot|details|metadata|settings|config|facts|summary|analysis|properties|files|canonical_result|structured_result|admin_size_override|i18n_params|outcome_summary)$',
      ].join('|'),
      'i'
    );
    // Parse each `pgTable('name', { ... })` block with real brace depth so columns declared after
    // nested option objects (e.g. `timestamp({ withTimezone: true })`) are never skipped.
    const tableHeader = /pgTable\(\s*'([^']+)'\s*,\s*\{/g;
    const unexcluded: string[] = [];
    const schemaTables = new Set<string>();
    const schemaColumns = new Set<string>();
    for (const match of schemaText.matchAll(tableHeader)) {
      const table = match[1];
      schemaTables.add(table);
      let pos = (match.index ?? 0) + match[0].length;
      let depth = 1;
      while (pos < schemaText.length && depth > 0) {
        const ch = schemaText[pos];
        if (ch === '{') depth += 1;
        else if (ch === '}') depth -= 1;
        pos += 1;
      }
      const body = schemaText.slice((match.index ?? 0) + match[0].length, pos - 1);
      let lineDepth = 0;
      for (const line of body.split('\n')) {
        if (lineDepth === 0) {
          const colMatch = /^\s+([a-zA-Z0-9_]+)\s*:/.exec(line);
          if (colMatch) {
            const col = colMatch[1];
            schemaColumns.add(`${table}.${col}`);
            if (
              !excludedTables.has(table) &&
              !excludedColumns.has(`${table}.${col}`) &&
              !reviewedNonSensitiveColumns.has(`${table}.${col}`) &&
              suspectColumn.test(col)
            ) {
              unexcluded.push(`${table}.${col}`);
            }
          }
        }
        for (const ch of line) {
          if (ch === '{') lineDepth += 1;
          else if (ch === '}') lineDepth -= 1;
        }
      }
    }
    expect(schemaColumns.has('kilocode_users.api_token_pepper')).toBe(true);
    expect(unexcluded).toEqual([]);
    for (const column of reviewedNonSensitiveColumns) {
      expect(schemaColumns.has(column), `schema.ts missing ${column}`).toBe(true);
      expect(excludedColumns.has(column), `${column} must remain readable`).toBe(false);
    }
    for (const [table, readable, denied] of columnExclusionFixtures) {
      for (const column of [...readable, ...denied]) {
        const name = `${table}.${column}`;
        expect(schemaColumns.has(name), `schema.ts missing ${name}`).toBe(true);
      }
      for (const column of denied) {
        const name = `${table}.${column}`;
        expect(excludedColumns.has(name), `${name} must stay excluded`).toBe(true);
      }
    }
    // Pin critical sensitive columns (including neutral-named ones like `organizations.settings`)
    // so deleting any of them from `kilo_irp_excluded_columns` fails CI.
    for (const pinned of [
      'kilocode_users.api_token_pepper',
      'kilocode_users.google_user_email',
      'kilocode_users.google_user_name',
      'kilocode_users.google_user_image_url',
      'kilocode_users.hosted_domain',
      'kilocode_users.normalized_email',
      'kilocode_users.email_domain',
      'kilocode_users.stripe_customer_id',
      'credit_transactions.stripe_payment_id',
      'security_analysis_queue.claim_token',
      'kilocode_users.web_session_pepper',
      'kilocode_users.app_store_account_token',
      'kilocode_users.anthropic_user_profile_id',
      'kilocode_users.openrouter_upstream_safety_identifier',
      'kilocode_users.openrouter_downstream_safety_identifier',
      'kilocode_users.vercel_downstream_safety_identifier',
      'kilocode_users.signup_ip',
      'organizations.settings',
      'organizations.anthropic_user_profile_id',
      'organizations.stripe_customer_id',
      'stripe_early_fraud_warning_cases.stripe_customer_id',
      'stripe_dispute_cases.stripe_customer_id',
      'stripe_service_fee_assessments.stripe_customer_id',
      'impact_advocate_participants.contact_email',
      'impact_advocate_registration_attempts.opaque_cookie_value',
      'impact_advocate_registration_attempts.request_payload',
      'impact_advocate_registration_attempts.response_payload',
      'impact_attribution_touches.opaque_tracking_value',
      'user_affiliate_events.payload_json',
      'impact_advocate_reward_redemptions.request_payload',
      'impact_advocate_reward_redemptions.lookup_response_payload',
      'impact_advocate_reward_redemptions.redeem_response_payload',
      'impact_conversion_reports.request_payload',
      'impact_conversion_reports.response_payload',
      'auto_top_up_configs.stripe_payment_method_id',
      'cli_sessions_v2.public_id',
      'cli_sessions_v2.briefing_excerpt',
      'anthropic_user_profile_deletions.user_profile_id',
      'security_advisor_scans.public_ip',
      'security_remediation_attempts.claim_token',
      'security_remediation_attempts.callback_attempt_token_hash',
      'security_remediation_attempts.final_assistant_message',
      'security_remediation_attempts.structured_result',
      'security_remediation_attempts.validation_evidence',
      'security_remediation_attempts.risk_notes',
      'agent_briefing_snapshots.facts',
      'agent_briefing_snapshots.summary',
      'kilocode_users.linkedin_url',
      'kilocode_users.github_url',
      'kilo_pass_audit_log.payload_json',
      'kilo_pass_org_audit_records.before_json',
      'kilo_pass_org_audit_records.after_json',
      'organization_guardrails.config',
      'organization_modes.config',
      'code_indexing_search.query',
      'code_indexing_search.metadata',
      'agent_configs.config',
      'ai_gateway_config.config',
      'model_eval_ingestions.promotion_note',
      'code_review_memory_proposals.change_request_url',
      'cli_sessions.api_conversation_history_blob_url',
      'cli_sessions.task_metadata_blob_url',
      'cli_sessions.ui_messages_blob_url',
      'cli_sessions.git_state_blob_url',
      'cli_sessions.git_url',
      'cloud_agent_worktrees.git_url',
      'cli_sessions_v2.git_url',
      'cli_sessions_v2.pr_url',
      'cli_sessions_v2.live_summary',
      'cloud_agent_pr_watches.repo_url',
      'todo_lists.git_url',
      'todo_items.notes',
      'cloud_agent_pending_uploads.object_key',
      'github_branch_pull_requests.git_url',
      'github_branch_pull_requests.pr_url',
      'security_findings.dependabot_html_url',
      'security_remediations.pr_url',
      'security_remediations.outcome_summary',
      'security_remediation_attempts.pr_url',
      'security_agent_commands.result_metadata',
      'security_audit_log.finding_snapshot',
      'agent_environment_profile_commands.command',
      'cloud_agent_environments.gitlab_clone_url',
      'cloud_agent_environments.commands',
      'cloud_agent_environments.start_commands',
      'agent_environment_profile_skills.source_url',
      'kiloclaw_subscription_change_log.before_state',
      'kiloclaw_subscription_change_log.after_state',
      'user_notification_history.payload',
      'user_notification_history.i18n_params',
      'user_notification_history.fallback_title',
      'user_notification_history.fallback_body',
      'spend_alert_deliveries.payload',
      'container_usage_interval.metadata',
      'operation_ledgers.canonical_result',
      'analytics_event_outbox.properties',
      'content_moderation_reports.context_json',
      'stripe_service_fee_assessments.metadata',
    ]) {
      expect(excludedColumns.has(pinned)).toBe(true);
    }
    // Pin customer-content, deletion-intake, and revocation-operation tables so removing any
    // from `kilo_irp_excluded_tables` fails CI (grant-by-default would expose them).
    for (const pinnedTable of [
      'web_session_revoked_sessions',
      'cloud_agent_environment_setup_runs',
      'work_grant_root_retirements',
      'kiloclaw_cli_runs',
      'cloud_agent_code_reviews',
      'slack_bot_requests',
      'bot_requests',
      'bot_request_cloud_agent_sessions',
      'user_avatars',
      'blocked_openai_identities',
      'user_deletion_requests',
      'user_deletion_steps',
      'user_deletion_audit_events',
      'user_deletion_activity',
      'internal_read_proxy_revocations',
      ...Object.keys(excludedTableFixtures),
    ]) {
      expect(schemaTables.has(pinnedTable), `schema.ts missing pinned table ${pinnedTable}`).toBe(
        true
      );
      expect(excludedTables.has(pinnedTable)).toBe(true);
    }
  });

  it('documents every column-excluded table in the security-model header', () => {
    const sqlText = readFileSync(join(serviceRoot, 'sql/setup-internal-read-proxy.sql'), 'utf8');
    const header = /the column-excluded tables \(([\s\S]*?)\), which receive explicit/.exec(
      sqlText
    );
    expect(header, 'security-model header must enumerate column-excluded tables').not.toBeNull();
    const documentedTables = new Set([...header![1].matchAll(/`([a-z0-9_]+)`/g)].map(m => m[1]));
    const insert =
      /INSERT INTO kilo_irp_excluded_columns \(relname, attname\) VALUES([\s\S]*?);/.exec(sqlText);
    expect(insert, 'kilo_irp_excluded_columns seed must exist').not.toBeNull();
    const actualTables = new Set([...insert![1].matchAll(/\('([a-z0-9_]+)',/g)].map(m => m[1]));
    expect(documentedTables).toEqual(actualTables);
  });
});

function suiteFor(label: string, superUrl: string | undefined) {
  const runner = superUrl ? describe : describe.skip;
  runner(`setup-internal-read-proxy.sql (${label})`, () => {
    it('provisions least-privilege role, blocks partitions/columns/schemas, revokes stale column grants, and fails closed on drift', async () => {
      if (!superUrl) throw new Error('missing bootstrap URL');
      const parsed = new URL(superUrl);
      const dbName = `irp_role_test_${randomBytes(4).toString('hex')}`;
      const dbUrlFor = (user: string, password: string) => {
        const u = new URL(superUrl);
        u.username = user;
        u.password = password;
        u.pathname = `/${dbName}`;
        return u.href;
      };

      await ensureNonSuperPostgres(superUrl);
      let serverVersionNum = 150000;
      await withClient(superUrl, async superAdmin => {
        const ver = await superAdmin.query<{ v: string }>(
          "SELECT current_setting('server_version_num') AS v"
        );
        serverVersionNum = Number(ver.rows[0]?.v ?? '150000');
        await superAdmin.query(`CREATE DATABASE ${dbName} OWNER postgres`);
        await superAdmin.query(`
          DO $$
          BEGIN
            IF to_regrole('kilocode_app') IS NULL THEN
              CREATE ROLE kilocode_app NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
            END IF;
          END $$;
        `);
        // Normalize postgres's membership in kilocode_app (PG16+ isolates from prior test suites
        // and sets INHERIT FALSE so the script's temporary INHERIT grant/restore path is exercised).
        if (serverVersionNum >= 160000) {
          await superAdmin.query('REVOKE kilocode_app FROM postgres');
          await superAdmin.query(
            'GRANT kilocode_app TO postgres WITH ADMIN TRUE, INHERIT FALSE, SET TRUE'
          );
        } else {
          await superAdmin.query('GRANT kilocode_app TO postgres WITH ADMIN OPTION');
        }
      });

      try {
        await withClient(dbUrlFor('postgres', NONSUPER_POSTGRES_PASSWORD), async admin => {
          await admin.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
          await admin.query('GRANT USAGE, CREATE ON SCHEMA public TO kilocode_app');
          await admin.query('CREATE SCHEMA drizzle AUTHORIZATION kilocode_app');
          await admin.query('CREATE SCHEMA custom_internal AUTHORIZATION kilocode_app');

          // Run DDL inside one explicit transaction so SET LOCAL ROLE kilocode_app actually takes
          // effect and all app relations are genuinely owned by kilocode_app.
          await admin.query('BEGIN');
          await admin.query('SET LOCAL ROLE kilocode_app');
          await admin.query('REVOKE ALL ON SCHEMA drizzle FROM PUBLIC');
          await admin.query('REVOKE ALL ON SCHEMA custom_internal FROM PUBLIC');
          await admin.query(`
            CREATE TABLE public.kilocode_users (
              id uuid PRIMARY KEY,
              google_user_email text NOT NULL,
              created_at timestamptz NOT NULL DEFAULT now(),
              api_token_pepper text NOT NULL,
              web_session_pepper text NOT NULL,
              app_store_account_token text,
              anthropic_user_profile_id text,
              signup_ip text,
              linkedin_url text,
              github_url text
            );
            CREATE TABLE public.security_analysis_queue (id uuid PRIMARY KEY, claim_token text);
            CREATE TABLE public.cloud_agent_code_reviews (id uuid PRIMARY KEY, pr_title text);
            CREATE TABLE public.blocked_openai_identities (
              provider_account_hmac text PRIMARY KEY,
              reservation_id uuid NOT NULL UNIQUE,
              created_at timestamptz NOT NULL DEFAULT now()
            );
            CREATE TABLE public.user_avatars (
              id uuid PRIMARY KEY,
              user_id text NOT NULL,
              data_base64 text NOT NULL
            );
            CREATE TABLE public.organizations (
              id uuid PRIMARY KEY,
              name text NOT NULL,
              plan text,
              anthropic_user_profile_id text,
              settings jsonb NOT NULL DEFAULT '{}'::jsonb,
              stripe_customer_id text
            );
            CREATE TABLE public.web_session_revoked_sessions (
              session_id_hash text PRIMARY KEY,
              kilo_user_id text NOT NULL,
              expires_at timestamptz NOT NULL DEFAULT now()
            );
            CREATE TABLE public.stripe_early_fraud_warning_cases (
              id uuid PRIMARY KEY,
              amount_minor_units int,
              stripe_customer_id text
            );
            CREATE TABLE public.stripe_dispute_cases (
              id uuid PRIMARY KEY,
              amount_minor_units int,
              stripe_customer_id text
            );
            CREATE TABLE public.stripe_service_fee_assessments (
              assessment_key text PRIMARY KEY,
              currency text,
              stripe_customer_id text,
              metadata jsonb
            );
            CREATE TABLE public.impact_advocate_participants (
              id uuid PRIMARY KEY,
              advocate_id text,
              contact_email text
            );
            CREATE TABLE public.impact_advocate_registration_attempts (
              id uuid PRIMARY KEY,
              delivery_state text,
              opaque_cookie_value text,
              request_payload jsonb,
              response_payload jsonb
            );
            CREATE TABLE public.impact_attribution_touches (
              id uuid PRIMARY KEY,
              touch_type text,
              opaque_tracking_value text
            );
            CREATE TABLE public.user_affiliate_events (
              id uuid PRIMARY KEY,
              event_type text,
              payload_json jsonb
            );
            CREATE TABLE public.impact_advocate_reward_redemptions (
              id uuid PRIMARY KEY,
              state text,
              request_payload jsonb,
              lookup_response_payload jsonb,
              redeem_response_payload jsonb
            );
            CREATE TABLE public.impact_conversion_reports (
              id uuid PRIMARY KEY,
              state text,
              request_payload jsonb,
              response_payload jsonb
            );
            CREATE TABLE public.auto_top_up_configs (
              id uuid PRIMARY KEY,
              enabled boolean NOT NULL,
              stripe_payment_method_id text NOT NULL
            );
            CREATE TABLE public.cli_sessions_v2 (
              session_id text PRIMARY KEY,
              title text NOT NULL,
              public_id uuid,
              briefing_excerpt jsonb,
              git_url text,
              pr_url text,
              live_summary text
            );
            CREATE TABLE public.usage_daily (
              id serial PRIMARY KEY,
              request_count int NOT NULL
            );
            CREATE TABLE public.web_browser_authorities (
              id uuid PRIMARY KEY,
              secret text NOT NULL
            );
            CREATE TABLE public.shared_cloud_agent_sessions (
              public_id uuid PRIMARY KEY,
              session_id uuid NOT NULL
            );
            CREATE TABLE public.shared_cli_sessions (
              share_id text PRIMARY KEY,
              session_id uuid NOT NULL
            );
            CREATE TABLE public.http_ip (
              id serial PRIMARY KEY,
              ip text NOT NULL
            );
            CREATE TABLE public.anonymous_safety_identifiers (
              http_ip_id integer PRIMARY KEY,
              openrouter_upstream_safety_identifier text NOT NULL
            );
            CREATE TABLE public.ja4_digest (
              id serial PRIMARY KEY,
              digest text NOT NULL
            );
            CREATE TABLE public.byok_api_keys (
              id uuid PRIMARY KEY,
              encrypted_key text NOT NULL
            );
            CREATE TABLE public.webhook_events_v2 (
              id uuid NOT NULL,
              created_at date NOT NULL,
              payload jsonb NOT NULL,
              PRIMARY KEY (id, created_at)
            ) PARTITION BY RANGE (created_at);
            CREATE TABLE public.webhook_events_v2_2026_12_10 PARTITION OF public.webhook_events_v2
              FOR VALUES FROM ('2026-12-10') TO ('2026-12-11');
            CREATE VIEW public.microdollar_usage_view AS SELECT id, request_count FROM public.usage_daily;
            CREATE FUNCTION public.secret_definer_fn() RETURNS text
              LANGUAGE sql SECURITY DEFINER AS 'SELECT ''secret''';
            REVOKE EXECUTE ON FUNCTION public.secret_definer_fn() FROM PUBLIC;
            INSERT INTO public.kilocode_users VALUES (
              '11111111-1111-4111-8111-111111111111',
              'dev@example.com',
              now(),
              'pepper-secret',
              'session-pepper',
              'apple-secret',
              'uprof_secret',
              '203.0.113.10',
              'https://www.linkedin.com/in/example',
              'https://github.com/example'
            );
            INSERT INTO public.organizations VALUES (
              '22222222-2222-4222-8222-222222222222',
              'Acme',
              'teams',
              'uprof_org_secret',
              '{"sso_secret":"hidden"}'::jsonb,
              'cus_org_secret'
            );
            INSERT INTO public.web_session_revoked_sessions VALUES (
              'revoked-session-hash-secret',
              '11111111-1111-4111-8111-111111111111',
              now()
            );
            INSERT INTO public.stripe_early_fraud_warning_cases VALUES (
              '33333333-3333-4333-8333-333333333333', 100, 'cus_early_secret'
            );
            INSERT INTO public.stripe_dispute_cases VALUES (
              '33333333-3333-4333-8333-333333333334', 200, 'cus_dispute_secret'
            );
            INSERT INTO public.stripe_service_fee_assessments VALUES (
              'assessment-1', 'usd', 'cus_fee_secret', '{"note":"fixture"}'::jsonb
            );
            INSERT INTO public.impact_advocate_participants VALUES (
              '44444444-4444-4444-8444-444444444441', 'advocate-1', 'contact@example.com'
            );
            INSERT INTO public.impact_advocate_registration_attempts VALUES (
              '44444444-4444-4444-8444-444444444442',
              'queued',
              'cookie-secret',
              '{"req":"secret"}'::jsonb,
              '{"res":"secret"}'::jsonb
            );
            INSERT INTO public.impact_attribution_touches VALUES (
              '44444444-4444-4444-8444-444444444443', 'click', 'tracking-secret'
            );
            INSERT INTO public.user_affiliate_events VALUES (
              '44444444-4444-4444-8444-444444444444',
              'conversion',
              '{"secret":"payload"}'::jsonb
            );
            INSERT INTO public.impact_advocate_reward_redemptions VALUES (
              '44444444-4444-4444-8444-444444444445',
              'queued',
              '{"req":"secret"}'::jsonb,
              '{"lookup":"secret"}'::jsonb,
              '{"redeem":"secret"}'::jsonb
            );
            INSERT INTO public.impact_conversion_reports VALUES (
              '44444444-4444-4444-8444-444444444446',
              'queued',
              '{"req":"secret"}'::jsonb,
              '{"res":"secret"}'::jsonb
            );
            INSERT INTO public.auto_top_up_configs VALUES (
              '44444444-4444-4444-8444-444444444444',
              true,
              'pm_secret_123'
            );
            INSERT INTO public.cli_sessions_v2 VALUES (
              '55555555-5555-4555-8555-555555555555',
              'debug session',
              '66666666-6666-4666-8666-666666666666',
              '{"text":"private transcript excerpt"}'::jsonb,
              'https://example.com/repo.git',
              'https://example.com/pr/1',
              'internal summary'
            );
            INSERT INTO public.usage_daily (request_count) VALUES (42);
            INSERT INTO public.webhook_events_v2 VALUES (
              '77777777-7777-4777-8777-777777777777',
              '2026-12-10',
              '{"secret":"webhook-payload"}'::jsonb
            );
          `);
          // ACLs depend on the exact table and column names, not the column types.
          for (const [table, column] of Object.entries(excludedTableFixtures)) {
            await admin.query(`CREATE TABLE public.${table} (${column} text)`);
          }
          for (const [table, readable, denied] of columnExclusionFixtures) {
            const columns = [...readable, ...denied].map(column => `${column} text`);
            await admin.query(`CREATE TABLE public.${table} (${columns.join(', ')})`);
          }
          await admin.query('COMMIT');

          // Confirm fixture ownership really belongs to kilocode_app (not postgres).
          const owners = await admin.query<{ owner: string }>(
            "SELECT relowner::regrole::text AS owner FROM pg_class WHERE oid = 'public.kilocode_users'::regclass"
          );
          expect(owners.rows[0]?.owner).toBe('kilocode_app');
        });

        const conn = {
          host: parsed.hostname,
          port: Number(parsed.port || '5432'),
          database: dbName,
          user: 'postgres',
          password: NONSUPER_POSTGRES_PASSWORD,
        };

        runSetupSql(conn);

        // Model the previous deployment's table-wide grants. The rerun must strip them.
        const staleTableGrants = [
          ...Object.keys(excludedTableFixtures),
          ...columnExclusionFixtures.map(([table]) => table),
        ].map(table => `public.${table}`);
        await withClient(dbUrlFor('postgres', NONSUPER_POSTGRES_PASSWORD), async admin => {
          await admin.query(`
            BEGIN;
            SET LOCAL ROLE kilocode_app;
            GRANT SELECT ON TABLE ${staleTableGrants.join(', ')} TO kilocode_internal_read_proxy;
            COMMIT;
          `);
        });
        runSetupSql(conn);

        if (serverVersionNum >= 160000) {
          await withClient(dbUrlFor('postgres', NONSUPER_POSTGRES_PASSWORD), async admin => {
            const hasUsage = await admin.query<{ u: boolean }>(
              "SELECT pg_has_role('postgres', 'kilocode_app', 'USAGE') AS u"
            );
            expect(hasUsage.rows[0]?.u).toBe(false);
          });
        }

        await withClient(dbUrlFor('kilocode_internal_read_proxy', PROXY_PASSWORD), async proxy => {
          // Allowed reads succeed.
          const usage = await proxy.query('SELECT request_count FROM public.usage_daily');
          expect(usage.rows).toEqual([{ request_count: 42 }]);

          const user = await proxy.query('SELECT id FROM public.kilocode_users');
          expect(user.rows).toEqual([{ id: '11111111-1111-4111-8111-111111111111' }]);

          const org = await proxy.query('SELECT id, name, plan FROM public.organizations');
          expect(org.rows[0]?.name).toBe('Acme');

          const topup = await proxy.query('SELECT id, enabled FROM public.auto_top_up_configs');
          expect(topup.rows[0]?.enabled).toBe(true);

          const cli = await proxy.query('SELECT session_id, title FROM public.cli_sessions_v2');
          expect(cli.rows[0]?.title).toBe('debug session');

          // Non-sensitive columns of the newly column-excluded tables remain readable.
          for (const q of [
            'SELECT amount_minor_units FROM public.stripe_early_fraud_warning_cases',
            'SELECT amount_minor_units FROM public.stripe_dispute_cases',
            'SELECT currency FROM public.stripe_service_fee_assessments',
            'SELECT advocate_id FROM public.impact_advocate_participants',
            'SELECT delivery_state FROM public.impact_advocate_registration_attempts',
            'SELECT touch_type FROM public.impact_attribution_touches',
            'SELECT event_type FROM public.user_affiliate_events',
            'SELECT state FROM public.impact_advocate_reward_redemptions',
            'SELECT state FROM public.impact_conversion_reports',
          ]) {
            await proxy.query(q);
          }

          for (const [table, readable, denied] of columnExclusionFixtures) {
            await proxy.query(`SELECT ${readable.join(', ')} FROM public.${table}`);
            for (const column of denied) {
              await expect(
                proxy.query(`SELECT ${column} FROM public.${table}`),
                `${table}.${column}`
              ).rejects.toMatchObject({ code: '42501' });
            }
          }

          // Excluded columns are denied.
          for (const q of [
            'SELECT api_token_pepper FROM public.kilocode_users',
            'SELECT google_user_email FROM public.kilocode_users',
            'SELECT claim_token FROM public.security_analysis_queue',
            'SELECT web_session_pepper FROM public.kilocode_users',
            'SELECT anthropic_user_profile_id FROM public.kilocode_users',
            'SELECT signup_ip FROM public.kilocode_users',
            'SELECT settings FROM public.organizations',
            'SELECT anthropic_user_profile_id FROM public.organizations',
            'SELECT stripe_payment_method_id FROM public.auto_top_up_configs',
            'SELECT public_id FROM public.cli_sessions_v2',
            'SELECT briefing_excerpt FROM public.cli_sessions_v2',
            'SELECT git_url FROM public.cli_sessions_v2',
            'SELECT pr_url FROM public.cli_sessions_v2',
            'SELECT live_summary FROM public.cli_sessions_v2',
            'SELECT linkedin_url FROM public.kilocode_users',
            'SELECT github_url FROM public.kilocode_users',
            'SELECT metadata FROM public.stripe_service_fee_assessments',
            'SELECT stripe_customer_id FROM public.organizations',
            'SELECT stripe_customer_id FROM public.stripe_early_fraud_warning_cases',
            'SELECT stripe_customer_id FROM public.stripe_dispute_cases',
            'SELECT stripe_customer_id FROM public.stripe_service_fee_assessments',
            'SELECT contact_email FROM public.impact_advocate_participants',
            'SELECT opaque_cookie_value FROM public.impact_advocate_registration_attempts',
            'SELECT request_payload FROM public.impact_advocate_registration_attempts',
            'SELECT response_payload FROM public.impact_advocate_registration_attempts',
            'SELECT opaque_tracking_value FROM public.impact_attribution_touches',
            'SELECT payload_json FROM public.user_affiliate_events',
            'SELECT request_payload FROM public.impact_advocate_reward_redemptions',
            'SELECT lookup_response_payload FROM public.impact_advocate_reward_redemptions',
            'SELECT redeem_response_payload FROM public.impact_advocate_reward_redemptions',
            'SELECT request_payload FROM public.impact_conversion_reports',
            'SELECT response_payload FROM public.impact_conversion_reports',
          ]) {
            await expect(proxy.query(q)).rejects.toThrow(/permission denied/);
          }

          // Excluded tables AND child partitions of excluded partitioned tables are denied.
          for (const tbl of [
            'web_session_revoked_sessions',
            'web_browser_authorities',
            'cloud_agent_code_reviews',
            'user_avatars',
            'blocked_openai_identities',
            'shared_cloud_agent_sessions',
            'shared_cli_sessions',
            'http_ip',
            'anonymous_safety_identifiers',
            'ja4_digest',
            'byok_api_keys',
            'webhook_events_v2',
            'webhook_events_v2_2026_12_10',
            'microdollar_usage_view',
            ...Object.keys(excludedTableFixtures),
          ]) {
            await expect(proxy.query(`SELECT * FROM public.${tbl}`)).rejects.toThrow(
              /permission denied/
            );
          }

          // Writes remain denied even if the session disables default_transaction_read_only.
          await proxy.query('SET default_transaction_read_only = off');
          await expect(
            proxy.query('INSERT INTO public.usage_daily (request_count) VALUES (99)')
          ).rejects.toThrow(/permission denied/);
          await expect(proxy.query('SELECT public.secret_definer_fn()')).rejects.toThrow(
            /permission denied/
          );
        });

        // Clean-slate column revoke test: simulate a stale column grant on a newly excluded column
        // and prove re-running revokes it cleanly without failing.
        await withClient(dbUrlFor('postgres', NONSUPER_POSTGRES_PASSWORD), async admin => {
          await admin.query('BEGIN');
          await admin.query('SET LOCAL ROLE kilocode_app');
          await admin.query(
            'GRANT SELECT (api_token_pepper) ON TABLE public.kilocode_users TO kilocode_internal_read_proxy'
          );
          await admin.query('COMMIT');
        });
        runSetupSql(conn);

        // Fail-closed drift check 1: PUBLIC grant on an excluded child partition fails setup.
        await withClient(dbUrlFor('postgres', NONSUPER_POSTGRES_PASSWORD), async admin => {
          await admin.query('BEGIN');
          await admin.query('SET LOCAL ROLE kilocode_app');
          await admin.query('GRANT SELECT ON TABLE public.webhook_events_v2_2026_12_10 TO PUBLIC');
          await admin.query('COMMIT');
        });
        expect(() => runSetupSql(conn)).toThrow();
        await withClient(dbUrlFor('postgres', NONSUPER_POSTGRES_PASSWORD), async admin => {
          await admin.query('BEGIN');
          await admin.query('SET LOCAL ROLE kilocode_app');
          await admin.query(
            'REVOKE SELECT ON TABLE public.webhook_events_v2_2026_12_10 FROM PUBLIC'
          );
          await admin.query('COMMIT');
        });

        // Fail-closed drift check 2: non-public custom schema USAGE grant fails setup.
        await withClient(dbUrlFor('postgres', NONSUPER_POSTGRES_PASSWORD), async admin => {
          await admin.query('BEGIN');
          await admin.query('SET LOCAL ROLE kilocode_app');
          await admin.query('GRANT USAGE ON SCHEMA custom_internal TO PUBLIC');
          await admin.query('COMMIT');
        });
        expect(() => runSetupSql(conn)).toThrow();
        await withClient(dbUrlFor('postgres', NONSUPER_POSTGRES_PASSWORD), async admin => {
          await admin.query('BEGIN');
          await admin.query('SET LOCAL ROLE kilocode_app');
          await admin.query('REVOKE USAGE ON SCHEMA custom_internal FROM PUBLIC');
          await admin.query('COMMIT');
        });
        // Fail-closed drift check 3: PUBLIC grant on an ordinary excluded table fails setup.
        await withClient(dbUrlFor('postgres', NONSUPER_POSTGRES_PASSWORD), async admin => {
          await admin.query('BEGIN');
          await admin.query('SET LOCAL ROLE kilocode_app');
          await admin.query('GRANT SELECT ON TABLE public.byok_api_keys TO PUBLIC');
          await admin.query('COMMIT');
        });
        expect(() => runSetupSql(conn)).toThrow();
        await withClient(dbUrlFor('postgres', NONSUPER_POSTGRES_PASSWORD), async admin => {
          await admin.query('BEGIN');
          await admin.query('SET LOCAL ROLE kilocode_app');
          await admin.query('REVOKE SELECT ON TABLE public.byok_api_keys FROM PUBLIC');
          await admin.query('COMMIT');
        });

        // Fail-closed drift check 4: PUBLIC grant on an excluded column fails setup.
        await withClient(dbUrlFor('postgres', NONSUPER_POSTGRES_PASSWORD), async admin => {
          await admin.query('BEGIN');
          await admin.query('SET LOCAL ROLE kilocode_app');
          await admin.query(
            'GRANT SELECT (api_token_pepper) ON TABLE public.kilocode_users TO PUBLIC'
          );
          await admin.query('COMMIT');
        });
        expect(() => runSetupSql(conn)).toThrow();
        await withClient(dbUrlFor('postgres', NONSUPER_POSTGRES_PASSWORD), async admin => {
          await admin.query('BEGIN');
          await admin.query('SET LOCAL ROLE kilocode_app');
          await admin.query(
            'REVOKE SELECT (api_token_pepper) ON TABLE public.kilocode_users FROM PUBLIC'
          );
          await admin.query('COMMIT');
        });
        // Fail-closed drift check 5: column-level PUBLIC grant on an excluded table fails setup.
        await withClient(dbUrlFor('postgres', NONSUPER_POSTGRES_PASSWORD), async admin => {
          await admin.query('BEGIN');
          await admin.query('SET LOCAL ROLE kilocode_app');
          await admin.query('GRANT SELECT (id) ON TABLE public.byok_api_keys TO PUBLIC');
          await admin.query('COMMIT');
        });
        expect(() => runSetupSql(conn)).toThrow();
        await withClient(dbUrlFor('postgres', NONSUPER_POSTGRES_PASSWORD), async admin => {
          await admin.query('BEGIN');
          await admin.query('SET LOCAL ROLE kilocode_app');
          await admin.query('REVOKE SELECT (id) ON TABLE public.byok_api_keys FROM PUBLIC');
          await admin.query('COMMIT');
        });

        // Clean-slate check 6: direct TEMP grant on database (`aclexplode` reports 'TEMPORARY')
        // is stripped by re-running setup.
        await withClient(superUrl, async superAdmin => {
          await superAdmin.query(
            `GRANT TEMP ON DATABASE ${dbName} TO kilocode_internal_read_proxy`
          );
          const before = await superAdmin.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM pg_database d
             CROSS JOIN LATERAL aclexplode(d.datacl) acl
             WHERE d.datname = $1
               AND acl.grantee = 'kilocode_internal_read_proxy'::regrole
               AND acl.privilege_type = 'TEMPORARY'`,
            [dbName]
          );
          expect(before.rows[0]?.cnt).toBe('1');
        });
        runSetupSql(conn);
        await withClient(superUrl, async superAdmin => {
          const after = await superAdmin.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM pg_database d
             CROSS JOIN LATERAL aclexplode(d.datacl) acl
             WHERE d.datname = $1
               AND acl.grantee = 'kilocode_internal_read_proxy'::regrole
               AND acl.privilege_type = 'TEMPORARY'`,
            [dbName]
          );
          expect(after.rows[0]?.cnt).toBe('0');
        });
        // Fail-closed check 7: exact `pgsodium` signature pin allows `get_key_by_name(text)` but
        // fails closed on a same-name overload `get_key_by_name(text, text)`.
        const superDbUrl = dbUrlFor(parsed.username, parsed.password);
        await withClient(superDbUrl, async superAdmin => {
          await superAdmin.query('CREATE SCHEMA IF NOT EXISTS pgsodium');
          await superAdmin.query('GRANT USAGE ON SCHEMA pgsodium TO PUBLIC');
          await superAdmin.query(
            'CREATE FUNCTION pgsodium.get_key_by_name(text) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT $1 $$'
          );
        });
        runSetupSql(conn);
        await withClient(superDbUrl, async superAdmin => {
          await superAdmin.query(
            'CREATE FUNCTION pgsodium.get_key_by_name(text, text) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT $1 || $2 $$'
          );
        });
        expect(() => runSetupSql(conn)).toThrow();
        await withClient(superDbUrl, async superAdmin => {
          await superAdmin.query('DROP FUNCTION pgsodium.get_key_by_name(text, text)');
        });
        // Fail-closed check 8: a write-capable `pgsodium` helper is not exempt merely because
        // the session is read-only — `default_transaction_read_only` is USERSET and can be
        // overridden on the primary database, so PUBLIC-callable `update_mask` must fail setup.
        await withClient(superDbUrl, async superAdmin => {
          await superAdmin.query(
            'CREATE FUNCTION pgsodium.update_mask(oid, boolean) RETURNS boolean LANGUAGE sql SECURITY DEFINER AS $$ SELECT true $$'
          );
        });
        expect(() => runSetupSql(conn)).toThrow();
        await withClient(superDbUrl, async superAdmin => {
          await superAdmin.query('DROP FUNCTION pgsodium.update_mask(oid, boolean)');
          await superAdmin.query('DROP FUNCTION pgsodium.get_key_by_name(text)');
          await superAdmin.query('DROP SCHEMA pgsodium');
        });
      } finally {
        await withClient(superUrl, async superAdmin => {
          await superAdmin.query(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
            [dbName]
          );
          await superAdmin.query(`DROP DATABASE IF EXISTS ${dbName}`);
          await superAdmin.query('DROP ROLE IF EXISTS kilocode_internal_read_proxy');
        });
      }
    }, 60_000);
  });
}

suiteFor('PG15', PG15_SUPER_URL);
suiteFor('PG17', PG17_SUPER_URL);
