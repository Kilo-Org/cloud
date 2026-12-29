import { getWorkerDb } from '@kilocode/db/client';
import { oauth_refresh_exchange_leases } from '@kilocode/db/schema';
import { describe, expect, it, vi } from 'vitest';
import {
  REFRESH_LEASE_SETTLE_MS,
  buildClaimRefreshLeaseQuery,
  claimRefreshLease,
  liveRefreshLeaseExists,
  releaseRefreshLease,
  type RefreshLeaseScope,
} from './oauth-refresh-lease.js';

describe('oauth-refresh-lease', () => {
  const db = getWorkerDb('postgres://query-builder');
  const attemptId = '123e4567-e89b-12d3-a456-426614174099';
  const credentialId = '123e4567-e89b-12d3-a456-426614174088';

  it.each<[string, RefreshLeaseScope, string]>([
    [
      'platform oauth credentials',
      { kind: 'platform-oauth-credential', credentialId },
      '"platform_oauth_credential_id"',
    ],
    [
      'user github app tokens',
      { kind: 'user-github-app-token', credentialId },
      '"user_github_app_token_id"',
    ],
  ])(
    'uses clock_timestamp() for lease expiry and takeover predicate for %s',
    (_label, scope, uniqueColumn) => {
      const providerRequestBudgetMs = 10_000;
      const expectedLeaseMs = providerRequestBudgetMs + REFRESH_LEASE_SETTLE_MS;
      const query = buildClaimRefreshLeaseQuery(db, {
        ...scope,
        attemptId,
        providerRequestBudgetMs,
      }).toSQL();

      expect(query.sql).toContain('insert into "oauth_refresh_exchange_leases"');
      expect(query.sql).toContain(uniqueColumn);
      expect(query.sql).not.toContain('now()');
      // Both VALUES and ON CONFLICT DO UPDATE SET write clock_timestamp() expiry,
      // and the takeover WHERE clause compares expires_at <= clock_timestamp().
      expect(query.sql.match(/clock_timestamp\(\)/g)).toHaveLength(3);
      expect(query.sql).toMatch(
        /clock_timestamp\(\) \+ \(\$\d+::int \* interval '1 millisecond'\)/
      );
      expect(query.sql).toContain(
        '"oauth_refresh_exchange_leases"."expires_at" <= clock_timestamp()'
      );
      expect(query.params).toContain(attemptId);
      expect(query.params).toContain(credentialId);
      expect(query.params).toContain(expectedLeaseMs);
    }
  );

  it.each<[string, RefreshLeaseScope, string]>([
    [
      'platform oauth credentials',
      { kind: 'platform-oauth-credential', credentialId },
      '"platform_oauth_credential_id"',
    ],
    [
      'user github app tokens',
      { kind: 'user-github-app-token', credentialId },
      '"user_github_app_token_id"',
    ],
  ])(
    'checks live leases with the strict inverse takeover predicate for %s',
    (_label, scope, uniqueColumn) => {
      const query = db
        .select({ live: liveRefreshLeaseExists(scope) })
        .from(oauth_refresh_exchange_leases)
        .toSQL();

      expect(query.sql).toContain('exists (');
      expect(query.sql).toContain('from "oauth_refresh_exchange_leases"');
      expect(query.sql).toContain(uniqueColumn);
      expect(query.sql).toContain('"expires_at" > clock_timestamp()');
      expect(query.sql).not.toContain('now()');
      expect(query.sql).not.toContain('<= clock_timestamp()');
      expect(query.params).toContain(credentialId);
    }
  );

  it('extends the lease expiry by the commit wait budget', () => {
    const providerRequestBudgetMs = 10_000;
    const commitWaitBudgetMs = 35_000;
    const query = buildClaimRefreshLeaseQuery(db, {
      kind: 'user-github-app-token',
      credentialId,
      attemptId,
      providerRequestBudgetMs,
      commitWaitBudgetMs,
    }).toSQL();

    expect(query.params).toContain(
      providerRequestBudgetMs + REFRESH_LEASE_SETTLE_MS + commitWaitBudgetMs
    );
  });

  it('reports whether the attempt claimed or still held the lease', async () => {
    const claimedTx = {
      insert: vi.fn(() => ({
        values: vi.fn(() => ({
          onConflictDoUpdate: vi.fn(() => ({
            returning: vi.fn(async () => [{ attemptId }]),
          })),
        })),
      })),
      delete: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn(async () => [{ id: 'lease-1' }]),
        })),
      })),
    };

    const deniedTx = {
      insert: vi.fn(() => ({
        values: vi.fn(() => ({
          onConflictDoUpdate: vi.fn(() => ({
            returning: vi.fn(async () => []),
          })),
        })),
      })),
      delete: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn(async () => []),
        })),
      })),
    };

    const scope: RefreshLeaseScope = { kind: 'platform-oauth-credential', credentialId };
    await expect(
      claimRefreshLease(claimedTx as never, {
        ...scope,
        attemptId,
        providerRequestBudgetMs: 10_000,
      })
    ).resolves.toBe(true);
    await expect(
      claimRefreshLease(deniedTx as never, { ...scope, attemptId, providerRequestBudgetMs: 10_000 })
    ).resolves.toBe(false);
    await expect(releaseRefreshLease(claimedTx as never, { ...scope, attemptId })).resolves.toBe(
      true
    );
    await expect(releaseRefreshLease(deniedTx as never, { ...scope, attemptId })).resolves.toBe(
      false
    );
  });
});
