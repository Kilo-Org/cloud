// Tests for the security-agent mutation hooks and their helpers.
//
// The dashboard owns the sync button and its toasts; the sync suite asserts
// the HOOK WIRING: the `mutationFn` delegates to the matching
// `trpcClient.(organizations.)securityAgent.triggerSync.mutate`, the hoisted
// operation key is merged into the input, and the key rotation policy (real
// `isSecuritySyncRetryable` + `mapSecuritySyncOperationError`) runs inside
// `mutationFn`. Only `useHoistedOperationKey` is mocked (it holds React ref
// state that needs a mounted renderer).
//
// Suites: `useTriggerSecuritySync` wiring, retryability, and reconcile-first
// outbox; `useSaveSecurityAgentConfig` expectedRevision and generation
// guard+scope; `useSetSecurityAgentEnabled` generation guard+scope; `scope.id`
// network serialization (real MutationCache); `securitySyncIntentFingerprint`;
// `isSecuritySyncRetryable`; in-progress copy per surface; and the ledger
// marker copy mapping.
/* eslint-disable max-lines -- one file for the useTriggerSecuritySync wiring/retryability/outbox, useSaveSecurityAgentConfig expectedRevision + generation-guard/scope, useSetSecurityAgentEnabled generation-guard/scope, scope.id serialization (real MutationCache), securitySyncIntentFingerprint, isSecuritySyncRetryable, in-progress copy per surface, and the ledger marker copy mapping suites */
/* eslint-disable require-await, @typescript-eslint/require-await -- the fake outbox factories settle without await because they resolve immediately */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as OrganizationsModule from '@kilocode/app-shared/organizations';
import type * as SecurityAgentModule from '@kilocode/app-shared/security-agent';

import type * as ReactQuery from '@tanstack/react-query';
import type * as ReactI18nextModule from 'react-i18next';

import { i18n } from '@/i18n';
import type * as OperationKeyModule from '@/lib/operation-key';
import {
  isSecuritySyncInProgress,
  isSecuritySyncRetryable,
  isSecuritySyncWriteAborted,
  localizedSecurityMarkerMessage,
  mapSecurityDismissOperationError,
  mapSecuritySyncOperationError,
  SECURITY_AMBIGUOUS_MESSAGE,
  SECURITY_LEDGER_PERSISTENCE_FAILED_MESSAGE,
  SECURITY_LEDGER_SETTLE_FAILED_MESSAGE,
  SECURITY_OPERATION_REPLAY_FAILED_MESSAGE,
  SECURITY_SERVICE_NOT_CONFIGURED_MESSAGE,
  SECURITY_SERVICE_UNAVAILABLE_MESSAGE,
  securityMutationCopyKey,
  securityRetainsOperationKey,
  securitySyncIntentFingerprint,
  securitySyncPreconditionFor,
} from '@/lib/security-agent-ledger';
import { ORGANIZATION_TRIAL_EXPIRED_MESSAGE } from '@/lib/server-error-copy';
import {
  useSaveSecurityAgentConfig,
  useSetSecurityAgentEnabled,
  useTriggerSecuritySync,
} from './use-security-agent-mutations';
import { reportAppError } from '@/lib/telemetry/app-error-reporting';
import { setTelemetrySink, type TelemetryEvent } from '@/lib/telemetry/error-sink';

const hoistedKeys = vi.hoisted(() => ({
  getKey: vi.fn(() => 'hoisted-op-key'),
  rotateKey: vi.fn(),
}));

vi.mock('expo-crypto', () => ({
  randomUUID: () => 'not-used',
}));

const maintenanceMocks = vi.hoisted(() => ({
  scheduleCacheMaintenance: vi.fn(),
  reconcileFirstPage: vi.fn(),
}));

vi.mock('@/lib/query/schedule-cache-maintenance', () => ({
  scheduleCacheMaintenance: maintenanceMocks.scheduleCacheMaintenance,
}));

vi.mock('@/lib/query/infinite-retention', () => ({
  reconcileFirstPage: maintenanceMocks.reconcileFirstPage,
}));

vi.mock('@/lib/operation-key', async importOriginal => {
  const actual = await importOriginal<typeof OperationKeyModule>();
  return { ...actual, useHoistedOperationKey: () => hoistedKeys };
});

const outboxMock = vi.hoisted(() => ({
  writeReconcileFirst: vi.fn(
    async (row: {
      operationKey: string;
    }): Promise<
      { ok: true; operationKey: string } | { ok: false; reason: 'stale' | 'unreadable' }
    > => ({ ok: true, operationKey: row.operationKey })
  ),
  remove: vi.fn(async (): Promise<void> => undefined),
  whenLoaded: vi.fn(async (): Promise<boolean> => true),
}));

vi.mock('@/lib/persist/use-mutation-outbox', () => ({
  useMutationOutbox: () => outboxMock,
}));

vi.mock('@kilocode/app-shared/security-agent', async importOriginal => ({
  ...(await importOriginal<typeof SecurityAgentModule>()),
  isPersonalSecurityScope: (scope: string) => scope === 'personal',
}));

vi.mock('@/lib/hooks/use-security-agent-commands', () => ({
  trackSecurityAgentCommand: trackCommandMock,
}));

type MutationOptions = {
  mutationFn?: (vars: unknown) => Promise<unknown>;
  onMutate?: (vars: unknown) => Promise<unknown> | unknown;
  onError?: (error: unknown, vars?: unknown, context?: unknown) => void;
  onSuccess?: (result: unknown, vars: unknown) => void;
  onSettled?: (data?: unknown, error?: unknown, vars?: unknown) => Promise<void> | void;
  scope?: { id: string };
};

let lastCapturedOptions: MutationOptions | null = null;
const personalTriggerSyncMutateMock = vi.fn();
const orgTriggerSyncMutateMock = vi.fn();
const personalSaveConfigMutateMock = vi.fn();
const orgSaveConfigMutateMock = vi.fn();
const invalidateQueriesMock = vi.fn();
const getQueryDataMock = vi.fn();
const setQueryDataMock = vi.fn();
const cancelQueriesMock = vi.fn();
const toastErrorMock = vi.fn();
const trackCommandMock = vi.hoisted(() => vi.fn());
const announcingSuccessMock = vi.hoisted(() => vi.fn());

vi.mock('@tanstack/react-query', () => ({
  useMutation: (opts: MutationOptions) => {
    lastCapturedOptions = opts;
    return { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, isError: false };
  },
  useQueryClient: () => ({
    invalidateQueries: (...args: unknown[]) => invalidateQueriesMock(...args),
    getQueryData: (...args: unknown[]) => getQueryDataMock(...args),
    setQueryData: (...args: unknown[]) => setQueryDataMock(...args),
    cancelQueries: (...args: unknown[]) => cancelQueriesMock(...args),
  }),
  hashKey: (key: unknown) => JSON.stringify(key),
  CancelledError: class CancelledError extends Error {},
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    securityAgent: {
      getConfig: { queryKey: () => ['securityAgent', 'getConfig'] },
      getDashboardStats: { queryKey: () => ['securityAgent', 'getDashboardStats'] },
      listFindings: { queryKey: () => ['securityAgent', 'listFindings'] },
    },
    organizations: {
      securityAgent: {
        getConfig: { queryKey: () => ['organizations', 'securityAgent', 'getConfig'] },
        getDashboardStats: {
          queryKey: () => ['organizations', 'securityAgent', 'getDashboardStats'],
        },
        listFindings: { queryKey: () => ['organizations', 'securityAgent', 'listFindings'] },
      },
    },
  }),
  trpcClient: {
    securityAgent: {
      triggerSync: { mutate: (vars: unknown) => personalTriggerSyncMutateMock(vars) },
      saveConfig: { mutate: (vars: unknown) => personalSaveConfigMutateMock(vars) },
    },
    organizations: {
      securityAgent: {
        triggerSync: { mutate: (vars: unknown) => orgTriggerSyncMutateMock(vars) },
        saveConfig: { mutate: (vars: unknown) => orgSaveConfigMutateMock(vars) },
      },
    },
  },
}));

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: {
    // The adapter forwards options only when the caller passed one, so the
    // bare-copy assertions below keep matching a call with a single argument.
    error: (msg: string, options?: unknown) =>
      options === undefined ? toastErrorMock(msg) : toastErrorMock(msg, options),
    success: (msg: string) => announcingSuccessMock(msg),
    warning: vi.fn(),
  },
}));

// The reader's role in the mutated organization. The hooks read it through the
// organization query chain, which reaches expo-router and the Expo runtime this
// pure project has no build for, so the boundary is stubbed and the real
// `isMoneyRole` rule is applied to whatever role a case sets.
const trialRole = vi.hoisted(() => ({ role: undefined as string | undefined }));

vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/hooks/use-organization-queries', async () => {
  const { canManageOrganizationBilling } = await vi.importActual<typeof OrganizationsModule>(
    '@kilocode/app-shared/organizations'
  );
  return {
    isMoneyRole: canManageOrganizationBilling,
    useOrgBoundary: () => ({ role: trialRole.role }),
  };
});
// The billing step's label is catalog copy read through `useTranslation`, and
// this pure suite mounts no renderer for it: the double returns the key.
vi.mock('react-i18next', async importOriginal => ({
  ...(await importOriginal<typeof ReactI18nextModule>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

// The English catalog sentence for a lapsed organization plan.
const TRIAL_ENDED_COPY =
  "The organization's trial has ended and it has no active plan. An organization owner can update billing at kilo.ai, then try again.";

// The sentence a billing role gets instead: it offers the plan step rather than
// naming the person who can take it.
const TRIAL_ENDED_BILLING_COPY =
  "The organization's trial has ended and it has no active plan. You can update billing, then try again.";

// The step's label, read as the catalog key this suite's translation double
// returns for it.
const BILLING_ACTION_LABEL = 'organization.hub.manageBilling';

/** A lapsed-trial rejection as the organization gate sends it. */
function trialRejection(): Error {
  return Object.assign(new Error(ORGANIZATION_TRIAL_EXPIRED_MESSAGE), {
    data: { code: 'FORBIDDEN' },
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>(_resolve => {
    resolve = _resolve;
  });
  return { promise, resolve };
}

describe('useTriggerSecuritySync (P1-A-08e wiring)', () => {
  beforeEach(() => {
    lastCapturedOptions = null;
    trialRole.role = undefined;
    personalTriggerSyncMutateMock.mockReset();
    orgTriggerSyncMutateMock.mockReset();
    personalSaveConfigMutateMock.mockReset();
    orgSaveConfigMutateMock.mockReset();
    invalidateQueriesMock.mockReset();
    getQueryDataMock.mockReset();
    setQueryDataMock.mockReset();
    cancelQueriesMock.mockReset();
    toastErrorMock.mockReset();
    trackCommandMock.mockClear();
    hoistedKeys.getKey.mockClear();
    hoistedKeys.rotateKey.mockClear();
    outboxMock.writeReconcileFirst.mockReset();
    outboxMock.writeReconcileFirst.mockImplementation(async (row: { operationKey: string }) => ({
      ok: true,
      operationKey: row.operationKey,
    }));
    outboxMock.remove.mockReset();
    outboxMock.remove.mockResolvedValue(undefined);
    outboxMock.whenLoaded.mockReset();
    outboxMock.whenLoaded.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('delegates a personal sync to securityAgent.triggerSync.mutate with the hoisted key', async () => {
    const result = { success: true, accepted: true, commandId: 'cmd-1' };
    personalTriggerSyncMutateMock.mockResolvedValueOnce(result);
    useTriggerSecuritySync('personal');

    await expect(lastCapturedOptions?.mutationFn?.({ repoFullName: 'kilo/repo' })).resolves.toEqual(
      result
    );

    expect(hoistedKeys.getKey).toHaveBeenCalled();
    expect(personalTriggerSyncMutateMock).toHaveBeenCalledWith(
      expect.objectContaining({ repoFullName: 'kilo/repo', operationKey: 'hoisted-op-key' })
    );
  });

  it('delegates an org sync to organizations.securityAgent.triggerSync.mutate with the key', async () => {
    orgTriggerSyncMutateMock.mockResolvedValueOnce({ success: true, commandId: 'cmd-2' });
    useTriggerSecuritySync(ORG_ID);

    await lastCapturedOptions?.mutationFn?.({ repoFullName: 'kilo/repo' });

    expect(orgTriggerSyncMutateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG_ID,
        repoFullName: 'kilo/repo',
        operationKey: 'hoisted-op-key',
      })
    );
  });

  it('regenerates the key after a successful sync (fresh intent next)', async () => {
    personalTriggerSyncMutateMock.mockResolvedValueOnce({ success: true, commandId: 'cmd-1' });
    useTriggerSecuritySync('personal');

    await lastCapturedOptions?.mutationFn?.({ repoFullName: 'kilo/repo' });

    expect(hoistedKeys.rotateKey).toHaveBeenCalledTimes(1);
  });

  it('keeps the key on an in-progress CONFLICT and maps it onto retryable copy', async () => {
    personalTriggerSyncMutateMock.mockRejectedValueOnce(new Error('operation_in_progress'));
    useTriggerSecuritySync('personal');

    await expect(
      lastCapturedOptions?.mutationFn?.({ repoFullName: 'kilo/repo' })
    ).rejects.toMatchObject({
      message: 'A security sync is already in progress. Please try again.',
    });
    expect(hoistedKeys.rotateKey).not.toHaveBeenCalled();
  });

  // The rest of the retryability matrix is covered by the
  // `isSecuritySyncRetryable` unit tests below; the hook only needs one
  // retryable and one terminal case.
  it('regenerates the key on a non-retryable failure (replay-failed ends the intent)', async () => {
    const replayFailed = new Error('This action did not complete. Please try again.');
    Object.assign(replayFailed, { data: { code: 'BAD_REQUEST' } });
    personalTriggerSyncMutateMock.mockRejectedValueOnce(replayFailed);
    useTriggerSecuritySync('personal');

    await expect(
      lastCapturedOptions?.mutationFn?.({ repoFullName: 'kilo/repo' })
    ).rejects.toMatchObject({ message: 'This action did not complete. Please try again.' });
    expect(hoistedKeys.rotateKey).toHaveBeenCalledTimes(1);
  });

  it('regenerates the key when the Worker was unreachable, and still offers a retry', async () => {
    personalTriggerSyncMutateMock.mockRejectedValueOnce(
      new Error(SECURITY_SERVICE_UNAVAILABLE_MESSAGE)
    );
    useTriggerSecuritySync('personal');

    await expect(
      lastCapturedOptions?.mutationFn?.({ repoFullName: 'kilo/repo' })
    ).rejects.toMatchObject({
      message: 'The security service is unavailable. Try again.',
    });
    expect(hoistedKeys.rotateKey).toHaveBeenCalledTimes(1);
  });

  it('onError toasts the mapped message through the existing toast path', () => {
    useTriggerSecuritySync('personal');
    lastCapturedOptions?.onError?.(
      mapSecuritySyncOperationError(new Error(SECURITY_SERVICE_UNAVAILABLE_MESSAGE))
    );
    expect(toastErrorMock).toHaveBeenCalledWith('The security service is unavailable. Try again.');
  });

  it('maps a lapsed-trial sync refusal onto the member copy, with no step', async () => {
    trialRole.role = 'member';
    orgTriggerSyncMutateMock.mockRejectedValueOnce(trialRejection());
    useTriggerSecuritySync(ORG_ID);

    const mapped = await lastCapturedOptions?.mutationFn?.({}).catch((error: unknown) => error);
    lastCapturedOptions?.onError?.(mapped);

    expect(mapped).toMatchObject({ message: TRIAL_ENDED_COPY });
    expect(toastErrorMock).toHaveBeenCalledWith(TRIAL_ENDED_COPY);
    expect(toastErrorMock).not.toHaveBeenCalledWith(ORGANIZATION_TRIAL_EXPIRED_MESSAGE);
  });

  it('gives a billing role the trial copy that offers the step, and toasts the step', async () => {
    trialRole.role = 'owner';
    orgTriggerSyncMutateMock.mockRejectedValueOnce(trialRejection());
    useTriggerSecuritySync(ORG_ID);

    const mapped = await lastCapturedOptions?.mutationFn?.({}).catch((error: unknown) => error);
    lastCapturedOptions?.onError?.(mapped);

    expect(mapped).toMatchObject({ message: TRIAL_ENDED_BILLING_COPY });
    expect(toastErrorMock).toHaveBeenCalledWith(TRIAL_ENDED_BILLING_COPY, {
      action: { label: BILLING_ACTION_LABEL, onClick: expect.any(Function) },
    });
  });

  it('stays silent for the in-progress conflict, whose screen shows the running sync', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    const server = Object.assign(new Error('operation_in_progress'), {
      name: 'TRPCClientError',
      data: { code: 'CONFLICT', httpStatus: 409 },
    });
    personalTriggerSyncMutateMock.mockRejectedValueOnce(server);
    useTriggerSecuritySync('personal');

    const rejection = await lastCapturedOptions?.mutationFn?.({}).catch((error: unknown) => error);
    // The global MutationCache onError runs this reporter after the hook's onError.
    lastCapturedOptions?.onError?.(rejection);
    reportAppError(rejection, { source: 'mutation' });
    setTelemetrySink(null);

    // The conflict copy still reaches the screen's own classification, but an
    // error toast over a control that is showing progress would contradict it.
    expect(rejection).toMatchObject({
      message: 'A security sync is already in progress. Please try again.',
    });
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('onSuccess tracks the accepted command', () => {
    useTriggerSecuritySync('personal');
    lastCapturedOptions?.onSuccess?.(
      { success: true, commandId: 'cmd-9' },
      { repoFullName: 'kilo/repo' }
    );
    expect(trackCommandMock).toHaveBeenCalled();
  });

  it('persists a reconcile-first row before POSTing and removes it on success', async () => {
    personalTriggerSyncMutateMock.mockResolvedValueOnce({ success: true, commandId: 'cmd-1' });
    useTriggerSecuritySync('personal');

    await lastCapturedOptions?.mutationFn?.({ repoFullName: 'kilo/repo' });

    expect(outboxMock.writeReconcileFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        operationKey: 'hoisted-op-key',
        fingerprint: expect.any(String),
        scope: 'personal',
      })
    );
    expect(outboxMock.remove).toHaveBeenCalledTimes(1);
    // The row is written before the mutate fires.
    expect(outboxMock.writeReconcileFirst.mock.invocationCallOrder[0] ?? 0).toBeLessThan(
      personalTriggerSyncMutateMock.mock.invocationCallOrder[0] ?? 0
    );
  });

  it('awaits the outbox load before writing the reconcile-first row (no key-reuse race)', async () => {
    const order: string[] = [];
    outboxMock.whenLoaded.mockImplementation(async () => {
      order.push('whenLoaded');
      await Promise.resolve();
      return true;
    });
    outboxMock.writeReconcileFirst.mockImplementation(async (row: { operationKey: string }) => {
      order.push('writeReconcileFirst');
      return { ok: true, operationKey: row.operationKey };
    });
    personalTriggerSyncMutateMock.mockResolvedValueOnce({ success: true, commandId: 'cmd-1' });
    useTriggerSecuritySync('personal');

    await lastCapturedOptions?.mutationFn?.({ repoFullName: 'kilo/repo' });

    expect(order).toEqual(['whenLoaded', 'writeReconcileFirst']);
  });

  it('reports an unreadable outbox when the reconcile-first read fails', async () => {
    outboxMock.writeReconcileFirst.mockResolvedValue({ ok: false, reason: 'unreadable' });
    useTriggerSecuritySync('personal');

    await expect(
      lastCapturedOptions?.mutationFn?.({ repoFullName: 'kilo/repo' })
    ).rejects.toMatchObject({
      message: i18n.t('securityAgent.mutations.couldNotReadPendingSyncs'),
    });
    expect(personalTriggerSyncMutateMock).not.toHaveBeenCalled();
    expect(hoistedKeys.rotateKey).not.toHaveBeenCalled();
  });

  it('aborts silently when the reconcile-first write is skipped as stale', async () => {
    outboxMock.writeReconcileFirst.mockResolvedValue({ ok: false, reason: 'stale' });
    useTriggerSecuritySync('personal');

    let rejection: unknown = null;
    try {
      await lastCapturedOptions?.mutationFn?.({ repoFullName: 'kilo/repo' });
    } catch (error) {
      rejection = error;
    }

    expect(isSecuritySyncWriteAborted(rejection)).toBe(true);
    expect(personalTriggerSyncMutateMock).not.toHaveBeenCalled();
    lastCapturedOptions?.onError?.(rejection);
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it('keeps the reconcile-first row on a retryable (ambiguous) failure', async () => {
    personalTriggerSyncMutateMock.mockRejectedValueOnce(new Error('operation_in_progress'));
    useTriggerSecuritySync('personal');

    await expect(
      lastCapturedOptions?.mutationFn?.({ repoFullName: 'kilo/repo' })
    ).rejects.toMatchObject({
      message: 'A security sync is already in progress. Please try again.',
    });
    expect(outboxMock.remove).not.toHaveBeenCalled();
  });

  it('removes the reconcile-first row when the Worker was unreachable', async () => {
    personalTriggerSyncMutateMock.mockRejectedValueOnce(
      new Error(SECURITY_SERVICE_UNAVAILABLE_MESSAGE)
    );
    useTriggerSecuritySync('personal');

    await expect(
      lastCapturedOptions?.mutationFn?.({ repoFullName: 'kilo/repo' })
    ).rejects.toMatchObject({ message: 'The security service is unavailable. Try again.' });
    expect(outboxMock.remove).toHaveBeenCalledTimes(1);
  });

  it('removes the reconcile-first row on a terminal failure', async () => {
    const replayFailed = new Error('This action did not complete. Please try again.');
    Object.assign(replayFailed, { data: { code: 'BAD_REQUEST' } });
    personalTriggerSyncMutateMock.mockRejectedValueOnce(replayFailed);
    useTriggerSecuritySync('personal');

    await expect(
      lastCapturedOptions?.mutationFn?.({ repoFullName: 'kilo/repo' })
    ).rejects.toMatchObject({ message: 'This action did not complete. Please try again.' });
    expect(outboxMock.remove).toHaveBeenCalledTimes(1);
  });

  it('re-POSTs with a supplied operationKey on a reconcile retry instead of minting a fresh key', async () => {
    personalTriggerSyncMutateMock.mockResolvedValueOnce({ success: true, commandId: 'cmd-1' });
    useTriggerSecuritySync('personal');

    await lastCapturedOptions?.mutationFn?.({
      repoFullName: 'kilo/repo',
      operationKey: 'stored-op-key',
    });

    expect(hoistedKeys.getKey).not.toHaveBeenCalled();
    expect(personalTriggerSyncMutateMock).toHaveBeenCalledWith(
      expect.objectContaining({ repoFullName: 'kilo/repo', operationKey: 'stored-op-key' })
    );
  });
});

describe('useSaveSecurityAgentConfig (expectedRevision)', () => {
  it('sends expectedRevision from the last getConfig on a personal save', async () => {
    getQueryDataMock.mockReturnValue({ configRevision: 7 });
    personalSaveConfigMutateMock.mockResolvedValueOnce({});
    useSaveSecurityAgentConfig('personal');

    await lastCapturedOptions?.mutationFn?.({ slaEnabled: true });

    expect(personalSaveConfigMutateMock).toHaveBeenCalledWith(
      expect.objectContaining({ expectedRevision: 7 })
    );
  });

  it('sends expectedRevision null when no config is cached', async () => {
    getQueryDataMock.mockReturnValue(undefined);
    personalSaveConfigMutateMock.mockResolvedValueOnce({});
    useSaveSecurityAgentConfig('personal');

    await lastCapturedOptions?.mutationFn?.({ slaEnabled: true });

    expect(personalSaveConfigMutateMock).toHaveBeenCalledWith(
      expect.objectContaining({ expectedRevision: null })
    );
  });
});

describe('useSaveSecurityAgentConfig (cache invalidations)', () => {
  beforeEach(() => {
    lastCapturedOptions = null;
    invalidateQueriesMock.mockReset();
    maintenanceMocks.scheduleCacheMaintenance.mockReset();
    maintenanceMocks.reconcileFirstPage.mockReset();
    maintenanceMocks.scheduleCacheMaintenance.mockImplementation((run: () => void) => {
      run();
    });
  });

  afterEach(() => {
    invalidateQueriesMock.mockReset();
    maintenanceMocks.scheduleCacheMaintenance.mockReset();
    maintenanceMocks.reconcileFirstPage.mockReset();
  });

  it.each([
    {
      label: 'personal',
      scope: 'personal',
      configKey: ['securityAgent', 'getConfig'],
      statsKey: ['securityAgent', 'getDashboardStats'],
      findingsKey: ['securityAgent', 'listFindings'],
    },
    {
      label: 'organization',
      scope: ORG_ID,
      configKey: ['organizations', 'securityAgent', 'getConfig'],
      statsKey: ['organizations', 'securityAgent', 'getDashboardStats'],
      findingsKey: ['organizations', 'securityAgent', 'listFindings'],
    },
  ])(
    'starts config and dashboard stats invalidations concurrently for $label before reconciling findings',
    async ({ scope, configKey, statsKey, findingsKey }) => {
      const configDeferred = deferred();
      const statsDeferred = deferred();
      invalidateQueriesMock.mockImplementation(({ queryKey }: { queryKey: unknown[] }) => {
        if (JSON.stringify(queryKey) === JSON.stringify(configKey)) {
          return configDeferred.promise;
        }
        if (JSON.stringify(queryKey) === JSON.stringify(statsKey)) {
          return statsDeferred.promise;
        }
        throw new Error(`Unexpected query key: ${JSON.stringify(queryKey)}`);
      });

      useSaveSecurityAgentConfig(scope);
      const settled = lastCapturedOptions?.onSettled?.();

      expect(invalidateQueriesMock).toHaveBeenCalledTimes(2);
      expect(invalidateQueriesMock).toHaveBeenCalledWith({ queryKey: configKey });
      expect(invalidateQueriesMock).toHaveBeenCalledWith({ queryKey: statsKey });
      expect(maintenanceMocks.scheduleCacheMaintenance).not.toHaveBeenCalled();

      configDeferred.resolve();
      await Promise.resolve();
      expect(maintenanceMocks.scheduleCacheMaintenance).not.toHaveBeenCalled();

      statsDeferred.resolve();
      await settled;

      expect(maintenanceMocks.scheduleCacheMaintenance).toHaveBeenCalledTimes(1);
      expect(maintenanceMocks.reconcileFirstPage).toHaveBeenCalledWith(
        expect.objectContaining({ invalidateQueries: expect.any(Function) }),
        findingsKey
      );
    }
  );
});

describe('useSaveSecurityAgentConfig (generation guard + scope)', () => {
  beforeEach(() => {
    lastCapturedOptions = null;
    getQueryDataMock.mockReset();
    setQueryDataMock.mockReset();
    cancelQueriesMock.mockReset();
    toastErrorMock.mockReset();
    announcingSuccessMock.mockReset();
  });

  it('confirms a successful save instead of relying on the screen it returns to', () => {
    // The save pops the settings screen, and on a flaky connection that screen
    // can fail to load. Without this confirmation a persisted save reads as a
    // lost one.
    useSaveSecurityAgentConfig('personal');
    lastCapturedOptions?.onSuccess?.({}, { slaEnabled: false });

    expect(announcingSuccessMock).toHaveBeenCalledTimes(1);
    const announced = announcingSuccessMock.mock.calls[0]?.[0] as string;
    expect(announced).toBeTruthy();
    expect(announced).not.toBe('securityAgent.settingsSave.saved');
  });

  it('leaves the confirmation to a caller that has a more specific outcome', () => {
    // Automation announces the queued count itself; two toasts for one save
    // would read as two outcomes.
    useSaveSecurityAgentConfig('personal', { announceSaved: false });
    lastCapturedOptions?.onSuccess?.({ existingFindingsQueuedCount: 2 }, { slaEnabled: false });

    expect(announcingSuccessMock).not.toHaveBeenCalled();
  });

  it('scopes the mutation to serialize against a toggle on the same config', () => {
    useSaveSecurityAgentConfig('personal');
    expect(lastCapturedOptions?.scope).toEqual({ id: 'security-agent-config:personal' });
  });

  it('a failing older save does not roll back while a newer save owns the config', async () => {
    getQueryDataMock.mockReturnValue({ isEnabled: false, slaEnabled: false });
    useSaveSecurityAgentConfig('personal');
    const older = await lastCapturedOptions?.onMutate?.({ slaEnabled: true });
    const newer = await lastCapturedOptions?.onMutate?.({ slaEnabled: false });

    setQueryDataMock.mockClear();
    lastCapturedOptions?.onError?.(new Error('boom'), { slaEnabled: true }, older);
    expect(setQueryDataMock).not.toHaveBeenCalled();

    lastCapturedOptions?.onError?.(new Error('boom'), { slaEnabled: false }, newer);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    // The toast fires regardless of which generation failed.
    expect(toastErrorMock).toHaveBeenCalledTimes(2);
  });

  it('a failing latest save rolls back its snapshot', async () => {
    getQueryDataMock.mockReturnValue({ isEnabled: false, slaEnabled: false });
    useSaveSecurityAgentConfig('personal');
    const context = await lastCapturedOptions?.onMutate?.({ slaEnabled: true });

    setQueryDataMock.mockClear();
    lastCapturedOptions?.onError?.(new Error('boom'), { slaEnabled: true }, context);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith(
      'Could not complete this action. Please try again.'
    );
  });

  it('rolls back without a toast when the caller renders the refusal inline', async () => {
    // The settings screens put the refusal on the screen itself, below the
    // header; that line is their announcement owner, so a toast would say the
    // same sentence a second time. The optimistic rollback is not the caller's:
    // it runs on every failure, announced or not.
    getQueryDataMock.mockReturnValue({ isEnabled: false, slaEnabled: false });
    useSaveSecurityAgentConfig('personal', { announceFailed: false });
    const context = await lastCapturedOptions?.onMutate?.({ slaEnabled: true });

    setQueryDataMock.mockClear();
    lastCapturedOptions?.onError?.(
      new Error(ORGANIZATION_TRIAL_EXPIRED_MESSAGE),
      { slaEnabled: true },
      context
    );

    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it('toasts the refusal by default, in the catalog’s own words', () => {
    useSaveSecurityAgentConfig('personal');

    lastCapturedOptions?.onError?.(
      new Error(ORGANIZATION_TRIAL_EXPIRED_MESSAGE),
      { slaEnabled: true },
      undefined
    );

    expect(toastErrorMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith(TRIAL_ENDED_COPY);
  });
});

describe('useSetSecurityAgentEnabled (generation guard + scope)', () => {
  beforeEach(() => {
    lastCapturedOptions = null;
    getQueryDataMock.mockReset();
    setQueryDataMock.mockReset();
    cancelQueriesMock.mockReset();
    toastErrorMock.mockReset();
  });

  it('scopes the mutation to serialize against a save on the same config', () => {
    useSetSecurityAgentEnabled('personal');
    expect(lastCapturedOptions?.scope).toEqual({ id: 'security-agent-config:personal' });
  });

  it('a failing older toggle does not roll back while a newer toggle owns the config', async () => {
    getQueryDataMock.mockReturnValue({ isEnabled: false, configRevision: 1 });
    useSetSecurityAgentEnabled('personal');
    const older = await lastCapturedOptions?.onMutate?.({ isEnabled: true });
    const newer = await lastCapturedOptions?.onMutate?.({ isEnabled: false });

    setQueryDataMock.mockClear();
    lastCapturedOptions?.onError?.(new Error('boom'), { isEnabled: true }, older);
    expect(setQueryDataMock).not.toHaveBeenCalled();

    lastCapturedOptions?.onError?.(new Error('boom'), { isEnabled: false }, newer);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledTimes(2);
  });

  it('a failing latest toggle rolls back its snapshot', async () => {
    getQueryDataMock.mockReturnValue({ isEnabled: false, configRevision: 1 });
    useSetSecurityAgentEnabled('personal');
    const context = await lastCapturedOptions?.onMutate?.({ isEnabled: true });

    setQueryDataMock.mockClear();
    lastCapturedOptions?.onError?.(new Error('boom'), { isEnabled: true }, context);
    expect(setQueryDataMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith(
      'Could not complete this action. Please try again.'
    );
  });
});

describe('config-write onError copy', () => {
  beforeEach(() => {
    lastCapturedOptions = null;
    trialRole.role = undefined;
    getQueryDataMock.mockReset();
    setQueryDataMock.mockReset();
    cancelQueriesMock.mockReset();
    toastErrorMock.mockReset();
  });

  it('shows the reauthorize copy when enabling is refused for the missing permission', () => {
    useSetSecurityAgentEnabled('personal');
    lastCapturedOptions?.onError?.(
      Object.assign(new Error('GitHub App does not have vulnerability_alerts permission'), {
        data: { code: 'PRECONDITION_FAILED', upstreamCode: 'security_sync_missing_permission' },
      })
    );

    expect(toastErrorMock).toHaveBeenCalledWith(
      'Security Agent needs permission to read Dependabot alerts. Re-authorize the GitHub App to grant this permission.'
    );
    // The server's sentence carries the raw snake_case permission key.
    expect(toastErrorMock).not.toHaveBeenCalledWith(
      expect.stringContaining('vulnerability_alerts')
    );
  });

  it('shows the repository picker sentence when enabling has no repository in scope', () => {
    useSetSecurityAgentEnabled('personal');
    lastCapturedOptions?.onError?.(
      Object.assign(new Error('Select at least one repository before enabling Security Agent.'), {
        data: { code: 'PRECONDITION_FAILED', upstreamCode: 'security_sync_no_repositories' },
      })
    );

    expect(toastErrorMock).toHaveBeenCalledWith('Select at least one repository.');
    expect(toastErrorMock).not.toHaveBeenCalledWith(
      expect.stringContaining('Select at least one repository before enabling')
    );
  });

  it('shows the conflict copy when the stored config changed elsewhere', () => {
    useSaveSecurityAgentConfig('personal');
    lastCapturedOptions?.onError?.(
      Object.assign(
        new Error(
          'This configuration changed in another tab. Review the latest settings and save again.'
        ),
        { data: { code: 'CONFLICT', upstreamCode: 'security_config_conflict' } }
      )
    );

    expect(toastErrorMock).toHaveBeenCalledWith(
      'Security Agent settings changed elsewhere. Review the latest settings and save again.'
    );
  });

  it('shows the generic sentence instead of an unmarked server message', () => {
    useSetSecurityAgentEnabled('personal');
    lastCapturedOptions?.onError?.(new Error('GitHub integration not found or inactive'));

    expect(toastErrorMock).toHaveBeenCalledWith(
      'Could not complete this action. Please try again.'
    );
    expect(toastErrorMock).not.toHaveBeenCalledWith(
      expect.stringContaining('GitHub integration not found')
    );
  });

  it('explains a lapsed organization trial on a settings save', () => {
    useSaveSecurityAgentConfig(ORG_ID);
    lastCapturedOptions?.onError?.(trialRejection());

    expect(toastErrorMock).toHaveBeenCalledWith(TRIAL_ENDED_COPY);
    expect(toastErrorMock).not.toHaveBeenCalledWith(ORGANIZATION_TRIAL_EXPIRED_MESSAGE);
  });

  it('explains a lapsed organization trial on the enable toggle too', () => {
    useSetSecurityAgentEnabled(ORG_ID);
    lastCapturedOptions?.onError?.(trialRejection());

    expect(toastErrorMock).toHaveBeenCalledWith(TRIAL_ENDED_COPY);
  });

  it('gives a billing role the trial copy and the step on a settings save', () => {
    trialRole.role = 'billing_manager';
    useSaveSecurityAgentConfig(ORG_ID);
    lastCapturedOptions?.onError?.(trialRejection());

    expect(toastErrorMock).toHaveBeenCalledWith(TRIAL_ENDED_BILLING_COPY, {
      action: { label: BILLING_ACTION_LABEL, onClick: expect.any(Function) },
    });
  });

  it('gives a billing role the trial copy and the step on the enable toggle', () => {
    trialRole.role = 'admin';
    useSetSecurityAgentEnabled(ORG_ID);
    lastCapturedOptions?.onError?.(trialRejection());

    expect(toastErrorMock).toHaveBeenCalledWith(TRIAL_ENDED_BILLING_COPY, {
      action: { label: BILLING_ACTION_LABEL, onClick: expect.any(Function) },
    });
  });

  it('keeps the member copy and no step for a role that cannot change the plan', () => {
    trialRole.role = 'member';
    useSaveSecurityAgentConfig(ORG_ID);
    lastCapturedOptions?.onError?.(trialRejection());

    expect(toastErrorMock).toHaveBeenCalledWith(TRIAL_ENDED_COPY);
    expect(toastErrorMock).not.toHaveBeenCalledWith(
      TRIAL_ENDED_COPY,
      expect.objectContaining({ action: expect.anything() })
    );
  });
});

describe('scope.id network serialization (real MutationCache)', () => {
  it('starts the second same-scope mutationFn only after the first settles', async () => {
    const { MutationCache, QueryClient } =
      await vi.importActual<typeof ReactQuery>('@tanstack/react-query');
    const cache = new MutationCache();
    const client = new QueryClient({ mutationCache: cache });
    const order: string[] = [];
    const gate = Promise.withResolvers<null>();

    const first = cache.build(client, {
      mutationFn: async () => {
        order.push('first-start');
        await gate.promise;
        order.push('first-end');
        return 'first';
      },
      scope: { id: 'security-agent-config:personal' },
    });
    const second = cache.build(client, {
      mutationFn: async () => {
        order.push('second-start');
        return 'second';
      },
      scope: { id: 'security-agent-config:personal' },
    });

    const p1 = first.execute({});
    const p2 = second.execute({});
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['first-start']);

    gate.resolve(null);
    await Promise.all([p1, p2]);
    expect(order).toEqual(['first-start', 'first-end', 'second-start']);
  });
});

describe('securitySyncIntentFingerprint (P1-A-08e changed-input)', () => {
  it('stays stable for a retry of the same scope+repo and rotates when the repo or scope changes', () => {
    const original = securitySyncIntentFingerprint(ORG_ID, 'kilo/repo');
    expect(securitySyncIntentFingerprint(ORG_ID, 'kilo/repo')).toBe(original);

    expect(securitySyncIntentFingerprint(ORG_ID, 'kilo/other')).not.toBe(original);
    expect(securitySyncIntentFingerprint(ORG_ID, undefined)).not.toBe(original);
    expect(securitySyncIntentFingerprint('personal', 'kilo/repo')).not.toBe(original);
  });
});

describe('isSecuritySyncInProgress (a duplicate of a sync that is still running)', () => {
  it('recognises the in-progress marker raw and after the surface mapping', () => {
    expect(isSecuritySyncInProgress(new Error('operation_in_progress'))).toBe(true);
    expect(
      isSecuritySyncInProgress(mapSecuritySyncOperationError(new Error('operation_in_progress')))
    ).toBe(true);
  });

  it('leaves every other security failure as a failure', () => {
    // A dismissal conflict is another surface's in-progress copy, not a sync.
    expect(
      isSecuritySyncInProgress(mapSecurityDismissOperationError(new Error('operation_in_progress')))
    ).toBe(false);
    expect(
      isSecuritySyncInProgress(
        mapSecuritySyncOperationError(new Error(SECURITY_SERVICE_UNAVAILABLE_MESSAGE))
      )
    ).toBe(false);
    expect(isSecuritySyncInProgress(new Error('Network request failed'))).toBe(false);
    expect(isSecuritySyncInProgress(null)).toBe(false);
  });
});

describe('isSecuritySyncRetryable (P1-A-08e key-rotation policy)', () => {
  it('keeps the key on retryable ledger outcomes (in-progress, ambiguous, settle-failed)', () => {
    expect(isSecuritySyncRetryable(new Error('operation_in_progress'))).toBe(true);
    expect(
      isSecuritySyncRetryable(
        new Error("Couldn't confirm — check the security review before retrying.")
      )
    ).toBe(true);
    expect(
      isSecuritySyncRetryable(
        new Error('The action completed, but we could not record the result. Please try again.')
      )
    ).toBe(true);
  });

  it('keeps the key on generic retryable failures', () => {
    expect(isSecuritySyncRetryable(new Error('Network request failed'))).toBe(true);
  });

  it('regenerates the key on non-retryable markers and typed rejections', () => {
    expect(
      isSecuritySyncRetryable(new Error('We could not record this action. Please try again later.'))
    ).toBe(false);
    expect(isSecuritySyncRetryable(new Error('operation_key_reuse_mismatch'))).toBe(false);
    const replayFailed = new Error('This action did not complete. Please try again.');
    Object.assign(replayFailed, { data: { code: 'BAD_REQUEST' } });
    expect(isSecuritySyncRetryable(replayFailed)).toBe(false);
    const forbidden = new Error('no permission');
    Object.assign(forbidden, { data: { code: 'FORBIDDEN' } });
    expect(isSecuritySyncRetryable(forbidden)).toBe(false);
    const repoUnknown = new Error('Repository not found in your GitHub integration');
    Object.assign(repoUnknown, { data: { code: 'PRECONDITION_FAILED' } });
    expect(isSecuritySyncRetryable(repoUnknown)).toBe(false);
  });

  it('treats the missing-configuration rejection as non-retryable by message and by code', () => {
    const byMessage = new Error(SECURITY_SERVICE_NOT_CONFIGURED_MESSAGE);
    expect(isSecuritySyncRetryable(byMessage)).toBe(false);

    const byCode = new Error('Security service is not configured');
    Object.assign(byCode, { data: { code: 'PRECONDITION_FAILED' } });
    expect(isSecuritySyncRetryable(byCode)).toBe(false);
  });

  it('keeps a retry available when the Worker was unreachable but ends the intent', () => {
    const unavailable = new Error(SECURITY_SERVICE_UNAVAILABLE_MESSAGE);
    // A later attempt can succeed, so the surface keeps its retry.
    expect(isSecuritySyncRetryable(unavailable)).toBe(true);
    // The server settled that intent's row, so its key can never be replayed.
    expect(securityRetainsOperationKey(unavailable)).toBe(false);
    expect(securityRetainsOperationKey(new Error(SECURITY_AMBIGUOUS_MESSAGE))).toBe(true);
  });

  it('keeps the key-retention decision on the mapped error, after its text is replaced', () => {
    const mapped = mapSecurityDismissOperationError(
      new Error(SECURITY_SERVICE_UNAVAILABLE_MESSAGE)
    );

    expect(mapped.message).toBe('The security service is unavailable. Try again.');
    expect(isSecuritySyncRetryable(mapped)).toBe(true);
    expect(securityRetainsOperationKey(mapped)).toBe(false);
    expect(
      securityRetainsOperationKey(
        mapSecurityDismissOperationError(new Error(SECURITY_AMBIGUOUS_MESSAGE))
      )
    ).toBe(true);
  });
});

describe('ledger marker copy per surface', () => {
  it('maps the in-progress marker onto each surface copy', () => {
    expect(mapSecuritySyncOperationError(new Error('operation_in_progress'))).toMatchObject({
      message: 'A security sync is already in progress. Please try again.',
    });
    expect(mapSecurityDismissOperationError(new Error('operation_in_progress'))).toMatchObject({
      message: 'This dismissal is already in progress. Please try again.',
    });
  });

  it('maps every ledger marker onto its copy and keeps its retryability', () => {
    const cases = [
      [
        SECURITY_AMBIGUOUS_MESSAGE,
        "Couldn't confirm — check the security review before retrying.",
        true,
      ],
      [
        SECURITY_LEDGER_SETTLE_FAILED_MESSAGE,
        'The action completed, but we could not record the result. Please try again.',
        true,
      ],
      [
        SECURITY_LEDGER_PERSISTENCE_FAILED_MESSAGE,
        'We could not record this action. Please try again later.',
        false,
      ],
      [
        SECURITY_OPERATION_REPLAY_FAILED_MESSAGE,
        'This action did not complete. Please try again.',
        false,
      ],
      [
        SECURITY_SERVICE_UNAVAILABLE_MESSAGE,
        'The security service is unavailable. Try again.',
        true,
      ],
    ] as const;
    for (const [marker, copy, retryable] of cases) {
      const mapped = mapSecuritySyncOperationError(new Error(marker));
      expect(mapped.message).toBe(copy);
      expect(isSecuritySyncRetryable(mapped)).toBe(retryable);
    }
  });

  it('maps the missing-configuration rejection onto its copy, still non-retryable', () => {
    const mapped = mapSecuritySyncOperationError(
      new Error(SECURITY_SERVICE_NOT_CONFIGURED_MESSAGE)
    );
    expect(mapped.message).toBe(
      'Security service is not configured. Resubmitting cannot succeed until this is fixed.'
    );
    expect(isSecuritySyncRetryable(mapped)).toBe(false);
  });

  it('maps the remediation service rejection onto its copy, still non-retryable', () => {
    const rejection = Object.assign(
      new Error('Security remediation service request was rejected'),
      {
        data: { code: 'PRECONDITION_FAILED' },
      }
    );
    // The surface contract: the remediation toasts render this localizer's
    // result and keep the raw sentence only when it returns null. Asserting on
    // the localizer is what guards the new marker case — the generic mapped
    // copy equals this sentence even without the marker.
    expect(localizedSecurityMarkerMessage(rejection)).toBe(
      'Could not complete this action. The problem needs fixing before you can retry.'
    );
    const mapped = mapSecuritySyncOperationError(rejection);
    expect(mapped.message).toBe(
      'Could not complete this action. The problem needs fixing before you can retry.'
    );
    expect(isSecuritySyncRetryable(mapped)).toBe(false);
  });

  it('maps a server sync precondition onto the copy that names its fix', () => {
    const PRECONDITION_BY_CODE = {
      security_sync_no_repositories: 'noRepositories',
      security_sync_integration_inactive: 'integrationInactive',
      security_sync_missing_permission: 'missingPermission',
    } as const;
    const cases = [
      [
        'security_sync_no_repositories',
        'No repositories are in the sync scope. Choose the repositories Security Agent monitors, then sync again.',
      ],
      [
        'security_sync_integration_inactive',
        'The GitHub connection for Security Agent is not active. Reconnect the Kilo GitHub App, then sync again.',
      ],
      [
        'security_sync_missing_permission',
        'The Kilo GitHub App cannot read vulnerability alerts. Grant that permission in GitHub, then sync again.',
      ],
    ] as const;
    for (const [upstreamCode, copy] of cases) {
      const rejection = Object.assign(new Error('server sentence'), {
        data: { code: 'PRECONDITION_FAILED', upstreamCode },
      });
      const mapped = mapSecuritySyncOperationError(rejection);
      expect(mapped.message).toBe(copy);
      expect(securitySyncPreconditionFor(mapped)).toBe(PRECONDITION_BY_CODE[upstreamCode]);
      // The fix is applied by the reader, not by resubmitting: the rejection
      // ends this intent and the next attempt needs a fresh operation key.
      expect(isSecuritySyncRetryable(mapped)).toBe(false);
      expect(securityRetainsOperationKey(mapped)).toBe(false);
    }
  });

  it('maps a repository outside the integration onto the repository-access copy', () => {
    const rejection = Object.assign(new Error('Repository not found in your GitHub integration'), {
      data: { code: 'FORBIDDEN', upstreamCode: 'security_github_repository_not_found' },
    });
    const mapped = mapSecuritySyncOperationError(rejection);
    expect(mapped.message).toBe(
      'Repository is no longer available to GitHub App. Refresh repository access, then retry.'
    );
    expect(securitySyncPreconditionFor(mapped)).toBe('repositoryNotFound');
    expect(isSecuritySyncRetryable(mapped)).toBe(false);
    expect(securityRetainsOperationKey(mapped)).toBe(false);
  });

  it('finds the precondition on a server-shaped error too', () => {
    const shaped = {
      shape: {
        data: { code: 'PRECONDITION_FAILED', upstreamCode: 'security_sync_no_repositories' },
      },
    };
    expect(securitySyncPreconditionFor(shaped)).toBe('noRepositories');
    expect(securitySyncPreconditionFor(new Error('Network request failed'))).toBeNull();
  });

  it('maps an unrecognised message onto the generic copy and carries its retryability', () => {
    const transport = mapSecuritySyncOperationError(new Error('Network request failed'));
    expect(transport.message).toBe('Could not complete this action. Please try again.');
    expect(isSecuritySyncRetryable(transport)).toBe(true);

    const forbidden = Object.assign(new Error('no permission'), {
      data: { code: 'FORBIDDEN' },
    });
    const mappedForbidden = mapSecurityDismissOperationError(forbidden);
    expect(mappedForbidden.message).toBe(
      'Could not complete this action. The problem needs fixing before you can retry.'
    );
    expect(isSecuritySyncRetryable(mappedForbidden)).toBe(false);
  });

  it('keeps the lapsed-trial reason on a sync and a dismissal, and stores it by key', () => {
    for (const mapError of [mapSecuritySyncOperationError, mapSecurityDismissOperationError]) {
      const rejection = Object.assign(new Error(ORGANIZATION_TRIAL_EXPIRED_MESSAGE), {
        data: { code: 'FORBIDDEN' },
      });
      const mapped = mapError(rejection);
      expect(mapped.message).toBe(TRIAL_ENDED_COPY);
      // The dismissal draft stores the key and re-translates after a language
      // change; freezing one language's sentence is the defect it avoids.
      expect(securityMutationCopyKey(mapped)).toBe('common.organizationTrialEnded');
      // The plan has to be fixed first, so a retry cannot succeed.
      expect(isSecuritySyncRetryable(mapped)).toBe(false);
    }
  });
});
