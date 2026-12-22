import { beforeEach, describe, expect, it } from '@jest/globals';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import type { User } from '@kilocode/db/schema';
import { isAutoTopUpInFlight } from '@kilocode/web-shared/lib/autoTopUpInFlight';
import type { GatewayCaller } from '@kilocode/web-shared/lib/ai-gateway/gateway-admission';
import {
  createEmptyEnkryptOutputDetectors,
  createDefaultEnkryptInputDetectors,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/detectors';
import { admitEnkryptGuardrail } from './admission';
import { resetEnkryptCreditLedgers } from './credit-budget';

jest.mock('@kilocode/web-shared/lib/autoTopUpInFlight');
jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: jest.fn(async () => {
    throw new Error('redis unavailable');
  }),
  getDeferredRedisClient: jest.fn(async () => {
    throw new Error('redis unavailable');
  }),
}));

const mockedIsAutoTopUpInFlight = jest.mocked(isAutoTopUpInFlight);

const organizationCaller: GatewayCaller = {
  kind: 'signed-in',
  user: { id: 'user-1' } as User,
  organizationId: 'org-1',
  cloudAgentRuntimeProxied: false,
};

const inputGuardrail: OrganizationSettings = {
  kilo_encrypt: true,
  enkrypt: { input_guardrail: { enabled: true } },
};

const groupId = '00000000-0000-4000-8000-000000000003';
const otherGroupId = '00000000-0000-4000-8000-000000000004';

const groupInputGuardrail: OrganizationSettings = {
  kilo_encrypt: true,
  enkrypt: { input_guardrail: { enabled: true, group_id: groupId } },
};

function noGroups(): Promise<readonly string[]> {
  return Promise.resolve([]);
}

function memberOf(...groupIds: string[]) {
  return jest.fn((): Promise<readonly string[]> => Promise.resolve(groupIds));
}

function account(settings: OrganizationSettings, balanceMicrodollars: number) {
  return {
    settings,
    payer: {
      createdAt: '2026-01-01T00:00:00.000Z',
      totalMicrodollarsAcquired: 5_000_000,
      microdollarsUsed: 5_000_000 - balanceMicrodollars,
    },
  };
}

describe('admitEnkryptGuardrail', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetEnkryptCreditLedgers();
    mockedIsAutoTopUpInFlight.mockResolvedValue(false);
  });

  it('admits a funded organization with its input guardrail and reserves its first call', async () => {
    const admission = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, 1_000),
      noGroups
    );

    expect(admission).toEqual({
      kind: 'admitted',
      inputGuardrail: {
        organizationId: 'org-1',
        kiloUserId: 'user-1',
        config: expect.objectContaining({ status: 'ready' }),
        creditBudget: expect.objectContaining({ organizationId: 'org-1' }),
      },
    });
  });

  it.each([0, -1_000_000, 1, 999])(
    'rejects an input guardrail at balance %s microdollars',
    async balance => {
      const admission = await admitEnkryptGuardrail(
        organizationCaller,
        account(inputGuardrail, balance),
        noGroups
      );

      expect(admission.kind).toBe('rejected');
      if (admission.kind !== 'rejected') return;
      expect(admission.response.status).toBe(402);
      expect(await admission.response.json()).toMatchObject({
        error: { title: 'Organization Credits Required', balance: balance / 1_000_000 },
      });
    }
  );

  it('rejects when every input detector is log-only', async () => {
    const detectors = createDefaultEnkryptInputDetectors();
    const settings: OrganizationSettings = {
      kilo_encrypt: true,
      enkrypt: { input_guardrail: { enabled: true, detectors } },
    };

    const admission = await admitEnkryptGuardrail(
      organizationCaller,
      account(settings, 0),
      noGroups
    );

    expect(admission.kind).toBe('rejected');
  });

  it('admits an organization with only a saved output guardrail, which is ignored, without credits', async () => {
    const settings: OrganizationSettings = {
      kilo_encrypt: true,
      enkrypt: {
        output_guardrail: {
          enabled: true,
          detectors: {
            ...createEmptyEnkryptOutputDetectors(),
            pii: { enabled: true, action: 'block', groups: ['credentials'] },
          },
        },
      },
    };

    expect(await admitEnkryptGuardrail(organizationCaller, account(settings, 0), noGroups)).toEqual(
      { kind: 'admitted', inputGuardrail: null }
    );
    expect(mockedIsAutoTopUpInFlight).not.toHaveBeenCalled();
  });

  it('rejects a caller without a payer row', async () => {
    const admission = await admitEnkryptGuardrail(
      organizationCaller,
      { settings: inputGuardrail },
      noGroups
    );

    expect(admission.kind).toBe('rejected');
  });

  it('returns a retryable response while an organization top-up is in flight', async () => {
    mockedIsAutoTopUpInFlight.mockResolvedValue(true);

    const admission = await admitEnkryptGuardrail(
      organizationCaller,
      account(inputGuardrail, 0),
      noGroups
    );

    expect(admission.kind).toBe('rejected');
    if (admission.kind !== 'rejected') return;
    expect(admission.response.status).toBe(503);
    expect(mockedIsAutoTopUpInFlight).toHaveBeenCalledWith({
      userId: 'user-1',
      organizationId: 'org-1',
    });
  });

  it.each<{ name: string; caller: GatewayCaller; settings: OrganizationSettings }>([
    {
      name: 'an organization without a guardrail',
      caller: organizationCaller,
      settings: { kilo_encrypt: true, enkrypt: { input_guardrail: { enabled: false } } },
    },
    {
      name: 'a personal request',
      caller: { ...organizationCaller, organizationId: undefined },
      settings: inputGuardrail,
    },
  ])('admits $name regardless of balance', async ({ caller, settings }) => {
    const admission = await admitEnkryptGuardrail(caller, account(settings, 0), noGroups);

    expect(admission).toEqual({ kind: 'admitted', inputGuardrail: null });
    expect(mockedIsAutoTopUpInFlight).not.toHaveBeenCalled();
  });

  describe('input guardrail limited to a group', () => {
    it('applies to a member of the group', async () => {
      const memberGroupIds = memberOf(otherGroupId, groupId);

      const admission = await admitEnkryptGuardrail(
        organizationCaller,
        account(groupInputGuardrail, 1_000),
        memberGroupIds
      );

      expect(admission).toEqual({
        kind: 'admitted',
        inputGuardrail: {
          organizationId: 'org-1',
          kiloUserId: 'user-1',
          config: expect.objectContaining({ status: 'ready' }),
          creditBudget: expect.objectContaining({ organizationId: 'org-1' }),
        },
      });
      expect(memberGroupIds).toHaveBeenCalledTimes(1);
    });

    it('still requires organization credits from a member of the group', async () => {
      const admission = await admitEnkryptGuardrail(
        organizationCaller,
        account(groupInputGuardrail, 0),
        memberOf(groupId)
      );

      expect(admission.kind).toBe('rejected');
    });

    it('does not apply to, or require credits from, a member outside the group', async () => {
      const admission = await admitEnkryptGuardrail(
        organizationCaller,
        account(groupInputGuardrail, 0),
        memberOf(otherGroupId)
      );

      expect(admission).toEqual({ kind: 'admitted', inputGuardrail: null });
      expect(mockedIsAutoTopUpInFlight).not.toHaveBeenCalled();
    });

    it('admits a member outside the group without credits despite a saved output guardrail', async () => {
      const settings: OrganizationSettings = {
        kilo_encrypt: true,
        enkrypt: {
          input_guardrail: { enabled: true, group_id: groupId },
          output_guardrail: {
            enabled: true,
            detectors: {
              ...createEmptyEnkryptOutputDetectors(),
              pii: { enabled: true, action: 'block', groups: ['credentials'] },
            },
          },
        },
      };

      expect(
        await admitEnkryptGuardrail(organizationCaller, account(settings, 0), noGroups)
      ).toEqual({ kind: 'admitted', inputGuardrail: null });
    });

    it('applies when the member groups cannot be read', async () => {
      const memberGroupIds = jest.fn((): Promise<readonly string[]> =>
        Promise.reject(new Error('database unavailable'))
      );

      const admission = await admitEnkryptGuardrail(
        organizationCaller,
        account(groupInputGuardrail, 1_000),
        memberGroupIds
      );

      expect(admission).toEqual({
        kind: 'admitted',
        inputGuardrail: expect.objectContaining({
          config: expect.objectContaining({ status: 'ready' }),
        }),
      });
      expect(memberGroupIds).toHaveBeenCalledTimes(1);
    });

    it.each<{ name: string; caller: GatewayCaller; settings: OrganizationSettings }>([
      { name: 'the guardrail has no group', caller: organizationCaller, settings: inputGuardrail },
      {
        name: 'the guardrail is disabled',
        caller: organizationCaller,
        settings: {
          kilo_encrypt: true,
          enkrypt: { input_guardrail: { enabled: false, group_id: groupId } },
        },
      },
      {
        name: 'the feature is not granted',
        caller: organizationCaller,
        settings: { enkrypt: { input_guardrail: { enabled: true, group_id: groupId } } },
      },
      {
        name: 'the request is personal',
        caller: { ...organizationCaller, organizationId: undefined },
        settings: groupInputGuardrail,
      },
    ])('does not read member groups when $name', async ({ caller, settings }) => {
      const memberGroupIds = memberOf(groupId);

      await admitEnkryptGuardrail(caller, account(settings, 1_000), memberGroupIds);

      expect(memberGroupIds).not.toHaveBeenCalled();
    });
  });
});
