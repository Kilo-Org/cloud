import type { UtsSsoResolveRequest, UtsSsoResolveResponse } from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { memoizeSsoAuthority, resetSsoAuthorityCache } from '../../src/sso-authority/cache';

/**
 * The Workers runtime runs the authority memo's plain-data polling path: concurrent reads of one
 * key coalesce onto the owner's upstream call, and a waiter observes the answer from its own
 * request context's timer rather than a callback settled from another request.
 */

const ORGANIZATION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const request: UtsSsoResolveRequest = {
  kind: 'organization',
  appOrganizationId: ORGANIZATION,
};
const ok: UtsSsoResolveResponse = {
  outcome: 'ok',
  appOrganizationId: ORGANIZATION,
  orgName: 'Acme',
  workosOrganizationId: 'org_01ACME',
  workosConnectionIds: ['conn_01ACME'],
  workosConnectionId: 'conn_01ACME',
  verifiedDomains: ['acme.example'],
  enforcement: 'required',
};

const flushMicrotasks = async () => {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
};

describe('the memoized SSO authority in the Workers runtime', () => {
  it('coalesces concurrent reads and delivers the answer to the waiter on its own timer', async () => {
    resetSsoAuthorityCache();
    try {
      const deferred = Promise.withResolvers<UtsSsoResolveResponse>();
      let calls = 0;
      const sso = memoizeSsoAuthority(() => {
        calls += 1;
        return deferred.promise;
      });
      const owner = sso(request);
      const waiter = sso(request);
      let waiterSettled = false;
      void waiter.then(() => {
        waiterSettled = true;
      });
      deferred.resolve(ok);
      expect(await owner).toEqual(ok);
      await flushMicrotasks();
      // The Worker waiter polls the plain-data slot; it is not woken by a cross-request callback.
      expect(waiterSettled).toBe(false);
      expect(await waiter).toEqual(ok);
      expect(calls).toBe(1);
    } finally {
      resetSsoAuthorityCache();
    }
  });
});
