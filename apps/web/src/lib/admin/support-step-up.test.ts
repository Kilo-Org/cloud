import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { StepUpRequiredError } from '@kilocode/web-shared/lib/admin/privileged-access';
import type { SupportActionClass } from '@kilocode/web-shared/lib/admin/support-access';

jest.mock('@kilocode/web-shared/lib/admin/step-up-store', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/admin/step-up-store') as object;
  return { ...actual, evaluateStepUp: jest.fn() };
});

import { setAdminStepUpEnabledForTest } from '@kilocode/web-shared/lib/config.server';
import type {
  requireSupportWriteUseStepUp as RequireSupportWriteUseStepUpValue,
  supportEmergencyIssueTargetId as SupportEmergencyIssueTargetIdValue,
  supportStepUpPort as SupportStepUpPortValue,
} from '@kilocode/web-shared/lib/admin/support-step-up';

let supportStepUpPort: typeof SupportStepUpPortValue;
let requireSupportWriteUseStepUp: typeof RequireSupportWriteUseStepUpValue;
let supportEmergencyIssueTargetId: typeof SupportEmergencyIssueTargetIdValue;
beforeAll(async () => {
  ({ requireSupportWriteUseStepUp, supportStepUpPort, supportEmergencyIssueTargetId } =
    await import('@kilocode/web-shared/lib/admin/support-step-up'));
});

const mockedEvaluate = (
  jest.requireMock('@kilocode/web-shared/lib/admin/step-up-store') as {
    evaluateStepUp: jest.Mock<(...args: unknown[]) => Promise<unknown>>;
  }
).evaluateStepUp;
function setStepUpEnabled(enabled: boolean): void {
  setAdminStepUpEnabledForTest(enabled);
}

function restoreRuntimeEnv(): void {
  setAdminStepUpEnabledForTest(undefined);
}

function requireFresh(
  credential?: 'session' | 'uts_session' | 'human_bearer',
  actionClass: SupportActionClass = 'support_write',
  utsPasskeyVerifiedAt?: Date | null
) {
  return supportStepUpPort.requireFresh({
    userId: 'user-1',
    action: actionClass === 'support_read' ? 'support_read_request' : 'support_write_request',
    actionClass,
    organizationId: 'organization-1',
    credential,
    webSessionId: 'session-1',
    utsPasskeyVerifiedAt,
    route: 'admin.supportAccess.request',
    method: 'mutation',
    surface: 'trpc',
  });
}

async function stepUpCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(TRPCError);
    const cause = (error as TRPCError).cause;
    return cause instanceof StepUpRequiredError ? cause.code : undefined;
  }
}

describe('support step-up adapter', () => {
  beforeEach(() => {
    setStepUpEnabled(true);
    mockedEvaluate.mockReset();
  });

  afterEach(() => {
    restoreRuntimeEnv();
  });

  test('a missing credential is treated as non-session', async () => {
    expect(await stepUpCode(requireFresh())).toBe('BEARER_NOT_ALLOWED');
    expect(mockedEvaluate).not.toHaveBeenCalled();
  });

  test('a bearer credential is refused before evaluation', async () => {
    expect(await stepUpCode(requireFresh('human_bearer'))).toBe('BEARER_NOT_ALLOWED');
    expect(mockedEvaluate).not.toHaveBeenCalled();
  });

  test('a stale or missing proof is MFA_REQUIRED', async () => {
    mockedEvaluate.mockResolvedValue({ state: { status: 'required' } } as never);
    expect(await stepUpCode(requireFresh('session'))).toBe('MFA_REQUIRED');
  });

  test('a UTS browser session is checked against the proof bound to its own session', async () => {
    mockedEvaluate.mockResolvedValue({ state: { status: 'fresh' } } as never);
    await expect(requireFresh('uts_session', 'support_read')).resolves.toBeUndefined();
    expect(mockedEvaluate).toHaveBeenCalledWith(
      expect.objectContaining({ webSessionId: 'session-1', actionClass: 'support_read' })
    );
  });

  test('a UTS browser session with a fresh UTS passkey satisfies support_read without a Web proof, but never support_write', async () => {
    const verifiedAt = new Date(Date.now() - 60_000);
    await expect(requireFresh('uts_session', 'support_read', verifiedAt)).resolves.toBeUndefined();
    expect(mockedEvaluate).not.toHaveBeenCalled();

    mockedEvaluate.mockResolvedValue({ state: { status: 'required' } } as never);
    expect(await stepUpCode(requireFresh('uts_session', 'support_write', verifiedAt))).toBe(
      'MFA_REQUIRED'
    );
    expect(mockedEvaluate).toHaveBeenCalledTimes(1);
  });
  test('binds an emergency-issue proof to the defaulted or clamped window', async () => {
    expect(supportEmergencyIssueTargetId('organization-1')).toBe('organization-1/duration/900s');
    expect(supportEmergencyIssueTargetId('organization-1', 300)).toBe(
      'organization-1/duration/300s'
    );
    expect(supportEmergencyIssueTargetId('organization-1', 99999)).toBe(
      'organization-1/duration/900s'
    );

    for (const durationSeconds of [undefined, 300, 99999]) {
      mockedEvaluate.mockReset();
      mockedEvaluate.mockResolvedValue({ state: { status: 'required' } } as never);
      const expected = supportEmergencyIssueTargetId('organization-1', durationSeconds);
      expect(
        await stepUpCode(
          supportStepUpPort.requireFresh({
            userId: 'user-1',
            action: 'support_emergency_issue',
            actionClass: 'support_write',
            organizationId: 'organization-1',
            durationSeconds,
            credential: 'session',
            webSessionId: 'session-1',
            route: 'admin.supportAccess.emergencyIssue',
            method: 'mutation',
            surface: 'trpc',
          })
        )
      ).toBe('MFA_REQUIRED');
      expect(mockedEvaluate).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: expect.objectContaining({
            target: { kind: 'organization', id: expected },
          }),
        })
      );
    }
  });

  test('binds the proof to the organization it acts on', async () => {
    mockedEvaluate.mockResolvedValue({ state: { status: 'required' } } as never);
    await stepUpCode(requireFresh('session'));

    expect(mockedEvaluate).toHaveBeenCalledWith(
      expect.objectContaining({
        actionClass: 'support_write',
        operation: {
          surface: 'trpc',
          route: 'admin.supportAccess.request',
          method: 'mutation',
          target: { kind: 'organization', id: 'organization-1' },
        },
      })
    );
  });

  test('an evaluation failure fails closed as STEP_UP_UNAVAILABLE', async () => {
    mockedEvaluate.mockRejectedValue(new Error('db down'));
    expect(await stepUpCode(requireFresh('session'))).toBe('STEP_UP_UNAVAILABLE');
  });

  test('step-up disabled refuses write authority with MFA_REQUIRED', async () => {
    setStepUpEnabled(false);
    expect(await stepUpCode(requireFresh('session'))).toBe('MFA_REQUIRED');
    expect(mockedEvaluate).not.toHaveBeenCalled();
  });

  test('step-up disabled skips the read-class requirement', async () => {
    setStepUpEnabled(false);
    await expect(requireFresh('session', 'support_read')).resolves.toBeUndefined();
    expect(mockedEvaluate).not.toHaveBeenCalled();
  });

  test('a read-class request needs only a session proof', async () => {
    mockedEvaluate.mockResolvedValue({ state: { status: 'fresh' } } as never);
    await expect(requireFresh('session', 'support_read')).resolves.toBeUndefined();
    expect(mockedEvaluate).toHaveBeenCalledWith(
      expect.objectContaining({ actionClass: 'support_read' })
    );
  });
});

describe('support write use', () => {
  const freshUpstreamState = {
    status: 'fresh' as const,
    method: 'webauthn_uv' as const,
    verifiedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-01T00:05:00.000Z',
  };

  beforeEach(() => {
    setStepUpEnabled(true);
    mockedEvaluate.mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    restoreRuntimeEnv();
  });

  test('a support write use needs a decision for its own class and organization', async () => {
    const requireFreshSpy = jest
      .spyOn(supportStepUpPort, 'requireFresh')
      .mockResolvedValue(undefined as never);

    await requireSupportWriteUseStepUp({
      userId: 'user-1',
      organizationId: 'organization-1',
      upstreamStepUpState: freshUpstreamState,
      upstreamStepUpDecision: { actionClass: 'platform_write', target: { kind: 'none', id: null } },
      credential: 'session',
      webSessionId: 'session-1',
    });

    expect(requireFreshSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        actionClass: 'support_write',
        organizationId: 'organization-1',
      })
    );
  });

  test('a matching support write decision is reused without a new evaluation', async () => {
    const requireFreshSpy = jest
      .spyOn(supportStepUpPort, 'requireFresh')
      .mockResolvedValue(undefined as never);

    await expect(
      requireSupportWriteUseStepUp({
        userId: 'user-1',
        organizationId: 'organization-1',
        upstreamStepUpState: freshUpstreamState,
        upstreamStepUpDecision: {
          actionClass: 'support_write',
          target: { kind: 'organization', id: 'organization-1' },
        },
        credential: 'session',
        webSessionId: 'session-1',
      })
    ).resolves.toBe(true);

    expect(requireFreshSpy).not.toHaveBeenCalled();
  });
});
