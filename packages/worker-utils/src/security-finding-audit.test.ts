import { describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  SecurityAuditLogAction,
  SecurityAuditLogActorType,
  SecurityFindingAuditSourceContext,
} from '@kilocode/db/schema-types';
import {
  SECURITY_FINDING_AUDIT_SCHEMA_VERSION,
  SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
  SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN,
  SECURITY_FINDING_SUPERSEDED_REASON_PREFIX,
  buildSecurityFindingAuditHumanActor,
  buildSecurityFindingAuditLogValues,
  buildSecurityFindingAuditSnapshot,
  SECURITY_FINDING_AUDIT_OWNER_REQUIRED_MESSAGE,
  deriveSecurityFindingAuditEventKey,
  insertSecurityFindingAuditEvent,
  insertSecurityFindingAuditEvents,
  securityFindingAuditOwnerKeyPart,
  toSecurityFindingAuditOwner,
  type NewSecurityFindingAuditLogValues,
  type SecurityFindingAuditBatchWriterDb,
  type SecurityFindingAuditEventFinding,
  type SecurityFindingAuditWriterDb,
} from './security-finding-audit';

const finding = {
  id: '11111111-1111-4111-8111-111111111111',
  owned_by_user_id: 'user_123',
  owned_by_organization_id: null,
  source: 'dependabot',
  source_id: '42',
  repo_full_name: 'kilo/example',
  title: 'lodash vulnerable to prototype pollution',
  severity: 'high',
  status: 'open',
  package_name: 'lodash',
  package_ecosystem: 'npm',
  manifest_path: 'package.json',
  patched_version: '4.17.21',
  ghsa_id: 'GHSA-xxxx-yyyy-zzzz',
  cve_id: 'CVE-2026-1234',
  cwe_ids: ['CWE-1321'],
  cvss_score: '7.5',
  dependabot_html_url: 'https://github.com/kilo/example/security/dependabot/42',
  first_detected_at: '2026-06-01 12:30:00.000+00',
  fixed_at: null,
  sla_due_at: '2026-06-08 12:30:00.000+00',
  session_id: 'ses_123',
} satisfies SecurityFindingAuditEventFinding;

const baseInput = {
  owner: { type: 'user' as const, userId: 'user_123' },
  finding,
  actor: buildSecurityFindingAuditHumanActor({
    id: 'user_123',
    email: 'owner@example.com',
    name: 'Owner User',
    isAdmin: false,
  }),
  action: SecurityAuditLogAction.FindingCreated,
  occurredAt: '2026-06-12T10:00:00.000Z',
  eventKey: deriveSecurityFindingAuditEventKey([
    'user',
    'user_123',
    finding.id,
    SecurityAuditLogAction.FindingCreated,
    'source:42',
  ]),
  sourceContext: SecurityFindingAuditSourceContext.SecuritySync,
  metadata: { source: 'dependabot', alert_number: 42 },
};

describe('security finding audit contract', () => {
  it('binds the superseded marker in SQL instead of interpolating a raw literal', () => {
    const rendered = new PgDialect().sqlToQuery(
      sql`ignored_reason LIKE ${SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN} OR ignored_reason = ${SECURITY_FINDING_SUPERSEDED_REASON_PREFIX}::text || canonical_id`
    );

    expect(rendered.sql).toBe(
      'ignored_reason LIKE $1 OR ignored_reason = $2::text || canonical_id'
    );
    expect(rendered.params).toEqual(['superseded:%', 'superseded:']);
  });

  it('builds compact snapshots with normalized timestamps only', () => {
    const snapshot = buildSecurityFindingAuditSnapshot(finding);

    expect(snapshot).toMatchObject({
      finding_id: finding.id,
      source: 'dependabot',
      source_id: '42',
      repo_full_name: 'kilo/example',
      title: finding.title,
      severity: 'high',
      status: 'open',
      first_detected_at: '2026-06-01T12:30:00.000Z',
      sla_due_at: '2026-06-08T12:30:00.000Z',
    });
    expect(snapshot.fixed_at).toBeNull();
  });

  it('builds insert values with owner, finding, event, and snapshot fields', () => {
    const values = buildSecurityFindingAuditLogValues(baseInput);

    expect(values).toMatchObject({
      owned_by_user_id: 'user_123',
      owned_by_organization_id: null,
      actor_id: 'user_123',
      actor_email: 'owner@example.com',
      actor_name: 'Owner User',
      actor_type: SecurityAuditLogActorType.CustomerUser,
      action: SecurityAuditLogAction.FindingCreated,
      resource_type: 'security_finding',
      resource_id: finding.id,
      finding_id: finding.id,
      occurred_at: '2026-06-12T10:00:00.000Z',
      event_key: baseInput.eventKey,
      schema_version: SECURITY_FINDING_AUDIT_SCHEMA_VERSION,
      source_context: SecurityFindingAuditSourceContext.SecuritySync,
    });
  });

  it('persists authoritative admin and system actor classifications', () => {
    const adminValues = buildSecurityFindingAuditLogValues({
      ...baseInput,
      actor: buildSecurityFindingAuditHumanActor({
        id: 'admin_123',
        email: 'operator@example.com',
        name: 'Operator',
        isAdmin: true,
      }),
    });
    expect(adminValues).toMatchObject({
      actor_id: 'admin_123',
      actor_email: 'operator@example.com',
      actor_name: 'Operator',
      actor_type: SecurityAuditLogActorType.KiloAdmin,
    });

    const systemValues = buildSecurityFindingAuditLogValues({
      ...baseInput,
      actor: SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
    });
    expect(systemValues).toMatchObject({
      actor_id: null,
      actor_email: null,
      actor_name: null,
      actor_type: SecurityAuditLogActorType.System,
    });
  });

  it('requires a typed actor with stable identity for human events', () => {
    expect(() =>
      buildSecurityFindingAuditLogValues({
        ...baseInput,
        actor: undefined,
      } as never)
    ).toThrow();
    expect(() =>
      buildSecurityFindingAuditLogValues({
        ...baseInput,
        actor: {
          type: SecurityAuditLogActorType.CustomerUser,
          id: '',
          email: null,
          name: null,
        },
      })
    ).toThrow();
    expect(() =>
      buildSecurityFindingAuditLogValues({
        ...baseInput,
        actor: {
          type: SecurityAuditLogActorType.System,
          id: 'unexpected-human-id',
        },
      } as never)
    ).toThrow();
  });

  it('rejects owner mismatch before insert', () => {
    expect(() =>
      buildSecurityFindingAuditLogValues({
        ...baseInput,
        owner: { type: 'user', userId: 'other_user' },
      })
    ).toThrow('owner does not match');
  });

  it('rejects snapshot finding mismatch', () => {
    expect(() =>
      buildSecurityFindingAuditLogValues({
        ...baseInput,
        snapshot: {
          ...buildSecurityFindingAuditSnapshot(finding),
          finding_id: '22222222-2222-4222-8222-222222222222',
        },
      })
    ).toThrow('snapshot finding_id must match');
  });

  it('rejects non-reportable actions', () => {
    expect(() =>
      buildSecurityFindingAuditLogValues({
        ...baseInput,
        action: SecurityAuditLogAction.FindingAnalysisStarted,
      })
    ).toThrow('Action is not reportable');
  });

  it('rejects identity and sensitive values in JSON payloads', () => {
    expect(() =>
      buildSecurityFindingAuditLogValues({
        ...baseInput,
        metadata: { actor_email: 'owner@example.com' },
      })
    ).toThrow('Audit JSON field is not allowed');

    expect(() =>
      buildSecurityFindingAuditLogValues({
        ...baseInput,
        metadata: { rationale: 'contact owner@example.com' },
      })
    ).toThrow('appears to contain an email');
  });

  it('rejects camelCase, snake_case, and kebab-case sensitive keys', () => {
    const disallowedKeys = [
      'accessToken',
      'access_token',
      'access-token',
      'X-Access-Token',
      'authorizationHeader',
      'authorization_header',
      'clientSecret',
      'client_secret',
      'userPassword',
      'user_password',
      'userEmail',
      'user_email',
      'authHeader',
      'auth_header',
      'providerResponse',
      'provider_response',
      'rawMarkdown',
      'raw_markdown',
      'rawmarkdown',
      'rawError',
      'raw_error',
      'actorEmail',
      'transcriptText',
      'cookieJar',
      'credentialId',
      'APIToken',
      'IDToken',
      'ssoToken',
      'accessToken2',
      'Cookie2Jar',
      'apiKey',
      'api_key',
      'api-key',
      'X-Api-Key',
      'API_KEY',
      'apikey',
      'apiKeys',
      'privateKey',
      'private_key',
      'private-key',
      'privatekey',
      'privateKeys',
      'accessKey',
      'access_key',
      'accessKeys',
      'signingKey',
      'signing_key',
      'encryptionKey',
      'encryption_key',
      'userPassphrase',
      'passphrase',
      'githubPat',
      'github_pat',
      'patToken',
      'pat',
      'key',
      'keys',
      'key_key',
      'Key',
      'key2',
      'keys_2',
      'keys-3',
      'Key1',
      'keys3',
      'KEY_2',
      'keys123',
      'api2Key',
      'API2_KEY',
      'api_2_key',
      'access2Key',
      'access_2_key',
      'private2Key',
      'private_2_key',
      'signing2Key',
      'encryption2Key',
      'client2Secret',
    ];

    for (const key of disallowedKeys) {
      expect(() =>
        buildSecurityFindingAuditLogValues({ ...baseInput, metadata: { [key]: 1 } })
      ).toThrow(/Audit JSON field is not allowed/);
      expect(() =>
        buildSecurityFindingAuditLogValues({ ...baseInput, afterState: { [key]: 1 } })
      ).toThrow(/Audit JSON field is not allowed/);
    }

    expect(() =>
      buildSecurityFindingAuditLogValues({
        ...baseInput,
        metadata: { accessToken: 'Bearer abc123' },
      })
    ).toThrow(/Audit JSON field is not allowed: accessToken/);
  });

  it('allows keys where a denied word is only part of another word', () => {
    const allowedKeys = [
      'tokenizer',
      'emailish',
      'secretary',
      'authorizedBy',
      'prompting',
      'actorish',
      'assistants',
      'cookies',
      'credentialed',
    ];

    for (const key of allowedKeys) {
      expect(
        buildSecurityFindingAuditLogValues({ ...baseInput, metadata: { [key]: 'value' } })
      ).toBeDefined();
    }

    expect(() =>
      buildSecurityFindingAuditLogValues({ ...baseInput, metadata: { tokenCount: 3 } })
    ).toThrow(/Audit JSON field is not allowed/);

    expect(() =>
      buildSecurityFindingAuditLogValues({ ...baseInput, metadata: { access2Token: 'abc' } })
    ).toThrow(/Audit JSON field is not allowed/);
  });

  it('accepts qualified compound field names', () => {
    const allowedKeys = [
      'findingKey',
      'dedupeKey',
      'keyId',
      'keyCount',
      'keyName',
      'keyPath',
      'publicKey',
      'keyboard',
      'monkey',
      'patch',
      'patchVersion',
      'pattern',
      'keystore',
      'compat',
      'key2Id',
      'key2Name',
      'keys2Count',
      'publicKey2',
    ];

    for (const key of allowedKeys) {
      expect(
        buildSecurityFindingAuditLogValues({ ...baseInput, metadata: { [key]: 'value' } })
      ).toBeDefined();
    }

    expect(() =>
      buildSecurityFindingAuditLogValues({ ...baseInput, metadata: { nested: { key: 'value' } } })
    ).toThrow(/Audit JSON field is not allowed/);
  });

  it('uses deterministic escaped event keys', () => {
    expect(deriveSecurityFindingAuditEventKey(['owner:user_123', 'finding/42'])).toBe(
      'security_finding_audit:v1:owner%3Auser_123:finding%2F42'
    );
  });

  it('inserts idempotently through caller-provided db or transaction', async () => {
    const insertedValues: NewSecurityFindingAuditLogValues[] = [];
    const db: SecurityFindingAuditWriterDb = {
      insert: () => ({
        values: values => ({
          onConflictDoNothing: () => ({
            returning: async () => {
              insertedValues.push(values);
              return [{ id: 'audit_1' }];
            },
          }),
        }),
      }),
    };

    const result = await insertSecurityFindingAuditEvent(db, baseInput);

    expect(result).toEqual({ inserted: true, id: 'audit_1' });
    expect(insertedValues[0]?.event_key).toBe(baseInput.eventKey);
  });

  it('writes every batched event in one statement with the single-event payloads', async () => {
    const batches: NewSecurityFindingAuditLogValues[][] = [];
    const db: SecurityFindingAuditBatchWriterDb = {
      insert: () => ({
        values: values => ({
          onConflictDoNothing: () => ({
            returning: async () => {
              batches.push(values);
              return values.map((_, index) => ({ id: `audit_${index}` }));
            },
          }),
        }),
      }),
    };

    const secondFinding = {
      ...finding,
      id: '22222222-2222-4222-8222-222222222222',
      source_id: '43',
    } satisfies SecurityFindingAuditEventFinding;
    const secondInput = {
      ...baseInput,
      finding: secondFinding,
      beforeState: { status: 'ignored' },
      afterState: { deleted: true },
      eventKey: deriveSecurityFindingAuditEventKey(['user', 'user_123', secondFinding.id]),
    };

    const result = await insertSecurityFindingAuditEvents(db, [baseInput, secondInput]);

    expect(result).toEqual({ insertedCount: 2 });
    expect(batches).toHaveLength(1);
    expect(batches[0]?.map(values => values.event_key)).toEqual([
      baseInput.eventKey,
      secondInput.eventKey,
    ]);
    expect(batches[0]?.[0]?.finding_snapshot).toEqual(
      buildSecurityFindingAuditLogValues(baseInput).finding_snapshot
    );
  });

  it('skips the write entirely for an empty batch', async () => {
    const insert = vi.fn();
    const db: SecurityFindingAuditBatchWriterDb = { insert };

    await expect(insertSecurityFindingAuditEvents(db, [])).resolves.toEqual({ insertedCount: 0 });
    expect(insert).not.toHaveBeenCalled();
  });

  it('rejects a batch whose event owner does not match its finding', async () => {
    const insert = vi.fn();
    const db: SecurityFindingAuditBatchWriterDb = { insert };

    await expect(
      insertSecurityFindingAuditEvents(db, [
        { ...baseInput, owner: { type: 'user', userId: 'other_user' } },
      ])
    ).rejects.toThrow('owner does not match');
    expect(insert).not.toHaveBeenCalled();
  });
});

describe('security finding audit owner helpers', () => {
  const organizationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  it('derives the audit owner from scope owners', () => {
    expect(toSecurityFindingAuditOwner({ organizationId })).toEqual({
      type: 'organization',
      organizationId,
    });
    expect(toSecurityFindingAuditOwner({ userId: 'user_123' })).toEqual({
      type: 'user',
      userId: 'user_123',
    });
  });

  it('derives the audit owner from finding rows, preferring organization ownership', () => {
    expect(
      toSecurityFindingAuditOwner({
        owned_by_organization_id: organizationId,
        owned_by_user_id: 'user_123',
      })
    ).toEqual({ type: 'organization', organizationId });
    expect(
      toSecurityFindingAuditOwner({
        owned_by_organization_id: null,
        owned_by_user_id: 'user_123',
      })
    ).toEqual({ type: 'user', userId: 'user_123' });
  });

  it('rejects sources without an owner', () => {
    expect(() =>
      toSecurityFindingAuditOwner({ owned_by_organization_id: null, owned_by_user_id: null })
    ).toThrow(SECURITY_FINDING_AUDIT_OWNER_REQUIRED_MESSAGE);
    expect(() => securityFindingAuditOwnerKeyPart({})).toThrow(
      SECURITY_FINDING_AUDIT_OWNER_REQUIRED_MESSAGE
    );
    expect(() =>
      toSecurityFindingAuditOwner({
        organizationId: '',
        userId: '',
        owned_by_organization_id: '',
        owned_by_user_id: '',
      })
    ).toThrow(SECURITY_FINDING_AUDIT_OWNER_REQUIRED_MESSAGE);
    expect(() =>
      toSecurityFindingAuditOwner({
        organizationId: '   ',
        userId: '\t\n',
        owned_by_organization_id: ' ',
        owned_by_user_id: '\n ',
      })
    ).toThrow(SECURITY_FINDING_AUDIT_OWNER_REQUIRED_MESSAGE);
    expect(() =>
      securityFindingAuditOwnerKeyPart({
        organizationId: '   ',
        owned_by_organization_id: ' ',
        userId: '\t\n',
        owned_by_user_id: '',
      })
    ).toThrow(SECURITY_FINDING_AUDIT_OWNER_REQUIRED_MESSAGE);
  });

  it('falls back past empty and whitespace-only owner identifiers', () => {
    expect(
      toSecurityFindingAuditOwner({
        organizationId: '',
        owned_by_organization_id: organizationId,
      })
    ).toEqual({ type: 'organization', organizationId });
    expect(
      toSecurityFindingAuditOwner({
        organizationId: '   ',
        userId: '',
        owned_by_user_id: 'user_123',
      })
    ).toEqual({ type: 'user', userId: 'user_123' });
    expect(
      securityFindingAuditOwnerKeyPart({
        organizationId: '\t\n',
        owned_by_organization_id: organizationId,
      })
    ).toBe(`organization:${organizationId}`);
    expect(
      securityFindingAuditOwnerKeyPart({
        organizationId: '',
        owned_by_organization_id: ' ',
        userId: '  ',
        owned_by_user_id: 'user_123',
      })
    ).toBe('user:user_123');
  });

  it('trims valid owner identifiers', () => {
    expect(
      toSecurityFindingAuditOwner({
        organizationId: `  ${organizationId}\n`,
      })
    ).toEqual({ type: 'organization', organizationId });
    expect(
      toSecurityFindingAuditOwner({
        userId: '  user_123  ',
      })
    ).toEqual({ type: 'user', userId: 'user_123' });
    expect(securityFindingAuditOwnerKeyPart({ organizationId: ` ${organizationId} ` })).toBe(
      `organization:${organizationId}`
    );
    expect(securityFindingAuditOwnerKeyPart({ owned_by_user_id: ' user_123 ' })).toBe(
      'user:user_123'
    );
  });

  it('formats the canonical audit key prefix for both owner kinds', () => {
    expect(securityFindingAuditOwnerKeyPart({ organizationId })).toBe(
      `organization:${organizationId}`
    );
    expect(securityFindingAuditOwnerKeyPart({ owned_by_user_id: 'user_123' })).toBe(
      'user:user_123'
    );
    expect(
      deriveSecurityFindingAuditEventKey([
        securityFindingAuditOwnerKeyPart({ organizationId }),
        finding.id,
      ])
    ).toBe(`security_finding_audit:v1:organization%3A${organizationId}:${finding.id}`);
  });
});
