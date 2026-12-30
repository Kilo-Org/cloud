import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  workGrantRuntimeKeys,
  type WorkGrantRetirement,
} from '@kilocode/db/unattended-work-grants';
import { UTS_WORK_GRANT_REVOKE_PATH, utsWorkGrantScopesForPurpose } from '@kilocode/uts-contracts';
import { TRPCError } from '@trpc/server';

const mockDbDelete = jest.fn<unknown, [table: unknown]>();
const mockDbSelect = jest.fn<unknown, [fields: unknown]>();
const mockDbUpdate = jest.fn<unknown, [table: unknown]>();

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    delete: (table: unknown) => mockDbDelete(table),
    select: (fields: unknown) => mockDbSelect(fields),
    update: (table: unknown) => mockDbUpdate(table),
  },
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  existingBrowserSessionSetup: jest.fn(),
  decodeBrowserSessionCookie: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  isBrowserSessionBindingCurrent: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthority: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsCallerToken: jest.fn(),
  stsServiceToken: jest.fn(),
}));

import {
  decodeBrowserSessionCookie,
  existingBrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { stsCallerToken, stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import {
  publishWorkGrantRetirements,
  revokePendingWorkGrants,
  workGrantEnrollment,
  type WorkGrantTarget,
} from './unattended-work-grants';

const ISSUER = 'https://uts.example.test';
const REVOKE_URL = `${ISSUER}${UTS_WORK_GRANT_REVOKE_PATH}`;

type DeleteCall = { condition: unknown; returning: boolean };
type SelectCall = { condition: unknown };
type UpdateCall = { values: unknown; condition: unknown };

const deleteCalls: DeleteCall[] = [];
const selectCalls: SelectCall[] = [];
const updateCalls: UpdateCall[] = [];
const deleteAwaitResults: unknown[][] = [];
const deleteReturningResults: unknown[][] = [];
const selectResults: unknown[][] = [];

function resetDbCalls() {
  deleteCalls.length = 0;
  selectCalls.length = 0;
  updateCalls.length = 0;
  deleteAwaitResults.length = 0;
  deleteReturningResults.length = 0;
  selectResults.length = 0;
}

function installDbMock() {
  mockDbDelete.mockImplementation(() => {
    const call: DeleteCall = { condition: undefined, returning: false };
    deleteCalls.push(call);
    return {
      where(condition: unknown) {
        call.condition = condition;
        return {
          returning(_columns?: unknown) {
            call.returning = true;
            return Promise.resolve(deleteReturningResults.shift() ?? []);
          },
          then(resolve: (value: unknown) => unknown, reject?: (reason?: unknown) => unknown) {
            return Promise.resolve(deleteAwaitResults.shift() ?? []).then(resolve, reject);
          },
        };
      },
    };
  });

  mockDbSelect.mockImplementation(() => {
    const call: SelectCall = { condition: undefined };
    selectCalls.push(call);
    return {
      from(_table: unknown) {
        return {
          where(condition: unknown) {
            call.condition = condition;
            const result = selectResults.shift() ?? [];
            return {
              limit(count: number) {
                return Promise.resolve(result.slice(0, count));
              },
              then(resolve: (value: unknown) => unknown, reject?: (reason?: unknown) => unknown) {
                return Promise.resolve(result).then(resolve, reject);
              },
            };
          },
        };
      },
    };
  });

  mockDbUpdate.mockImplementation(() => {
    const call: UpdateCall = { values: undefined, condition: undefined };
    updateCalls.push(call);
    return {
      set(values: unknown) {
        call.values = values;
        return {
          where(condition: unknown) {
            call.condition = condition;
            return Promise.resolve();
          },
        };
      },
    };
  });
}

function makeRetirements(count: number): WorkGrantRetirement[] {
  return Array.from({ length: count }, () => ({
    grant_id: randomUUID(),
    target: `review-installation:${randomUUID()}`,
    authorizer_id: randomUUID(),
  }));
}

function mockRevokeFetch(
  respond: (retirement: WorkGrantRetirement) => Response | Promise<Response>
) {
  return jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    expect(String(input)).toBe(REVOKE_URL);
    const retirement = JSON.parse(String(init?.body)) as WorkGrantRetirement;
    return respond(retirement);
  });
}

beforeEach(() => {
  jest.resetAllMocks();
  resetDbCalls();
  installDbMock();
  jest.mocked(existingBrowserSessionSetup).mockReturnValue({
    environment: 'development',
    issuer: ISSUER,
  } as unknown as ReturnType<typeof existingBrowserSessionSetup>);
  jest.mocked(stsCallerToken).mockResolvedValue('fixture-service-token');
  jest.mocked(stsServiceToken).mockResolvedValue('fixture-service-token');
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('work-grant enrollment', () => {
  const securityIssuer = process.env.SECURITY_ANALYSIS_WORK_GRANT_ISSUER;
  const codeReviewIssuer = process.env.CODE_REVIEW_WORK_GRANT_ISSUER;

  afterEach(() => {
    if (securityIssuer === undefined) delete process.env.SECURITY_ANALYSIS_WORK_GRANT_ISSUER;
    else process.env.SECURITY_ANALYSIS_WORK_GRANT_ISSUER = securityIssuer;
    if (codeReviewIssuer === undefined) delete process.env.CODE_REVIEW_WORK_GRANT_ISSUER;
    else process.env.CODE_REVIEW_WORK_GRANT_ISSUER = codeReviewIssuer;
  });

  it.each(['security-auto-analysis', 'code-review'] as const)(
    'requests the central exchange-policy scopes for %s',
    async purpose => {
      process.env.SECURITY_ANALYSIS_WORK_GRANT_ISSUER = 'uts';
      process.env.CODE_REVIEW_WORK_GRANT_ISSUER = 'uts';
      const createWorkflowGrant = jest.fn().mockResolvedValue({ kind: 'ok', value: 'grant-1' });
      jest.mocked(existingBrowserSessionSetup).mockReturnValue({
        environment: 'development',
        issuer: ISSUER,
        appOrigin: ISSUER,
        client: { createWorkflowGrant },
      } as unknown as ReturnType<typeof existingBrowserSessionSetup>);
      jest.mocked(readBrowserAuthority).mockResolvedValue({
        kind: 'current',
        authority: { family: 'uts', user_id: 'user-1' },
        credential: 'credential',
      } as unknown as Awaited<ReturnType<typeof readBrowserAuthority>>);
      jest.mocked(decodeBrowserSessionCookie).mockReturnValue({
        handle: 'handle-1',
        binding: {},
      } as unknown as ReturnType<typeof decodeBrowserSessionCookie>);
      jest.mocked(isBrowserSessionBindingCurrent).mockReturnValue(true);
      const ctx = {
        user: { id: 'user-1' },
        interactiveUtsBrowser: true,
        webSessionPepper: 'pepper',
        headersList: new Headers({ cookie: 'session=1' }),
      } as unknown as Parameters<typeof workGrantEnrollment>[0];
      const target: WorkGrantTarget = `review-installation:${randomUUID()}`;
      const enroll = workGrantEnrollment(ctx, purpose, 'org-1');
      expect(enroll).toBeDefined();

      const expectedScopes = utsWorkGrantScopesForPurpose(purpose);
      expect(expectedScopes.length).toBeGreaterThan(0);
      await expect(enroll!(target)).resolves.toEqual({ id: 'grant-1', authorizer: 'user-1' });
      expect(createWorkflowGrant).toHaveBeenCalledWith('handle-1', {
        purpose,
        scopes: expectedScopes,
        org: 'org-1',
        target,
      });
    }
  );

  it('returns undefined when the issuer is not uts', () => {
    delete process.env.SECURITY_ANALYSIS_WORK_GRANT_ISSUER;
    const ctx = {} as Parameters<typeof workGrantEnrollment>[0];
    expect(workGrantEnrollment(ctx, 'security-auto-analysis')).toBeUndefined();
  });
});

describe('work-grant retirement batching', () => {
  it('returns immediately for an empty retirement batch', async () => {
    await expect(publishWorkGrantRetirements([])).resolves.toBe(0);
    await expect(revokePendingWorkGrants([])).resolves.toBeUndefined();

    expect(existingBrowserSessionSetup).not.toHaveBeenCalled();
    expect(stsCallerToken).not.toHaveBeenCalled();
    expect(stsServiceToken).not.toHaveBeenCalled();
    expect(mockDbDelete).not.toHaveBeenCalled();
    expect(mockDbSelect).not.toHaveBeenCalled();
    expect(mockDbUpdate).not.toHaveBeenCalled();
  });

  it('mints one token, bounds outbound concurrency, and deletes acknowledged retirements in one batch', async () => {
    const pending = makeRetirements(9);
    let active = 0;
    let maxActive = 0;
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active -= 1;
      return new Response(null, { status: 204 });
    });

    await expect(publishWorkGrantRetirements(pending)).resolves.toBe(0);

    expect(stsCallerToken).toHaveBeenCalledTimes(1);
    expect(stsServiceToken).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(9);
    expect(maxActive).toBeLessThanOrEqual(4);
    expect(maxActive).toBeGreaterThan(1);
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]?.returning).toBe(false);
    expect(updateCalls).toHaveLength(0);
  });

  it('reconciles non-cascaded 404 retirements with one pending-row query', async () => {
    const pending = makeRetirements(4);
    const fetchSpy = mockRevokeFetch(() => new Response(null, { status: 404 }));
    deleteReturningResults.push([{ grant_id: pending[0]?.grant_id, target: pending[0]?.target }]);
    selectResults.push([{ grant_id: pending[1]?.grant_id, target: pending[1]?.target }]);

    await expect(publishWorkGrantRetirements(pending)).resolves.toBe(1);

    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]?.returning).toBe(true);
    expect(selectCalls).toHaveLength(1);
    expect(updateCalls).toHaveLength(1);
  });

  it('skips the pending-row query when every 404 retirement was cascaded', async () => {
    const pending = makeRetirements(3);
    mockRevokeFetch(() => new Response(null, { status: 404 }));
    deleteReturningResults.push(
      pending.map(retirement => ({
        grant_id: retirement.grant_id,
        target: retirement.target,
      }))
    );

    await expect(publishWorkGrantRetirements(pending)).resolves.toBe(0);

    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]?.returning).toBe(true);
    expect(selectCalls).toHaveLength(0);
    expect(updateCalls).toHaveLength(0);
  });

  it('treats non-cascaded 404 retirements as failed when the outbox was not recorded', async () => {
    const pending = makeRetirements(2);
    mockRevokeFetch(() => new Response(null, { status: 404 }));

    await expect(revokePendingWorkGrants(pending, { outboxRecorded: false })).rejects.toMatchObject(
      { code: 'SERVICE_UNAVAILABLE' }
    );

    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]?.returning).toBe(true);
    expect(selectCalls).toHaveLength(0);
  });

  it('isolates per-grant failures, continues the batch, and backs off failed rows in one update', async () => {
    const pending = makeRetirements(5);
    const serverFailure = pending[1]!;
    const networkFailure = pending[2]!;
    const notFound = pending[3]!;
    const fetchSpy = mockRevokeFetch(retirement => {
      if (retirement.grant_id === serverFailure.grant_id) {
        return new Response(null, { status: 500 });
      }
      if (retirement.grant_id === networkFailure.grant_id) {
        throw new Error('network unavailable');
      }
      if (retirement.grant_id === notFound.grant_id) {
        return new Response(null, { status: 404 });
      }
      return new Response(null, { status: 204 });
    });
    deleteReturningResults.push([{ grant_id: notFound.grant_id, target: notFound.target }]);

    await expect(publishWorkGrantRetirements(pending)).resolves.toBe(2);

    expect(fetchSpy).toHaveBeenCalledTimes(5);
    expect(deleteCalls).toHaveLength(2);
    expect(deleteCalls[0]?.returning).toBe(false);
    expect(deleteCalls[1]?.returning).toBe(true);
    expect(selectCalls).toHaveLength(0);
    expect(updateCalls).toHaveLength(1);
  });

  it('throws SERVICE_UNAVAILABLE when revocation setup or the token is unavailable', async () => {
    const retired = makeRetirements(1);
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    jest.mocked(existingBrowserSessionSetup).mockReturnValueOnce(null);
    const setupError = await revokePendingWorkGrants(retired).catch(error => error);
    expect(setupError).toBeInstanceOf(TRPCError);
    expect(setupError).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

    jest.mocked(stsCallerToken).mockRejectedValueOnce(new Error('token service unavailable'));
    const tokenError = await revokePendingWorkGrants(retired).catch(error => error);
    expect(tokenError).toBeInstanceOf(TRPCError);
    expect(tokenError).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockDbDelete).not.toHaveBeenCalled();
  });

  it('rejects the whole revoke call when any grant fails', async () => {
    const pending = makeRetirements(2);
    mockRevokeFetch(
      retirement =>
        new Response(null, { status: retirement.grant_id === pending[0]?.grant_id ? 204 : 500 })
    );

    await expect(revokePendingWorkGrants(pending)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });

    expect(deleteCalls).toHaveLength(1);
    expect(updateCalls).toHaveLength(0);
  });

  it('treats a failed 204 cleanup as SERVICE_UNAVAILABLE and backs off on publish', async () => {
    const pending = makeRetirements(3);
    mockRevokeFetch(() => new Response(null, { status: 204 }));
    mockDbDelete.mockImplementationOnce(() => {
      throw new Error('database cleanup failed');
    });
    await expect(revokePendingWorkGrants(pending)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });

    mockDbDelete.mockImplementationOnce(() => {
      throw new Error('database cleanup failed');
    });
    await expect(publishWorkGrantRetirements(pending)).resolves.toBe(3);
    expect(updateCalls).toHaveLength(1);
  });
});

describe('work-grant runtime key consolidation', () => {
  const consolidatedFiles = [
    './agent-configs.ts',
    '../../code-reviews/work-grant-consent.ts',
    '../../code-reviews/db/code-reviews.ts',
    '../../security-agent/db/security-config.ts',
    '../../../app/api/internal/work-grants/job-link.ts',
    '../../../app/api/internal/work-grants/validate-link/route.ts',
  ];

  it('reads runtime state through the canonical keys without raw literals', () => {
    const keys = Object.values(workGrantRuntimeKeys);
    for (const file of consolidatedFiles) {
      const source = readFileSync(resolve(__dirname, file), 'utf8');
      expect(source).toContain('workGrantRuntimeKeys');
      for (const key of keys) {
        expect(source).not.toContain(`'${key}'`);
        expect(source).not.toContain(`"${key}"`);
        expect(source).not.toMatch(new RegExp(`\\.${key}\\b`));
      }
    }
  });
});
