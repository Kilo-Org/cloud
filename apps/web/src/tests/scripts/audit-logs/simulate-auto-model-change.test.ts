jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: jest.fn(),
  },
}));

jest.mock('@kilocode/web-shared/lib/organizations/organization-audit-logs', () => ({
  createAuditLog: jest.fn(),
}));

import { db } from '@kilocode/web-shared/lib/drizzle';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { exitCodeForOutcome } from '@/scripts/lib/script-outcome';
import { run } from '@/scripts/audit-logs/simulate-auto-model-change';

const orgId = '00000000-0000-4000-8000-000000000001';

function mockOrganizationLookup(rows: unknown[]) {
  const where = jest.fn().mockResolvedValue(rows);
  const from = jest.fn().mockReturnValue({ where });
  (db.select as jest.Mock).mockReturnValue({ from });
  return { where };
}

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

describe('simulate-auto-model-change error exits', () => {
  test.each([
    ['missing', undefined],
    ['empty', ''],
  ])('returns exit code 1 without database work when orgId is %s', async (_name, rawOrgId) => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    const outcome = await run(rawOrgId);

    expect(outcome).toEqual({ exitCode: 1 });
    expect(exitCodeForOutcome(outcome)).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Usage:'));
    expect(process.exit).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  test('returns exit code 1 and skips follow-up queries when the organization is not found', async () => {
    mockOrganizationLookup([]);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    const outcome = await run(orgId);

    expect(outcome).toEqual({ exitCode: 1 });
    expect(exitCodeForOutcome(outcome)).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(`Organization ${orgId} not found.`)
    );
    expect(process.exit).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  test('returns exit code 1 and skips follow-up queries when the organization is not enterprise', async () => {
    mockOrganizationLookup([
      {
        id: orgId,
        name: 'Acme Org',
        plan: 'teams',
        settings: {},
      },
    ]);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    const outcome = await run(orgId);

    expect(outcome).toEqual({ exitCode: 1 });
    expect(exitCodeForOutcome(outcome)).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('"teams", not "enterprise"'));
    expect(process.exit).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  test('writes the canonical auto-change audit entry including structured details', async () => {
    const org = {
      id: orgId,
      name: 'Acme Org',
      plan: 'enterprise',
      settings: { provider_allow_list: ['z-ai'] },
    };
    const whereLookup = jest.fn().mockResolvedValue([org]);
    const orderBy = jest.fn().mockReturnValue({ limit: jest.fn().mockResolvedValue([]) });
    (db.select as jest.Mock)
      .mockReturnValueOnce({ from: jest.fn().mockReturnValue({ where: whereLookup }) })
      .mockReturnValueOnce({
        from: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({ orderBy }),
        }),
      });
    (createAuditLog as jest.Mock).mockResolvedValue({
      id: 'log-1',
      created_at: new Date('2026-01-01T00:00:00.000Z'),
    });
    jest.spyOn(console, 'log').mockImplementation(() => {});

    const outcome = await run(orgId, 'added');

    expect(outcome).toBeUndefined();
    expect(createAuditLog).toHaveBeenCalledTimes(1);
    const entry = (createAuditLog as jest.Mock).mock.calls[0][0];
    expect(entry).toMatchObject({
      action: 'organization.settings.auto_change',
      actor_id: null,
      actor_email: null,
      actor_name: null,
      organization_id: orgId,
      details: {
        id: 'autoRouting.models',
        added: [
          {
            provider: 'z-ai',
            models: [expect.stringMatching(/^z-ai\/sim-added-/)],
          },
        ],
        removed: [],
      },
    });
    expect(entry.message).toContain('Added models from provider z-ai: z-ai/sim-added-');
  });

  test('returns exit code 1 and skips follow-up queries when an enterprise org has no relevant changes', async () => {
    mockOrganizationLookup([
      {
        id: orgId,
        name: 'Acme Org',
        plan: 'enterprise',
        settings: { model_allow_list: [] },
      },
    ]);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    const outcome = await run(orgId);

    expect(outcome).toEqual({ exitCode: 1 });
    expect(exitCodeForOutcome(outcome)).toBe(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('no relevant changes'));
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('Message:'));
    expect(process.exit).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(createAuditLog).not.toHaveBeenCalled();
  });
});
